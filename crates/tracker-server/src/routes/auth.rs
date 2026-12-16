//! Email/password auth, refresh rotation, logout, profile and Wear OS pairing.

use std::time::Duration as StdDuration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use chrono::Utc;
use rand::Rng;
use tracker_core::api::{
    AuthProviders, AuthTokens, DeviceKind, LoginRequest, RefreshRequest, RegisterRequest,
    SupabaseAuthProvider, WearPairCode, WearPairExchange, sanitize_device_name,
};
use tracker_core::models::User;
use tracker_storage::{NewUser, SignupPolicy, StorageError};

use crate::AppState;
use crate::auth::{
    ApiJson, AuthUser, Device, PendingPasswordSession, access_token, hash_pairing_code,
    hash_password, hash_refresh_token, issue_tokens, random_token, validate_password,
    verify_password_constant_time,
};
use crate::error::{ApiError, ApiResult};
use crate::routes::ClientIp;

const LOGIN_MAX_FAILURES: usize = 10;
const LOGIN_WINDOW: StdDuration = StdDuration::from_secs(15 * 60);
const PAIR_MAX_FAILURES: usize = 10;
const PAIR_WINDOW: StdDuration = StdDuration::from_secs(5 * 60);
/// Failed code exchanges across all clients per window: bounds guessing of
/// the 6-digit space even from many addresses.
const PAIR_GLOBAL_MAX_FAILURES: usize = 50;
const PAIR_GLOBAL_KEY: &str = "wear-pair-exchange:global";
/// Account registrations per client IP.
const REGISTER_MAX: usize = 20;
const REGISTER_WINDOW: StdDuration = StdDuration::from_secs(60 * 60);
/// Pairing codes created per user.
const PAIR_CREATE_MAX: usize = 10;
const PAIR_CREATE_WINDOW: StdDuration = StdDuration::from_secs(10 * 60);

pub async fn providers(State(s): State<AppState>) -> ApiResult<Json<AuthProviders>> {
    Ok(Json(AuthProviders {
        email: true,
        google: s.config.google.is_some()
            || s.config
                .supabase
                .as_ref()
                .is_some_and(|sb| sb.google_enabled),
        google_client_id: s.config.google.as_ref().map(|g| g.client_id.clone()),
        registration_open: s.store.registration_open().await?,
        supabase: s.config.supabase.as_ref().map(|sb| SupabaseAuthProvider {
            url: sb.url.clone(),
            anon_key: sb.anon_key.clone(),
            google: sb.google_enabled,
        }),
    }))
}

/// Who may create an account right now. New accounts are refused while
/// registration is closed, except on an empty server. Without
/// `CHRONOWEAVE_ADMIN_EMAIL`, the first account becomes administrator.
///
/// No sign-up ever becomes administrator because of its (unverified)
/// email: `CHRONOWEAVE_ADMIN_EMAIL` only promotes an existing account at
/// startup ([`crate::bootstrap_admin`]), and `--promote-admin` does so
/// from the CLI. `open` is a fast pre-check; account creation re-checks it
/// atomically.
pub(crate) async fn signup_policy(s: &AppState) -> ApiResult<SignupPolicy> {
    let open = s.store.registration_open().await? || s.store.count_users().await? == 0;
    Ok(SignupPolicy {
        open,
        first_user_admin: s.config.admin_email.is_none(),
    })
}

pub async fn register(
    State(s): State<AppState>,
    ip: ClientIp,
    headers: HeaderMap,
    ApiJson(req): ApiJson<RegisterRequest>,
) -> ApiResult<(StatusCode, Json<AuthTokens>)> {
    if !s.limiter.check_and_record(
        &format!("register-ip:{}", ip.key()),
        REGISTER_MAX,
        REGISTER_WINDOW,
    ) {
        return Err(ApiError::TooManyRequests);
    }
    let policy = signup_policy(&s).await?;
    if !policy.open {
        return Err(ApiError::registration_closed());
    }
    validate_password(&req.password)?;
    let device = Device::resolve(
        req.device_name.as_deref(),
        req.device_kind.as_deref(),
        &headers,
    );
    let hash = hash_password(req.password).await?;
    let user = s
        .store
        .create_user(NewUser {
            email: req.email,
            display_name: req.display_name,
            password_hash: Some(hash),
            timezone: req.timezone,
            first_user_admin: policy.first_user_admin,
            // Re-checked inside the transaction: registration may have been
            // closed while the password was being hashed.
            require_open_registration: true,
            ..Default::default()
        })
        .await?;
    let tokens = issue_tokens(&s, user, &device, s.config.refresh_ttl).await?;
    Ok((StatusCode::CREATED, Json(tokens)))
}

pub async fn login(
    State(s): State<AppState>,
    ip: ClientIp,
    headers: HeaderMap,
    ApiJson(req): ApiJson<LoginRequest>,
) -> ApiResult<Json<AuthTokens>> {
    let email_key = format!("login:{}", req.email.trim().to_lowercase());
    let ip_key = format!("login-ip:{}", ip.key());
    if s.limiter
        .is_blocked(&email_key, LOGIN_MAX_FAILURES, LOGIN_WINDOW)
        || s.limiter
            .is_blocked(&ip_key, LOGIN_MAX_FAILURES * 5, LOGIN_WINDOW)
    {
        return Err(ApiError::TooManyRequests);
    }
    let found = s.store.find_user_by_email(&req.email).await?;
    // Always one Argon2id verification, known account or not (no timing
    // side channel revealing which emails are registered).
    let hash = found.as_ref().and_then(|u| u.password_hash.clone());
    let ok = verify_password_constant_time(req.password, hash).await;
    let Some(found) = found.filter(|_| ok) else {
        s.limiter.record_failure(&email_key);
        s.limiter.record_failure(&ip_key);
        return Err(ApiError::unauthorized("invalid email or password"));
    };
    s.limiter.clear(&email_key);
    // Only revealed after a correct password.
    if found.user.disabled_at.is_some() {
        return Err(ApiError::account_disabled());
    }
    let user = found.user;
    let device = Device::resolve(
        req.device_name.as_deref(),
        req.device_kind.as_deref(),
        &headers,
    );
    Ok(Json(
        issue_tokens(&s, user, &device, s.config.refresh_ttl).await?,
    ))
}

