//! Server side of the delta-sync protocol (see `tracker_core::sync`).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use tracker_core::models::{Client, Goal, Project, QuickActivity, Tag, Task, TimeEntry};
use tracker_core::sync::{
    ConflictResolution, ServerVersion, SyncAck, SyncApplyStatus, SyncChange, SyncConflict,
    SyncDecision, SyncEntityType, SyncPullResponse, SyncPushResponse, SyncRecord,
    clamp_client_time, decide, sort_for_apply,
};
use uuid::Uuid;

use crate::entries::{attachments_for, stop_other_timers};
use crate::record::{Record, commit_update, fetch, from_ms};
use crate::settings::{load_settings, merge_settings_payload, write_settings};
use crate::{StorageError, StorageResult, Store, WriteTx};

pub const MAX_PUSH_CHANGES: usize = 1000;
pub const MAX_PULL_LIMIT: u32 = 1000;
pub const DEFAULT_PULL_LIMIT: u32 = 500;

#[derive(Serialize, Deserialize)]
struct Receipt {
    ack: SyncAck,
    conflict: Option<SyncConflict>,
}

type Outcome = (SyncAck, Option<SyncConflict>);

fn ack(change: &SyncChange, status: SyncApplyStatus, revision: i64, seq: Option<i64>) -> SyncAck {
    SyncAck {
        change_id: change.change_id,
        entity_type: change.entity_type,
        entity_id: change.entity_id,
        status,
        revision,
        seq,
        error: None,
    }
}

async fn apply_record<R: Record>(
    tx: &mut WriteTx,
    user_id: Uuid,
    client_id: &str,
    change: &SyncChange,
    now: DateTime<Utc>,
    strict: bool,
) -> StorageResult<Outcome> {
    let mut current: Option<R> = fetch(tx.conn(), user_id, change.entity_id).await?;
    // Conflict payloads must be the full API representation.
    if R::HAS_ATTACHMENTS
        && let Some(c) = current.as_mut()
    {
        let mut map = attachments_for(tx.conn(), user_id, &[change.entity_id]).await?;
        c.set_attachments(map.remove(&change.entity_id).unwrap_or_default());
    }
    let server = current.as_ref().map(|c| ServerVersion {
        revision: c.revision(),
        updated_at: c.updated_at(),
        deleted: c.deleted_at().is_some(),
    });
    let ts = clamp_client_time(change.updated_at, now);
    let current_rev = server.map_or(0, |s| s.revision);
    match decide(server, change, ts) {
        SyncDecision::Noop => Ok((
            ack(change, SyncApplyStatus::Unchanged, current_rev, None),
            None,
        )),
        SyncDecision::Conflict(ConflictResolution::ServerWins) => Ok((
            ack(change, SyncApplyStatus::Conflict, current_rev, None),
            Some(SyncConflict {
                change_id: change.change_id,
                entity_type: change.entity_type,
                entity_id: change.entity_id,
                base_revision: change.base_revision,
                server_revision: current_rev,
                resolution: ConflictResolution::ServerWins,
                server_payload: current.as_ref().map(serde_json::to_value).transpose()?,
            }),
        )),
        decision => {
            let mut rec: R = if change.deleted {
                current.clone().ok_or(StorageError::NotFound(R::LABEL))?
            } else {
                let payload = change
                    .payload
                    .clone()
                    .ok_or_else(|| StorageError::invalid("payload", "required unless deleted"))?;
                let mut rec: R = serde_json::from_value(payload)
                    .map_err(|e| StorageError::invalid("payload", e.to_string()))?;
                if strict {
                    rec.check_incoming(current.as_ref())?;
                }
                rec
            };
            // Never move `updated_at` backwards (clamped client clocks).
            let at = server.map_or(ts, |s| ts.max(s.updated_at));
            rec.set_identity(change.entity_id, user_id);
            rec.set_deleted_at(change.deleted.then_some(at));
            rec.set_revision(current_rev);
            rec.before_soft_delete(now);
            let seq = commit_update(tx, &mut rec, at, Some(client_id)).await?;
            let conflict = matches!(decision, SyncDecision::Conflict(_)).then(|| SyncConflict {
                change_id: change.change_id,
                entity_type: change.entity_type,
                entity_id: change.entity_id,
                base_revision: change.base_revision,
                server_revision: rec.revision(),
                resolution: ConflictResolution::ClientWins,
                server_payload: serde_json::to_value(&rec).ok(),
            });
            Ok((
                ack(change, SyncApplyStatus::Applied, rec.revision(), Some(seq)),
                conflict,
            ))
        }
    }
}

