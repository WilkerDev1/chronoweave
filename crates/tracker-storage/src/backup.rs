//! Full JSON backup (export / import) with base64-inlined attachments.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::Utc;
use sqlx::Row;
use tracker_core::analytics::{
    BACKUP_FORMAT, BACKUP_VERSION, BackupAttachment, BackupBundle, ImportSummary,
    is_supported_backup,
};
use tracker_core::attachments::{
    AttachmentMeta, sha256_hex, sniff_mime, validate_filename, validate_size,
};
use tracker_core::models::{Client, Goal, Project, QuickActivity, Tag, Task, TimeEntry};
use uuid::Uuid;

use crate::entries::{insert_attachment_meta, populate};
use crate::record::{Record, commit_update, fetch, fetch_all, from_ms, uuid_of};
use crate::settings::{load_settings, write_settings};
use crate::{StorageError, StorageResult, Store, WriteTx};

/// Revisions at or above this are rejected (leaves headroom for `+1`).
const MAX_IMPORT_REVISION: i64 = i64::MAX / 2;

/// Upserts imported records owned by `user_id`, keeping ids. Returns the count.
async fn import_records<R: Record>(
    tx: &mut WriteTx,
    user_id: Uuid,
    records: Vec<R>,
) -> StorageResult<u32> {
    let now = Utc::now();
    let mut n = 0;
    for mut rec in records {
        let id = rec.entity_id();
        if rec.revision() < 0 || rec.revision() >= MAX_IMPORT_REVISION {
            return Err(StorageError::invalid(
                "revision",
                format!("{} {id} has an invalid revision", R::LABEL),
            ));
        }
        let existing: Option<R> = fetch(tx.conn(), user_id, id).await?;
        // Missing revisions (0) count as 1; the import itself bumps it once more.
        let base = existing
            .map_or(0, |e| e.revision())
            .max(rec.revision())
            .max(1);
        rec.set_identity(id, user_id);
        rec.set_revision(base);
        let at = rec.updated_at().min(now);
        commit_update(tx, &mut rec, at, None)
            .await
            .map_err(|e| match e {
                StorageError::Conflict { .. } => {
                    StorageError::conflict(format!("{} {id} belongs to another account", R::LABEL))
                }
                other => other,
            })?;
        n += 1;
    }
    Ok(n)
}

impl Store {
    /// Exports everything a user owns, including soft-deleted rows. All reads
    /// run in one read transaction, so the bundle is a consistent snapshot.
    pub async fn export_backup(&self, user_id: Uuid) -> StorageResult<BackupBundle> {
        let mut c = self.reader().await?;
        sqlx::query("BEGIN").execute(&mut *c).await?;
        let result = export_in(&mut c, user_id).await;
        // Read-only: ending the snapshot cannot lose data.
        let _ = sqlx::query("ROLLBACK").execute(&mut *c).await;
        result
    }

    /// Restores a backup into `user_id`'s account (merge/upsert by id, all
    /// within one transaction). Attachment bytes are verified against their
    /// SHA-256 (when given) and re-sniffed. Accepts `chronoweave-backup-v1`
    /// and the legacy `tracker-backup` format.
    pub async fn import_backup(
        &self,
        user_id: Uuid,
        bundle: BackupBundle,
    ) -> StorageResult<ImportSummary> {
        import_in(self, user_id, bundle).await
    }
}

async fn export_in(c: &mut sqlx::SqliteConnection, user_id: Uuid) -> StorageResult<BackupBundle> {
    {
        let user = crate::users::user_in(&mut *c, user_id).await?;
        let settings = load_settings(&mut *c, user_id).await?;
        let entries: Vec<TimeEntry> = fetch_all(&mut *c, user_id, true).await?;
        let entries = populate(&mut *c, user_id, entries).await?;
        let rows = sqlx::query(
            "SELECT a.id, a.entry_id, a.name, a.mime_type, a.size, a.sha256, a.created_at, a.deleted_at, b.data
             FROM attachments a JOIN attachment_blobs b ON b.sha256 = a.sha256 WHERE a.user_id = ? ORDER BY a.created_at",
        )
        .bind(user_id.to_string())
        .fetch_all(&mut *c)
        .await?;
        let mut attachments = Vec::with_capacity(rows.len());
        for row in rows {
            let data: Vec<u8> = row.try_get("data")?;
            attachments.push(BackupAttachment {
                meta: AttachmentMeta {
                    id: uuid_of(&row, "id")?,
                    entry_id: uuid_of(&row, "entry_id")?,
                    name: row.try_get("name")?,
                    mime_type: row.try_get("mime_type")?,
                    size: row.try_get("size")?,
                    sha256: row.try_get("sha256")?,
                    created_at: from_ms(row.try_get("created_at")?),
                    deleted_at: row.try_get::<Option<i64>, _>("deleted_at")?.map(from_ms),
                },
                content_base64: B64.encode(&data),
            });
        }
        Ok(BackupBundle {
            format: BACKUP_FORMAT.into(),
            version: BACKUP_VERSION,
            exported_at: Utc::now(),
            user: Some(user),
            settings: Some(settings),
            clients: fetch_all(&mut *c, user_id, true).await?,
            projects: fetch_all(&mut *c, user_id, true).await?,
            tasks: fetch_all(&mut *c, user_id, true).await?,
            tags: fetch_all(&mut *c, user_id, true).await?,
            quick_activities: fetch_all(&mut *c, user_id, true).await?,
            goals: fetch_all(&mut *c, user_id, true).await?,
            time_entries: entries,
            attachments,
        })
    }
}