pub async fn refresh(
    State(s): State<AppState>,
    ApiJson(req): ApiJson<RefreshRequest>,
) -> ApiResult<Json<AuthTokens>> {
    let old_hash = hash_refresh_token(&req.refresh_token);
    // Disabled accounts get a clear 403 rather than a generic 401.
    if let Some(owner) = s.store.refresh_token_owner(&old_hash).await?
        && s.store.get_user(owner).await?.disabled_at.is_some()
    {
        return Err(ApiError::account_disabled());
    }
    let new_refresh = random_token(32);
    // The new token keeps the family's lifetime (180 days for Wear OS).
    let rotation = s
        .store
        .rotate_refresh_token(
            &old_hash,
            &hash_refresh_token(&new_refresh),
            s.config.refresh_ttl,
        )
        .await?;
    let user = s.store.get_user(rotation.user_id).await?;
    if user.disabled_at.is_some() {
        return Err(ApiError::account_disabled());
    }
    Ok(Json(AuthTokens {
        access_token: access_token(&s, user.id, Some(rotation.family_id))?,
        refresh_token: new_refresh,
        token_type: "Bearer".into(),
        expires_in: s.config.access_ttl.num_seconds(),
        user,
    }))
}

pub async fn logout(
    State(s): State<AppState>,
    ApiJson(req): ApiJson<RefreshRequest>,
) -> ApiResult<StatusCode> {
    s.store
        .revoke_refresh_token(&hash_refresh_token(&req.refresh_token))
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /auth/me` — also allowed while a temporary password is pending,
/// so clients can show the "change your password" screen.
pub async fn me(
    State(s): State<AppState>,
    PendingPasswordSession(session): PendingPasswordSession,
) -> ApiResult<Json<User>> {
    Ok(Json(s.store.get_user(session.user_id).await?))
}

/// Authenticated device asks for a 6-digit code to type on the watch.
pub async fn wear_pair_create(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<(StatusCode, Json<WearPairCode>)> {
    if !s.limiter.check_and_record(
        &format!("wear-pair-create:{uid}"),
        PAIR_CREATE_MAX,
        PAIR_CREATE_WINDOW,
    ) {
        return Err(ApiError::TooManyRequests);
    }
    let expires_at = Utc::now() + s.config.wear_pair_ttl;
    for _ in 0..8 {
        let code = format!("{:06}", rand::rng().random_range(0..1_000_000u32));
        match s
            .store
            .create_wear_pairing_code(uid, &hash_pairing_code(&s, &code), expires_at)
            .await
        {
            Ok(()) => {
                return Ok((
                    StatusCode::CREATED,
                    Json(WearPairCode {
                        code,
                        expires_at,
                        expires_in: s.config.wear_pair_ttl.num_seconds(),
                    }),
                ));
            }
            Err(StorageError::Conflict { .. }) => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Err(ApiError::Internal(
        "could not allocate a pairing code".into(),
    ))
}

/// The watch exchanges the code for its own long-lived session
/// (`POST /auth/wear-pair/exchange`, alias `POST /wear/pair`; the body field
/// may be `code` or `pairing_code`).
pub async fn wear_pair_exchange(
    State(s): State<AppState>,
    ip: ClientIp,
    ApiJson(req): ApiJson<WearPairExchange>,
) -> ApiResult<Json<AuthTokens>> {
    let key = format!("wear-pair:{}", ip.key());
    if s.limiter.is_blocked(&key, PAIR_MAX_FAILURES, PAIR_WINDOW)
        || s.limiter
            .is_blocked(PAIR_GLOBAL_KEY, PAIR_GLOBAL_MAX_FAILURES, PAIR_WINDOW)
    {
        return Err(ApiError::TooManyRequests);
    }
    let fail = || {
        s.limiter.record_failure(&key);
        s.limiter.record_failure(PAIR_GLOBAL_KEY);
    };
    let code = req.code.trim();
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        fail();
        return Err(ApiError::validation("code", "must be 6 digits"));
    }
    let Some(uid) = s
        .store
        .consume_wear_pairing_code(&hash_pairing_code(&s, code))
        .await?
    else {
        fail();
        return Err(ApiError::unauthorized("invalid or expired pairing code"));
    };
    let user = s.store.get_user(uid).await?;
    if user.disabled_at.is_some() {
        return Err(ApiError::account_disabled());
    }
    let device = Device {
        name: req
            .device_name
            .as_deref()
            .and_then(sanitize_device_name)
            .unwrap_or_else(|| "Wear OS".into()),
        kind: DeviceKind::Wear,
    };
    Ok(Json(
        issue_tokens(&s, user, &device, s.config.wear_refresh_ttl).await?,
    ))
}