async fn apply_settings(
    tx: &mut WriteTx,
    user_id: Uuid,
    client_id: &str,
    change: &SyncChange,
    now: DateTime<Utc>,
) -> StorageResult<Outcome> {
    let mut current = load_settings(tx.conn(), user_id).await?;
    let server = (current.revision > 0).then_some(ServerVersion {
        revision: current.revision,
        updated_at: current.updated_at,
        deleted: false,
    });
    // Settings cannot be deleted; treat a delete as a no-op.
    if change.deleted {
        return Ok((
            ack(change, SyncApplyStatus::Unchanged, current.revision, None),
            None,
        ));
    }
    let ts = clamp_client_time(change.updated_at, now);
    let decision = decide(server, change, ts);
    if let SyncDecision::Conflict(ConflictResolution::ServerWins) = decision {
        return Ok((
            ack(change, SyncApplyStatus::Conflict, current.revision, None),
            Some(SyncConflict {
                change_id: change.change_id,
                entity_type: SyncEntityType::Settings,
                entity_id: user_id,
                base_revision: change.base_revision,
                server_revision: current.revision,
                resolution: ConflictResolution::ServerWins,
                server_payload: serde_json::to_value(&current).ok(),
            }),
        ));
    }
    let payload = change
        .payload
        .clone()
        .ok_or_else(|| StorageError::invalid("payload", "required"))?;
    let settings = merge_settings_payload(&current.settings, payload)?;
    current.settings = settings;
    current.revision = current
        .revision
        .checked_add(1)
        .ok_or_else(|| StorageError::invalid("revision", "overflow"))?;
    current.updated_at = ts.max(current.updated_at);
    let seq = write_settings(tx, &current, Some(client_id)).await?;
    let conflict = matches!(decision, SyncDecision::Conflict(_)).then(|| SyncConflict {
        change_id: change.change_id,
        entity_type: SyncEntityType::Settings,
        entity_id: user_id,
        base_revision: change.base_revision,
        server_revision: current.revision,
        resolution: ConflictResolution::ClientWins,
        server_payload: serde_json::to_value(&current).ok(),
    });
    Ok((
        ack(
            change,
            SyncApplyStatus::Applied,
            current.revision,
            Some(seq),
        ),
        conflict,
    ))
}

async fn apply_one(
    tx: &mut WriteTx,
    user_id: Uuid,
    client_id: &str,
    change: &SyncChange,
    now: DateTime<Utc>,
    strict: bool,
) -> StorageResult<Outcome> {
    if change.entity_type == SyncEntityType::Settings && change.entity_id != user_id {
        return Err(StorageError::invalid(
            "entity_id",
            "settings entity id must be the user id",
        ));
    }
    match change.entity_type {
        SyncEntityType::Client => {
            apply_record::<Client>(tx, user_id, client_id, change, now, strict).await
        }
        SyncEntityType::Project => {
            apply_record::<Project>(tx, user_id, client_id, change, now, strict).await
        }
        SyncEntityType::Task => {
            apply_record::<Task>(tx, user_id, client_id, change, now, strict).await
        }
        SyncEntityType::Tag => {
            apply_record::<Tag>(tx, user_id, client_id, change, now, strict).await
        }
        SyncEntityType::QuickActivity => {
            apply_record::<QuickActivity>(tx, user_id, client_id, change, now, strict).await
        }
        SyncEntityType::Goal => {
            apply_record::<Goal>(tx, user_id, client_id, change, now, strict).await
        }
        SyncEntityType::TimeEntry => {
            let outcome =
                apply_record::<TimeEntry>(tx, user_id, client_id, change, now, strict).await?;
            if outcome.0.status == SyncApplyStatus::Applied {
                if !change.deleted {
                    enforce_single_timer(tx, user_id, change.entity_id, now).await?;
                }
                // A linked Pomodoro focus block follows the pushed entry.
                if let Some(e) = fetch::<TimeEntry>(tx.conn(), user_id, change.entity_id).await? {
                    crate::pomodoro::on_entry_committed(tx, &e, now).await?;
                }
            }
            Ok(outcome)
        }
        SyncEntityType::Settings => apply_settings(tx, user_id, client_id, change, now).await,
        SyncEntityType::PomodoroSession => Err(StorageError::invalid(
            "entity_type",
            "pomodoro sessions are not synchronised",
        )),
    }
}