async fn import_in(
    store: &Store,
    user_id: Uuid,
    bundle: BackupBundle,
) -> StorageResult<ImportSummary> {
    {
        if !is_supported_backup(&bundle.format, bundle.version) {
            return Err(StorageError::invalid(
                "format",
                format!(
                    "unsupported backup format or version (expected {BACKUP_FORMAT} v{BACKUP_VERSION})"
                ),
            ));
        }
        let mut summary = ImportSummary::default();
        let mut tx = store.begin().await?;
        if let Some(s) = bundle.settings {
            let mut settings = s.settings;
            settings.validate()?;
            let mut current = load_settings(tx.conn(), user_id).await?;
            current.settings = settings;
            current.revision = current
                .revision
                .checked_add(1)
                .ok_or_else(|| StorageError::invalid("revision", "overflow"))?;
            current.updated_at = Utc::now();
            write_settings(&mut tx, &current, None).await?;
            summary.settings = true;
        }
        summary.clients = import_records::<Client>(&mut tx, user_id, bundle.clients).await?;
        summary.projects = import_records::<Project>(&mut tx, user_id, bundle.projects).await?;
        summary.tasks = import_records::<Task>(&mut tx, user_id, bundle.tasks).await?;
        summary.tags = import_records::<Tag>(&mut tx, user_id, bundle.tags).await?;
        summary.quick_activities =
            import_records::<QuickActivity>(&mut tx, user_id, bundle.quick_activities).await?;
        summary.goals = import_records::<Goal>(&mut tx, user_id, bundle.goals).await?;
        summary.time_entries =
            import_records::<TimeEntry>(&mut tx, user_id, bundle.time_entries).await?;

        let mut touched: Vec<Uuid> = Vec::new();
        for att in bundle.attachments {
            let data = B64
                .decode(att.content_base64.as_bytes())
                .map_err(|_| StorageError::invalid("attachments", "invalid base64 content"))?;
            validate_size(data.len())?;
            let sha256 = sha256_hex(&data);
            // Importers may omit the digest; when present it must match.
            if !att.meta.sha256.is_empty() && !sha256.eq_ignore_ascii_case(&att.meta.sha256) {
                return Err(StorageError::invalid(
                    "attachments",
                    format!("checksum mismatch for {}", att.meta.id),
                ));
            }
            let exists: Option<String> =
                sqlx::query_scalar("SELECT user_id FROM attachments WHERE id = ?")
                    .bind(att.meta.id.to_string())
                    .fetch_optional(tx.conn())
                    .await?;
            match exists {
                Some(owner) if owner == user_id.to_string() => continue,
                Some(_) => {
                    return Err(StorageError::conflict(
                        "attachment id belongs to another account",
                    ));
                }
                None => {}
            }
            if fetch::<TimeEntry>(tx.conn(), user_id, att.meta.entry_id)
                .await?
                .is_none()
            {
                return Err(StorageError::invalid(
                    "attachments",
                    "attachment references an unknown entry",
                ));
            }
            let name = validate_filename(&att.meta.name)?;
            sqlx::query("INSERT INTO attachment_blobs (sha256, size, data) VALUES (?, ?, ?) ON CONFLICT(sha256) DO NOTHING")
                .bind(&sha256)
                .bind(data.len() as i64)
                .bind(&data)
                .execute(tx.conn())
                .await?;
            let meta = AttachmentMeta {
                mime_type: sniff_mime(&data, &name).to_string(),
                name,
                size: data.len() as i64,
                sha256,
                ..att.meta
            };
            insert_attachment_meta(tx.conn(), user_id, &meta).await?;
            if !touched.contains(&meta.entry_id) {
                touched.push(meta.entry_id);
            }
            summary.attachments += 1;
        }
        // Re-log entries whose attachment list changed so sync clients see them.
        let now = Utc::now();
        for id in touched {
            if let Some(mut e) = fetch::<TimeEntry>(tx.conn(), user_id, id).await? {
                commit_update(&mut tx, &mut e, now, None).await?;
            }
        }
        tx.commit().await?;
        Ok(summary)
    }
}
