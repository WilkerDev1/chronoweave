use thiserror::Error;

/// Domain-level error. Storage and HTTP layers map these to 400/409/422.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum CoreError {
    /// Input failed validation; `field` names the offending field.
    #[error("{field}: {message}")]
    Validation { field: String, message: String },
    /// A timer transition is not allowed from the current state
    /// (e.g. pausing a paused timer, or a timestamp earlier than the segment start).
    #[error("invalid timer transition: {0}")]
    InvalidState(String),
}

impl CoreError {
    pub fn validation(field: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Validation {
            field: field.into(),
            message: message.into(),
        }
    }
}

pub type CoreResult<T> = Result<T, CoreError>;