/// With `allow_multiple_timers` off, an active timer arriving through sync
/// stops every other active timer (newest change wins, as with a start).
async fn enforce_single_timer(
    tx: &mut WriteTx,
    user_id: Uuid,
    entry_id: Uuid,
    now: DateTime<Utc>,
) -> StorageResult<()> {
    let Some(entry) = fetch::<TimeEntry>(tx.conn(), user_id, entry_id).await? else {
        return Ok(());
    };
    if !entry.is_active() || entry.deleted_at.is_some() {
        return Ok(());
    }
    if load_settings(tx.conn(), user_id)
        .await?
        .settings
        .allow_multiple_timers
    {
        return Ok(());
    }
    let at = entry.running_since().unwrap_or(now);
    stop_other_timers(tx, user_id, Some(entry_id), at, now).await?;
    Ok(())
}

impl Store {
    /// Highest sync sequence number for the user (0 when nothing was logged).
    pub async fn current_seq(&self, user_id: Uuid) -> StorageResult<i64> {
        let mut c = self.reader().await?;
        let seq: Option<i64> =
            sqlx::query_scalar("SELECT MAX(seq) FROM sync_log WHERE user_id = ?")
                .bind(user_id.to_string())
                .fetch_one(&mut *c)
                .await?;
        Ok(seq.unwrap_or(0))
    }

    /// Every change with `seq > since_seq`, oldest first.
    pub async fn pull_changes(
        &self,
        user_id: Uuid,
        since_seq: i64,
        limit: Option<u32>,
    ) -> StorageResult<SyncPullResponse> {
        let limit = limit.unwrap_or(DEFAULT_PULL_LIMIT).clamp(1, MAX_PULL_LIMIT);
        let mut c = self.reader().await?;
        let rows = sqlx::query(
            "SELECT seq, entity_type, entity_id, revision, deleted, payload_json, updated_at, client_id
             FROM sync_log WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?",
        )
        .bind(user_id.to_string())
        .bind(since_seq)
        .bind(i64::from(limit) + 1)
        .fetch_all(&mut *c)
        .await?;
        let has_more = rows.len() > limit as usize;
        let mut changes = Vec::with_capacity(rows.len().min(limit as usize));
        // Rows of entity types this build does not know are skipped, but the
        // cursor still advances past them.
        let mut last_seen_seq = since_seq;
        for row in rows.iter().take(limit as usize) {
            last_seen_seq = row.try_get("seq")?;
            let et: String = row.try_get("entity_type")?;
            let Some(entity_type) = SyncEntityType::parse(&et) else {
                continue;
            };
            let payload: String = row.try_get("payload_json")?;
            let id: String = row.try_get("entity_id")?;
            changes.push(SyncRecord {
                seq: row.try_get("seq")?,
                entity_type,
                entity_id: Uuid::parse_str(&id)
                    .map_err(|e| StorageError::Migration(e.to_string()))?,
                revision: row.try_get("revision")?,
                deleted: row.try_get("deleted")?,
                payload: serde_json::from_str(&payload)?,
                updated_at: from_ms(row.try_get("updated_at")?),
                client_id: row.try_get("client_id")?,
            });
        }
        let next_seq = last_seen_seq;
        Ok(SyncPullResponse {
            changes,
            next_seq,
            has_more,
            server_time: Utc::now(),
        })
    }

    /// Applies a batch of client changes. Each change runs inside its own
    /// savepoint, so one invalid change never blocks the others. Replayed
    /// `change_id`s return their original result (idempotent).
    pub async fn push_changes(
        &self,
        user_id: Uuid,
        client_id: &str,
        changes: Vec<SyncChange>,
    ) -> StorageResult<SyncPushResponse> {
        self.push_changes_inner(user_id, client_id, changes, true)
            .await
    }

