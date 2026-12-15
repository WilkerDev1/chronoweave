//! Privacy-preserving administration (administrators only).
//!
//! Invariant: these endpoints expose account metadata and aggregate counts
//! only. Entries, notes, descriptions, project/task/tag/goal names and
//! attachment names or contents of other users are never returned.

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::StatusCode;
use tracker_core::api::{
    AdminConfigPatch, AdminOverview, AdminResetPasswordRequest, AdminResetPasswordResponse,
    AdminUserList, AdminUserPatch, AdminUserSummary, ServerConfigView,
};
use uuid::Uuid;

use crate::AppState;
use crate::auth::{
    AdminUser, ApiJson, ApiPath, hash_password, temporary_password, validate_password_field,
};
use crate::error::{ApiError, ApiResult};

/// Length of generated temporary passwords.
const TEMP_PASSWORD_LEN: usize = 16;

/// `GET /admin/overview`
pub async fn overview(
    State(s): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<Json<AdminOverview>> {
    Ok(Json(s.store.admin_overview().await?))
}

/// `PATCH /admin/config`
pub async fn update_config(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    ApiJson(req): ApiJson<AdminConfigPatch>,
) -> ApiResult<Json<ServerConfigView>> {
    let registration_open = s.store.set_registration_open(req.registration_open).await?;
    tracing::info!(admin = %admin.user_id, registration_open, "server config changed");
    Ok(Json(ServerConfigView { registration_open }))
}

/// `GET /admin/users`
pub async fn users(State(s): State<AppState>, _admin: AdminUser) -> ApiResult<Json<AdminUserList>> {
    Ok(Json(AdminUserList {
        users: s.store.admin_list_users().await?,
    }))
}

/// `PATCH /admin/users/{id}` — promote/demote, disable/enable.
pub async fn update_user(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    ApiPath(id): ApiPath<Uuid>,
    ApiJson(patch): ApiJson<AdminUserPatch>,
) -> ApiResult<Json<AdminUserSummary>> {
    let summary = s.store.admin_update_user(admin.user_id, id, patch).await?;
    tracing::info!(admin = %admin.user_id, user = %id, ?patch, "account updated by admin");
    Ok(Json(summary))
}

/// `POST /admin/users/{id}/reset-password` — sets a temporary password
/// (generated unless one is given), flags it for change and signs the user
/// out everywhere.
pub async fn reset_password(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    ApiPath(id): ApiPath<Uuid>,
    body: Bytes,
) -> ApiResult<Json<AdminResetPasswordResponse>> {
    // The body is optional: empty means "generate a password".
    let req: AdminResetPasswordRequest = if body.iter().all(u8::is_ascii_whitespace) {
        AdminResetPasswordRequest::default()
    } else {
        serde_json::from_slice(&body).map_err(|e| ApiError::BadRequest(e.to_string()))?
    };
    if id == admin.user_id {
        return Err(ApiError::conflict(
            "Cambia tu propia contraseña desde tu cuenta.",
        ));
    }
    // 404 before spending an Argon2 computation.
    s.store.get_user(id).await?;
    let password = match req.new_password {
        Some(p) => {
            validate_password_field("new_password", &p)?;
            p
        }
        None => temporary_password(TEMP_PASSWORD_LEN),
    };
    let hash = hash_password(password.clone()).await?;
    let (_, revoked_sessions) = s.store.set_password(id, &hash, true, Some(None)).await?;
    tracing::info!(admin = %admin.user_id, user = %id, "password reset by admin");
    Ok(Json(AdminResetPasswordResponse {
        user_id: id,
        temporary_password: password,
        revoked_sessions,
    }))
}

/// `DELETE /admin/users/{id}` — deletes the account and everything it owns.
pub async fn delete_user(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<StatusCode> {
    if id == admin.user_id {
        return Err(ApiError::conflict(
            "Para eliminar tu propia cuenta usa la sección Cuenta.",
        ));
    }
    s.store.delete_user(id).await?;
    tracing::info!(admin = %admin.user_id, user = %id, "account deleted by admin");
    Ok(StatusCode::NO_CONTENT)
}
