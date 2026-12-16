//! # tracker-core
//!
//! Pure, IO-free domain layer shared by the sync server, the desktop/Android
//! Tauri app and (through its JSON contracts) the Wear OS client.
//!
//! * [`models`] – entities, validation and the multi-segment timer state machine.
//! * [`analytics`] – timezone-aware reports, focus blocks, heatmaps, goals, CSV.
//! * [`sync`] – the revision based delta-sync protocol and conflict resolution.
//! * [`attachments`] – magic-byte MIME sniffing, filename safety, SHA-256.
//! * [`api`] – request/response DTOs shared by server and clients.
//! * [`appearance`] – accent palettes, density and WCAG contrast helpers.

pub mod analytics;
pub mod api;
pub mod appearance;
pub mod attachments;
pub mod error;
pub mod models;
pub mod sync;
pub mod time;
pub mod wear;

pub use error::CoreError;

/// Serde helper for PATCH bodies: distinguishes "field absent" (`None`) from
/// "explicitly null" (`Some(None)`).
pub mod double_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn deserialize<'de, T, D>(d: D) -> Result<Option<Option<T>>, D::Error>
    where
        T: Deserialize<'de>,
        D: Deserializer<'de>,
    {
        Option::<T>::deserialize(d).map(Some)
    }

    pub fn serialize<T, S>(v: &Option<Option<T>>, s: S) -> Result<S::Ok, S::Error>
    where
        T: Serialize,
        S: Serializer,
    {
        match v {
            Some(inner) => inner.serialize(s),
            None => s.serialize_none(),
        }
    }
}
