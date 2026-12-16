use thiserror::Error;
use tracker_core::CoreError;

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("{0} not found")]
    NotFound(&'static str),
    /// Optimistic concurrency failure or uniqueness clash. `current` carries the
    /// stored entity so clients can rebase without another round-trip.
    #[error("conflict: {message}")]
    Conflict {
        message: String,
        current: Option<serde_json::Value>,
    },
    #[error(transparent)]
    Invalid(#[from] CoreError),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    /// New accounts are not accepted (registration closed and the server
    /// already has accounts). Checked inside the creating transaction.
    #[error("registration is closed")]
    RegistrationClosed,
    /// The account exists but an administrator disabled it.
    #[error("account is disabled")]
    AccountDisabled,
    #[error("database error: {0}")]
    Database(sqlx::Error),
    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
    #[error("migration error: {0}")]
    Migration(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl StorageError {
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::Conflict {
            message: message.into(),
            current: None,
        }
    }
    pub fn invalid(field: &str, message: impl Into<String>) -> Self {
        Self::Invalid(CoreError::validation(field, message))
    }
}

impl From<sqlx::Error> for StorageError {
    /// Maps SQLite constraint failures onto domain errors.
    fn from(e: sqlx::Error) -> Self {
        if let sqlx::Error::Database(db) = &e {
            let msg = db.message().to_string();
            if msg.contains("FOREIGN KEY") {
                return Self::invalid("reference", "a referenced entity does not exist");
            }
            if msg.contains("UNIQUE") {
                return Self::conflict("a record with the same unique key already exists");
            }
            if msg.contains("CHECK") {
                return Self::invalid("record", "violates a database constraint");
            }
        }
        Self::Database(e)
    }
}

pub type StorageResult<T> = Result<T, StorageError>;
