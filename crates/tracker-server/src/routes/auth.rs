//! Email/password auth, refresh rotation, logout, profile and Wear OS pairing.

use std::time::Duration as StdDuration;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use chrono::Utc;
use rand::Rng;
use tracker_core::api::{
    AuthProviders, AuthTokens, LoginRequest, RefreshRequest, RegisterRequest, WearPairCode,
    WearPairExchange,
};
use tracker_core::models::User;
use tracker_storage::{NewUser, StorageError};

use crate::AppState;
use crate::auth::{
    ApiJson, AuthUser, access_token, hash_pairing_code, hash_password, hash_refresh_token,
    issue_tokens, random_token, validate_password, verify_password_constant_time,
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

pub async fn providers(State(s): State<AppState>) -> Json<AuthProviders> {
    Json(AuthProviders {
        email: true,
        google: s.config.google.is_some(),
        google_client_id: s.config.google.as_ref().map(|g| g.client_id.clone()),
    })
}

pub async fn register(
    State(s): State<AppState>,
    ip: ClientIp,
    ApiJson(req): ApiJson<RegisterRequest>,
) -> ApiResult<(StatusCode, Json<AuthTokens>)> {
    if !s.limiter.check_and_record(
        &format!("register-ip:{}", ip.key()),
        REGISTER_MAX,
        REGISTER_WINDOW,
    ) {
        return Err(ApiError::TooManyRequests);
    }
    validate_password(&req.password)?;
    let hash = hash_password(req.password).await?;
    let user = s
        .store
        .create_user(NewUser {
            email: req.email,
            display_name: req.display_name,
            password_hash: Some(hash),
            timezone: req.timezone,
            ..Default::default()
        })
        .await?;
    let tokens = issue_tokens(&s, user, None, s.config.refresh_ttl).await?;
    Ok((StatusCode::CREATED, Json(tokens)))
}

pub async fn login(
    State(s): State<AppState>,
    ip: ClientIp,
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
    Ok(Json(
        issue_tokens(
            &s,
            found.user,
            req.device_name.as_deref(),
            s.config.refresh_ttl,
        )
        .await?,
    ))
}

pub async fn refresh(
    State(s): State<AppState>,
    ApiJson(req): ApiJson<RefreshRequest>,
) -> ApiResult<Json<AuthTokens>> {
    let new_refresh = random_token(32);
    // The new token keeps the family's lifetime (180 days for Wear OS).
    let rotation = s
        .store
        .rotate_refresh_token(
            &hash_refresh_token(&req.refresh_token),
            &hash_refresh_token(&new_refresh),
            s.config.refresh_ttl,
        )
        .await?;
    let user = s.store.get_user(rotation.user_id).await?;
    Ok(Json(AuthTokens {
        access_token: access_token(&s, user.id)?,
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

pub async fn me(State(s): State<AppState>, AuthUser(uid): AuthUser) -> ApiResult<Json<User>> {
    Ok(Json(s.store.get_user(uid).await?))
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
    let device = req.device_name.as_deref().or(Some("Wear OS"));
    Ok(Json(
        issue_tokens(&s, user, device, s.config.wear_refresh_ttl).await?,
    ))
}
