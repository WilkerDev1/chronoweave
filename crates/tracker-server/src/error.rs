//! JSON error envelope: `{"error": {"code", "message", "field"?, "current"?}}`.

use axum::extract::multipart::MultipartError;
use axum::extract::rejection::{JsonRejection, PathRejection, QueryRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::json;
use tracker_core::CoreError;
use tracker_storage::StorageError;

#[derive(Debug)]
pub enum ApiError {
    BadRequest(String),
    Unauthorized(String),
    /// 403 with a machine-readable `code` (e.g. `account_disabled`).
    Forbidden {
        code: &'static str,
        message: String,
    },
    NotFound(String),
    Conflict {
        message: String,
        current: Option<serde_json::Value>,
    },
    InvalidState(String),
    Validation {
        field: String,
        message: String,
    },
    /// 422 with a specific `code` and `field` (e.g. `invalid_password`).
    /// Unlike 401, clients never treat it as an expired session.
    InvalidField {
        code: &'static str,
        field: &'static str,
        message: String,
    },
    PayloadTooLarge(String),
    TooManyRequests,
    NotConfigured(String),
    BadGateway(String),
    Internal(String),
}

pub type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub fn unauthorized(msg: impl Into<String>) -> Self {
        Self::Unauthorized(msg.into())
    }
    pub fn forbidden(code: &'static str, msg: impl Into<String>) -> Self {
        Self::Forbidden {
            code,
            message: msg.into(),
        }
    }
    pub fn account_disabled() -> Self {
        Self::forbidden("account_disabled", "Esta cuenta está desactivada.")
    }
    pub fn registration_closed() -> Self {
        Self::forbidden(
            "registration_closed",
            "El registro de nuevas cuentas está cerrado en este servidor.",
        )
    }
    pub fn password_change_required() -> Self {
        Self::forbidden(
            "password_change_required",
            "Debes cambiar tu contraseña temporal antes de continuar.",
        )
    }
    pub fn conflict(msg: impl Into<String>) -> Self {
        Self::Conflict {
            message: msg.into(),
            current: None,
        }
    }
    pub fn validation(field: &str, msg: impl Into<String>) -> Self {
        Self::Validation {
            field: field.into(),
            message: msg.into(),
        }
    }
}

impl From<CoreError> for ApiError {
    fn from(e: CoreError) -> Self {
        match e {
            CoreError::Validation { field, message } => Self::Validation { field, message },
            CoreError::InvalidState(m) => Self::InvalidState(m),
        }
    }
}

impl From<StorageError> for ApiError {
    fn from(e: StorageError) -> Self {
        match e {
            StorageError::NotFound(what) => Self::NotFound(format!("{what} not found")),
            StorageError::Conflict { message, current } => Self::Conflict { message, current },
            StorageError::Invalid(core) => core.into(),
            StorageError::Unauthorized(m) => Self::Unauthorized(m),
            StorageError::RegistrationClosed => Self::registration_closed(),
            StorageError::AccountDisabled => Self::account_disabled(),
            other => {
                tracing::error!(error = %other, "storage failure");
                Self::Internal("internal storage error".into())
            }
        }
    }
}

impl From<JsonRejection> for ApiError {
    fn from(r: JsonRejection) -> Self {
        match r.status() {
            StatusCode::PAYLOAD_TOO_LARGE => Self::PayloadTooLarge(r.body_text()),
            _ => Self::BadRequest(r.body_text()),
        }
    }
}

impl From<QueryRejection> for ApiError {
    fn from(r: QueryRejection) -> Self {
        Self::BadRequest(r.body_text())
    }
}

impl From<PathRejection> for ApiError {
    fn from(r: PathRejection) -> Self {
        Self::BadRequest(r.body_text())
    }
}

impl From<MultipartError> for ApiError {
    fn from(e: MultipartError) -> Self {
        match e.status() {
            StatusCode::PAYLOAD_TOO_LARGE => Self::PayloadTooLarge(e.body_text()),
            _ => Self::BadRequest(e.body_text()),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, code, message, extra) = match self {
            Self::BadRequest(m) => (StatusCode::BAD_REQUEST, "bad_request", m, json!({})),
            Self::Unauthorized(m) => (StatusCode::UNAUTHORIZED, "unauthorized", m, json!({})),
            Self::Forbidden { code, message } => (StatusCode::FORBIDDEN, code, message, json!({})),
            Self::NotFound(m) => (StatusCode::NOT_FOUND, "not_found", m, json!({})),
            Self::Conflict { message, current } => (
                StatusCode::CONFLICT,
                "conflict",
                message,
                json!({ "current": current }),
            ),
            Self::InvalidState(m) => (StatusCode::CONFLICT, "invalid_state", m, json!({})),
            Self::Validation { field, message } => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "validation_failed",
                message,
                json!({ "field": field }),
            ),
            Self::InvalidField {
                code,
                field,
                message,
            } => (
                StatusCode::UNPROCESSABLE_ENTITY,
                code,
                message,
                json!({ "field": field }),
            ),
            Self::PayloadTooLarge(m) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                m,
                json!({}),
            ),
            Self::TooManyRequests => (
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "too many attempts, try again later".into(),
                json!({}),
            ),
            Self::NotConfigured(m) => (StatusCode::NOT_IMPLEMENTED, "not_configured", m, json!({})),
            Self::BadGateway(m) => (StatusCode::BAD_GATEWAY, "upstream_error", m, json!({})),
            Self::Internal(m) => (StatusCode::INTERNAL_SERVER_ERROR, "internal", m, json!({})),
        };
        let mut err = json!({ "code": code, "message": message });
        if let (Some(obj), Some(extra)) = (err.as_object_mut(), extra.as_object()) {
            for (k, v) in extra {
                obj.insert(k.clone(), v.clone());
            }
        }
        (status, axum::Json(json!({ "error": err }))).into_response()
    }
}
