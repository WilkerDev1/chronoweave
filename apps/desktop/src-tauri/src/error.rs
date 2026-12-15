//! Error type returned by every Tauri IPC command.
//!
//! Serialised as `{ "code": "...", "message": "...", "field"?: "...", "current"?: {...} }`
//! so the web UI can branch on `code` exactly like it does on the REST API's
//! error bodies (`not_found`, `conflict`, `validation`, ...).

use serde::Serialize;
use tracker_core::CoreError;
use tracker_storage::StorageError;

#[derive(Debug, Clone, Serialize, thiserror::Error)]
#[error("{code}: {message}")]
pub struct CommandError {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    /// For conflicts: the stored entity, so the UI can rebase without a reload.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<serde_json::Value>,
}

pub type CommandResult<T> = Result<T, CommandError>;

impl CommandError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            field: None,
            current: None,
        }
    }

    pub fn invalid(field: &str, message: impl Into<String>) -> Self {
        Self {
            field: Some(field.to_string()),
            ..Self::new("validation", message)
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("internal", message)
    }

    /// Returned by the Wear OS bridge commands on desktop builds.
    pub fn unsupported_on_desktop(what: &str) -> Self {
        Self::new(
            "unsupported_on_desktop",
            format!("{what} is only available in the Android app"),
        )
    }
}

impl From<StorageError> for CommandError {
    fn from(e: StorageError) -> Self {
        match e {
            StorageError::NotFound(what) => Self::new("not_found", format!("{what} not found")),
            StorageError::Conflict { message, current } => Self {
                current,
                ..Self::new("conflict", message)
            },
            StorageError::Invalid(CoreError::Validation { field, message }) => {
                Self::invalid(&field, message)
            }
            StorageError::Invalid(CoreError::InvalidState(m)) => Self::new("invalid_state", m),
            StorageError::Unauthorized(m) => Self::new("unauthorized", m),
            other => {
                tracing::error!(error = %other, "local storage error");
                Self::internal(other.to_string())
            }
        }
    }
}

impl From<CoreError> for CommandError {
    fn from(e: CoreError) -> Self {
        StorageError::Invalid(e).into()
    }
}

impl From<std::io::Error> for CommandError {
    fn from(e: std::io::Error) -> Self {
        Self::new("io", e.to_string())
    }
}

impl From<serde_json::Error> for CommandError {
    fn from(e: serde_json::Error) -> Self {
        Self::invalid("json", e.to_string())
    }
}

impl From<tauri::Error> for CommandError {
    fn from(e: tauri::Error) -> Self {
        Self::internal(e.to_string())
    }
}
