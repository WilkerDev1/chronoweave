//! Self-service account management for every signed-in user: profile,
//! password, Google unlink, connected devices (sessions) and deletion.

use std::time::Duration as StdDuration;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use tracker_core::api::{
    AccountSessions, ChangePasswordRequest, ChangePasswordResponse, DeleteAccountRequest,
    RevokedSessions, UpdateProfileRequest,
};
use tracker_core::models::User;
use uuid::Uuid;

use crate::AppState;
use crate::auth::{
    ApiJson, ApiPath, AuthUser, PendingPasswordSession, hash_password, validate_password_field,
    verify_password,
};
use crate::error::{ApiError, ApiResult};

/// Wrong current-password attempts per account before `429`.
const VERIFY_MAX_FAILURES: usize = 10;
const VERIFY_WINDOW: StdDuration = StdDuration::from_secs(15 * 60);

/// Verifies the caller's current password (Argon2id, bounded concurrency,
/// rate-limited per account). `Ok` without a password when the account has
/// none (Google-only).
async fn check_current_password(
    s: &AppState,
    user_id: Uuid,
    current: Option<String>,
) -> ApiResult<bool> {
    let Some(hash) = s.store.password_hash(user_id).await? else {
        return Ok(false);
    };
    let key = format!("account-verify:{user_id}");
    if s.limiter
        .is_blocked(&key, VERIFY_MAX_FAILURES, VERIFY_WINDOW)
    {
        return Err(ApiError::TooManyRequests);
    }
    let Some(current) = current.filter(|c| !c.is_empty()) else {
        return Err(ApiError::validation(
            "current_password",
            "Introduce tu contraseña actual.",
        ));
    };
    if !verify_password(current, hash).await {
        s.limiter.record_failure(&key);
        // 422, not 401: a wrong password is a form error, never an expired
        // session (clients would refresh tokens and retry).
        return Err(ApiError::InvalidField {
            code: "invalid_password",
            field: "current_password",
            message: "La contraseña actual no es correcta.".into(),
        });
    }
    s.limiter.clear(&key);
    Ok(true)
}

/// `PATCH /account/profile`
pub async fn update_profile(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(req): ApiJson<UpdateProfileRequest>,
) -> ApiResult<Json<User>> {
    Ok(Json(
        s.store.update_display_name(uid, &req.display_name).await?,
    ))
}

/// `POST /account/password` — change the password (verifying the current
/// one) or set a first local password on a Google-only account. Allowed
/// while a temporary password is pending (it clears the flag).
pub async fn change_password(
    State(s): State<AppState>,
    PendingPasswordSession(session): PendingPasswordSession,
    ApiJson(req): ApiJson<ChangePasswordRequest>,
) -> ApiResult<Json<ChangePasswordResponse>> {
    validate_password_field("new_password", &req.new_password)?;
    check_current_password(&s, session.user_id, req.current_password).await?;
    let hash = hash_password(req.new_password).await?;
    let revoke = req.revoke_other_sessions.then_some(session.sid);
    let (user, revoked_sessions) = s
        .store
        .set_password(session.user_id, &hash, false, revoke)
        .await?;
    Ok(Json(ChangePasswordResponse {
        user,
        revoked_sessions,
    }))
}

/// `POST /account/google/unlink` — refused (409) without a local password.
pub async fn unlink_google(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<User>> {
    Ok(Json(s.store.unlink_google(uid).await?))
}

/// `GET /account/sessions` — connected devices, newest first.
pub async fn sessions(
    State(s): State<AppState>,
    PendingPasswordSession(session): PendingPasswordSession,
) -> ApiResult<Json<AccountSessions>> {
    let mut sessions = s.store.list_sessions(session.user_id).await?;
    for item in &mut sessions {
        item.is_current = session.sid == Some(item.id);
    }
    Ok(Json(AccountSessions { sessions }))
}

/// `DELETE /account/sessions/{id}` — signs that device out (its access
/// token stops working immediately).
pub async fn revoke_session(
    State(s): State<AppState>,
    PendingPasswordSession(session): PendingPasswordSession,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<StatusCode> {
    s.store.revoke_session(session.user_id, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /account/sessions/revoke-others` — needs a token that names its
/// session: a legacy token (no `sid`) cannot tell which session to keep.
pub async fn revoke_other_sessions(
    State(s): State<AppState>,
    PendingPasswordSession(session): PendingPasswordSession,
) -> ApiResult<Json<RevokedSessions>> {
    let Some(sid) = session.sid else {
        return Err(ApiError::conflict(
            "Vuelve a iniciar sesión para gestionar dispositivos.",
        ));
    };
    let revoked = s
        .store
        .revoke_other_sessions(session.user_id, Some(sid))
        .await?;
    Ok(Json(RevokedSessions { revoked }))
}

/// `DELETE /account` — permanently deletes the caller and all their data.
pub async fn delete_account(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(req): ApiJson<DeleteAccountRequest>,
) -> ApiResult<StatusCode> {
    let user = s.store.get_user(uid).await?;
    if !user.email.eq_ignore_ascii_case(req.confirm_email.trim()) {
        return Err(ApiError::validation(
            "confirm_email",
            "El correo no coincide con el de tu cuenta.",
        ));
    }
    check_current_password(&s, uid, req.current_password).await?;
    s.store.delete_user(uid).await?;
    tracing::info!(user = %uid, "account deleted by its owner");
    Ok(StatusCode::NO_CONTENT)
}
