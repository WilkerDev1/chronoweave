//! Per-user settings (one row per user, synchronised as entity `settings`).

use chrono::Utc;
use sqlx::sqlite::SqliteConnection;
use tracker_core::models::{SettingsRecord, UserSettings};
use tracker_core::sync::SyncEntityType;
use uuid::Uuid;

use crate::record::{from_ms, log_change, ms};
use crate::{StorageError, StorageResult, Store, WriteTx};

pub(crate) async fn load_settings(
    conn: &mut SqliteConnection,
    user_id: Uuid,
) -> StorageResult<SettingsRecord> {
    let row: Option<(String, i64, i64)> =
        sqlx::query_as("SELECT data, revision, updated_at FROM user_settings WHERE user_id = ?")
            .bind(user_id.to_string())
            .fetch_optional(conn)
            .await?;
    Ok(match row {
        Some((data, revision, updated_at)) => SettingsRecord {
            user_id,
            settings: serde_json::from_str(&data)?,
            revision,
            updated_at: from_ms(updated_at),
        },
        None => SettingsRecord {
            user_id,
            settings: UserSettings::default(),
            revision: 0,
            updated_at: Utc::now(),
        },
    })
}

pub(crate) async fn write_settings(
    tx: &mut WriteTx,
    rec: &SettingsRecord,
    client_id: Option<&str>,
) -> StorageResult<i64> {
    sqlx::query(
        "INSERT INTO user_settings (user_id, revision, updated_at, data) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at, data = excluded.data",
    )
    .bind(rec.user_id.to_string())
    .bind(rec.revision)
    .bind(ms(rec.updated_at))
    .bind(serde_json::to_string(&rec.settings)?)
    .execute(tx.conn())
    .await?;
    // Canonical sync payload: the bare `UserSettings` (revision and
    // timestamp travel in the sync record itself).
    let payload = serde_json::to_string(&rec.settings)?;
    log_change(
        tx,
        rec.user_id,
        SyncEntityType::Settings,
        rec.user_id,
        rec.revision,
        false,
        &payload,
        rec.updated_at,
        client_id,
    )
    .await
}

/// Overlays a pushed/imported settings payload onto `base`. Accepts a bare
/// `UserSettings` object, a `SettingsRecord` (flat, with metadata) or a
/// `{ "settings": { ... } }` envelope. Fields missing from the payload keep
/// their current value, so partial payloads never reset preferences.
pub(crate) fn merge_settings_payload(
    base: &UserSettings,
    payload: serde_json::Value,
) -> StorageResult<UserSettings> {
    let mut payload = payload;
    let obj = payload
        .as_object_mut()
        .ok_or_else(|| StorageError::invalid("payload", "settings must be an object"))?;
    let fields = match obj.remove("settings") {
        Some(serde_json::Value::Object(inner)) => inner,
        Some(other) => {
            obj.insert("settings".into(), other);
            std::mem::take(obj)
        }
        None => std::mem::take(obj),
    };
    let mut merged = serde_json::to_value(base)?;
    if let Some(m) = merged.as_object_mut() {
        for (k, v) in fields {
            if m.contains_key(&k) {
                m.insert(k, v);
            }
        }
    }
    let mut settings: UserSettings = serde_json::from_value(merged)
        .map_err(|e| StorageError::invalid("payload", e.to_string()))?;
    settings.validate()?;
    Ok(settings)
}

impl Store {
    pub async fn get_settings(&self, user_id: Uuid) -> StorageResult<SettingsRecord> {
        let mut c = self.reader().await?;
        load_settings(&mut c, user_id).await
    }

    /// Replaces the settings (optionally guarded by `expected_revision`).
    pub async fn put_settings(
        &self,
        user_id: Uuid,
        mut settings: UserSettings,
        expected_revision: Option<i64>,
    ) -> StorageResult<SettingsRecord> {
        settings.validate()?;
        let mut tx = self.begin().await?;
        let mut rec = load_settings(tx.conn(), user_id).await?;
        if let Some(exp) = expected_revision
            && exp != rec.revision
        {
            return Err(StorageError::Conflict {
                message: format!(
                    "settings were modified (expected revision {exp}, found {})",
                    rec.revision
                ),
                current: serde_json::to_value(&rec).ok(),
            });
        }
        // Clients that predate the appearance fields omit them: keep the look.
        settings.keep_unset_appearance_from(&rec.settings);
        rec.settings = settings;
        rec.revision += 1;
        rec.updated_at = Utc::now();
        write_settings(&mut tx, &rec, None).await?;
        tx.commit().await?;
        Ok(rec)
    }
}