    /// Mirrors records already accepted by a `tracker-server` into this
    /// (local) store. Same protocol as [`Store::push_changes`], but values the
    /// server validated (e.g. legacy icons) are trusted as-is.
    pub async fn apply_server_changes(
        &self,
        user_id: Uuid,
        client_id: &str,
        changes: Vec<SyncChange>,
    ) -> StorageResult<SyncPushResponse> {
        self.push_changes_inner(user_id, client_id, changes, false)
            .await
    }

    async fn push_changes_inner(
        &self,
        user_id: Uuid,
        client_id: &str,
        mut changes: Vec<SyncChange>,
        strict: bool,
    ) -> StorageResult<SyncPushResponse> {
        let client_id = client_id.trim();
        if client_id.is_empty() || client_id.len() > 128 {
            return Err(StorageError::invalid(
                "client_id",
                "must be 1-128 characters",
            ));
        }
        if changes.len() > MAX_PUSH_CHANGES {
            return Err(StorageError::invalid(
                "changes",
                format!("at most {MAX_PUSH_CHANGES} changes per push"),
            ));
        }
        sort_for_apply(&mut changes);
        let now = Utc::now();
        let mut results = Vec::with_capacity(changes.len());
        let mut conflicts = Vec::new();
        let mut tx = self.begin().await?;
        for change in &changes {
            let receipt: Option<String> = sqlx::query_scalar(
                "SELECT result_json FROM sync_receipts WHERE user_id = ? AND change_id = ?",
            )
            .bind(user_id.to_string())
            .bind(change.change_id.to_string())
            .fetch_optional(tx.conn())
            .await?;
            if let Some(json) = receipt {
                let r: Receipt = serde_json::from_str(&json)?;
                results.push(r.ack);
                conflicts.extend(r.conflict);
                continue;
            }
            let notices_before = tx.notices.len();
            sqlx::query("SAVEPOINT sync_change")
                .execute(tx.conn())
                .await?;
            match apply_one(&mut tx, user_id, client_id, change, now, strict).await {
                Ok((a, conflict)) => {
                    sqlx::query("RELEASE SAVEPOINT sync_change")
                        .execute(tx.conn())
                        .await?;
                    let receipt = Receipt {
                        ack: a.clone(),
                        conflict: conflict.clone(),
                    };
                    sqlx::query("INSERT INTO sync_receipts (user_id, change_id, result_json, created_at) VALUES (?, ?, ?, ?)")
                        .bind(user_id.to_string())
                        .bind(change.change_id.to_string())
                        .bind(serde_json::to_string(&receipt)?)
                        .bind(now.timestamp_millis())
                        .execute(tx.conn())
                        .await?;
                    results.push(a);
                    conflicts.extend(conflict);
                }
                Err(err) => {
                    sqlx::query("ROLLBACK TO SAVEPOINT sync_change")
                        .execute(tx.conn())
                        .await?;
                    sqlx::query("RELEASE SAVEPOINT sync_change")
                        .execute(tx.conn())
                        .await?;
                    tx.notices.truncate(notices_before);
                    if matches!(err, StorageError::Database(_)) {
                        return Err(err);
                    }
                    let mut a = ack(change, SyncApplyStatus::Rejected, 0, None);
                    a.error = Some(err.to_string());
                    results.push(a);
                }
            }
        }
        // Receipts older than 30 days are no longer needed for retries.
        sqlx::query("DELETE FROM sync_receipts WHERE user_id = ? AND created_at < ?")
            .bind(user_id.to_string())
            .bind(now.timestamp_millis() - 30 * 86_400_000)
            .execute(tx.conn())
            .await?;
        let server_seq: Option<i64> =
            sqlx::query_scalar("SELECT MAX(seq) FROM sync_log WHERE user_id = ?")
                .bind(user_id.to_string())
                .fetch_one(tx.conn())
                .await?;
        tx.commit().await?;
        Ok(SyncPushResponse {
            results,
            conflicts,
            server_seq: server_seq.unwrap_or(0),
            server_time: now,
        })
    }
}
