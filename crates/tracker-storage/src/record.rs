//! Generic persistence for synchronised entities ("JSON document + projected
//! columns") and the sync-log writer.

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde::de::DeserializeOwned;
use sqlx::sqlite::{SqliteArguments, SqliteConnection, SqliteRow};
use sqlx::{Arguments, Row};
use tracker_core::attachments::AttachmentMeta;
use tracker_core::models::{
    Client, Goal, Project, QuickActivity, Tag, Task, TimeEntry, normalize_synced_icon,
};
use tracker_core::sync::{SyncEntity, SyncEntityType};
use uuid::Uuid;

use crate::{ChangeNotice, StorageError, StorageResult, WriteTx};

pub(crate) fn ms(dt: DateTime<Utc>) -> i64 {
    dt.timestamp_millis()
}

pub(crate) fn from_ms(v: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(v).unwrap_or_default()
}

pub(crate) fn opt_ms(dt: Option<DateTime<Utc>>) -> Option<i64> {
    dt.map(ms)
}

pub(crate) fn uuid_of(row: &SqliteRow, col: &str) -> StorageResult<Uuid> {
    let s: String = row.try_get(col)?;
    Uuid::parse_str(&s).map_err(|e| StorageError::Migration(format!("bad uuid in {col}: {e}")))
}

/// Projected column value.
pub(crate) enum Val {
    Text(Option<String>),
    Int(Option<i64>),
}

fn uuid_val(v: Option<Uuid>) -> Val {
    Val::Text(v.map(|u| u.to_string()))
}

fn bool_val(v: bool) -> Val {
    Val::Int(Some(i64::from(v)))
}

/// Entities referenced by a record (validated for ownership before writes).
#[derive(Debug, Default)]
pub(crate) struct Refs {
    pub client: Option<Uuid>,
    pub project: Option<Uuid>,
    pub task: Option<Uuid>,
    pub tags: Vec<Uuid>,
    pub quick_activity: Option<Uuid>,
}

pub(crate) trait Record:
    SyncEntity + Serialize + DeserializeOwned + Clone + Send + Sync + Unpin + 'static
{
    const TABLE: &'static str;
    const LABEL: &'static str;
    fn projections(&self) -> Vec<(&'static str, Val)>;
    fn refs(&self) -> Refs {
        Refs::default()
    }
    /// JSON stored in the `data` column.
    fn stored_json(&self) -> StorageResult<String> {
        Ok(serde_json::to_string(self)?)
    }
    /// Entities whose API form embeds attachment metadata.
    const HAS_ATTACHMENTS: bool = false;
    fn set_attachments(&mut self, _attachments: Vec<AttachmentMeta>) {}
    /// Hook run before a (possibly soft-deleted) record from sync is saved.
    fn before_soft_delete(&mut self, _now: DateTime<Utc>) {}
    /// Validates client-sent values of a sync push against the stored row
    /// (`current`): e.g. new or changed icons must pass `normalize_icon`.
    fn check_incoming(&mut self, _current: Option<&Self>) -> StorageResult<()> {
        Ok(())
    }
}

/// Strict icon check for sync pushes; an unchanged legacy icon is kept.
fn check_synced_icon(icon: &mut Option<String>, existing: Option<&str>) -> StorageResult<()> {
    *icon = normalize_synced_icon("icon", icon.as_deref(), existing)?;
    Ok(())
}

impl Record for Client {
    const TABLE: &'static str = "clients";
    const LABEL: &'static str = "client";
    fn projections(&self) -> Vec<(&'static str, Val)> {
        vec![
            ("name", Val::Text(Some(self.name.clone()))),
            ("archived", bool_val(self.archived)),
        ]
    }
}

impl Record for Project {
    const TABLE: &'static str = "projects";
    const LABEL: &'static str = "project";
    fn check_incoming(&mut self, current: Option<&Self>) -> StorageResult<()> {
        check_synced_icon(&mut self.icon, current.and_then(|c| c.icon.as_deref()))
    }
    fn projections(&self) -> Vec<(&'static str, Val)> {
        vec![
            ("client_id", uuid_val(self.client_id)),
            ("name", Val::Text(Some(self.name.clone()))),
            ("pinned", bool_val(self.pinned)),
            ("archived", bool_val(self.archived)),
        ]
    }
    fn refs(&self) -> Refs {
        Refs {
            client: self.client_id,
            ..Default::default()
        }
    }
}

impl Record for Task {
    const TABLE: &'static str = "tasks";
    const LABEL: &'static str = "task";
    fn projections(&self) -> Vec<(&'static str, Val)> {
        vec![
            ("project_id", uuid_val(Some(self.project_id))),
            ("name", Val::Text(Some(self.name.clone()))),
            ("archived", bool_val(self.archived)),
        ]
    }
    fn refs(&self) -> Refs {
        Refs {
            project: Some(self.project_id),
            ..Default::default()
        }
    }
}

impl Record for Tag {
    const TABLE: &'static str = "tags";
    const LABEL: &'static str = "tag";
    fn check_incoming(&mut self, current: Option<&Self>) -> StorageResult<()> {
        check_synced_icon(&mut self.icon, current.and_then(|c| c.icon.as_deref()))
    }
    fn projections(&self) -> Vec<(&'static str, Val)> {
        vec![
            ("name", Val::Text(Some(self.name.clone()))),
            ("archived", bool_val(self.archived)),
            ("icon", Val::Text(self.icon.clone())),
        ]
    }
}

impl Record for QuickActivity {
    const TABLE: &'static str = "quick_activities";
    const LABEL: &'static str = "quick activity";
    fn check_incoming(&mut self, current: Option<&Self>) -> StorageResult<()> {
        check_synced_icon(&mut self.icon, current.and_then(|c| c.icon.as_deref()))
    }
    fn projections(&self) -> Vec<(&'static str, Val)> {
        vec![
            ("project_id", uuid_val(self.project_id)),
            ("task_id", uuid_val(self.task_id)),
            ("name", Val::Text(Some(self.name.clone()))),
            ("sort_order", Val::Int(Some(i64::from(self.sort_order)))),
            ("pinned_to_wear", bool_val(self.pinned_to_wear)),
            ("archived", bool_val(self.archived)),
        ]
    }
    fn refs(&self) -> Refs {
        Refs {
            project: self.project_id,
            task: self.task_id,
            tags: self.tag_ids.clone(),
            ..Default::default()
        }
    }
}

impl Record for Goal {
    const TABLE: &'static str = "goals";
    const LABEL: &'static str = "goal";
    fn projections(&self) -> Vec<(&'static str, Val)> {
        vec![
            ("name", Val::Text(Some(self.name.clone()))),
            ("archived", bool_val(self.archived)),
        ]
    }
    /// Every id the scope references: a combined filter's project, task and
    /// tags are all checked (ownership, and the task within the project).
    fn refs(&self) -> Refs {
        let f = self.effective_filter();
        Refs {
            project: f.project_id,
            task: f.task_id,
            tags: f.tag_ids,
            ..Default::default()
        }
    }
    /// Older sync clients know nothing of `filter` and push it back absent:
    /// with an unchanged `scope` (the fallback they parsed) the stored
    /// combined filter is kept.
    fn check_incoming(&mut self, current: Option<&Self>) -> StorageResult<()> {
        if let Some(cur) = current
            && self.filter.is_none()
            && cur.filter.is_some()
            && self.scope == cur.scope
        {
            self.filter = cur.filter.clone();
        }
        Ok(())
    }
}

impl Record for TimeEntry {
    const TABLE: &'static str = "time_entries";
    const LABEL: &'static str = "time entry";
    fn projections(&self) -> Vec<(&'static str, Val)> {
        vec![
            ("project_id", uuid_val(self.project_id)),
            ("task_id", uuid_val(self.task_id)),
            ("quick_activity_id", uuid_val(self.quick_activity_id)),
            ("kind", Val::Text(Some(self.kind.as_str().into()))),
            ("state", Val::Text(Some(self.state.as_str().into()))),
            ("description", Val::Text(Some(self.description.clone()))),
            ("start_time", Val::Int(Some(ms(self.start_time)))),
            ("end_time", Val::Int(opt_ms(self.end_time))),
        ]
    }
    fn refs(&self) -> Refs {
        Refs {
            project: self.project_id,
            task: self.task_id,
            tags: self.tag_ids.clone(),
            quick_activity: self.quick_activity_id,
            ..Default::default()
        }
    }
    const HAS_ATTACHMENTS: bool = true;
    fn set_attachments(&mut self, attachments: Vec<AttachmentMeta>) {
        self.attachments = attachments;
    }
    /// A timer deleted while active stops at its deletion time, so time in
    /// the trash is never counted.
    fn before_soft_delete(&mut self, now: DateTime<Utc>) {
        if let Some(deleted_at) = self.deleted_at
            && self.is_active()
        {
            let at = self.clamp_action_time(deleted_at, now);
            // Cannot fail for an active timer with a clamped time.
            let _ = self.stop(at);
        }
    }
    /// Attachments live in their own table; never duplicate them in `data`.
    fn stored_json(&self) -> StorageResult<String> {
        let mut v = serde_json::to_value(self)?;
        if let Some(obj) = v.as_object_mut() {
            obj.remove("attachments");
        }
        Ok(v.to_string())
    }
}

/// Adds a bind argument to a dynamically built query.
pub(crate) fn push_arg<'q, T>(args: &mut SqliteArguments<'q>, value: T) -> StorageResult<()>
where
    T: 'q + sqlx::Encode<'q, sqlx::Sqlite> + sqlx::Type<sqlx::Sqlite>,
{
    args.add(value)
        .map_err(|e| StorageError::Migration(format!("bind failed: {e}")))
}

fn bind(args: &mut SqliteArguments<'_>, v: Val) -> StorageResult<()> {
    match v {
        Val::Text(t) => push_arg(args, t),
        Val::Int(i) => push_arg(args, i),
    }
}

/// Loads one record owned by `user_id` (including soft-deleted ones).
pub(crate) async fn fetch<R: Record>(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    id: Uuid,
) -> StorageResult<Option<R>> {
    let sql = format!("SELECT data FROM {} WHERE id = ? AND user_id = ?", R::TABLE);
    let row: Option<(String,)> = sqlx::query_as(&sql)
        .bind(id.to_string())
        .bind(user_id.to_string())
        .fetch_optional(conn)
        .await?;
    row.map(|(data,)| serde_json::from_str(&data).map_err(StorageError::from))
        .transpose()
}

/// Like [`fetch`] but errors with 404 when missing.
pub(crate) async fn fetch_required<R: Record>(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    id: Uuid,
) -> StorageResult<R> {
    fetch(conn, user_id, id)
        .await?
        .ok_or(StorageError::NotFound(R::LABEL))
}

/// All records of a user, ordered by name / start.
pub(crate) async fn fetch_all<R: Record>(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    include_deleted: bool,
) -> StorageResult<Vec<R>> {
    let filter = if include_deleted {
        ""
    } else {
        "AND deleted_at IS NULL"
    };
    let order = match R::TABLE {
        "time_entries" => "start_time",
        "quick_activities" => "sort_order, name",
        _ => "name COLLATE NOCASE",
    };
    let sql = format!(
        "SELECT data FROM {} WHERE user_id = ? {filter} ORDER BY {order}",
        R::TABLE
    );
    let rows: Vec<(String,)> = sqlx::query_as(&sql)
        .bind(user_id.to_string())
        .fetch_all(conn)
        .await?;
    rows.into_iter()
        .map(|(d,)| serde_json::from_str(&d).map_err(StorageError::from))
        .collect()
}

/// Verifies every referenced entity exists and belongs to `user_id`, and that
/// a task belongs to the referenced project.
pub(crate) async fn check_refs(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    refs: &Refs,
) -> StorageResult<()> {
    async fn owner(
        conn: &mut SqliteConnection,
        table: &str,
        id: Uuid,
    ) -> StorageResult<Option<String>> {
        let sql = format!("SELECT user_id FROM {table} WHERE id = ?");
        Ok(sqlx::query_scalar(&sql)
            .bind(id.to_string())
            .fetch_optional(conn)
            .await?)
    }
    let uid = user_id.to_string();
    for (table, field, id) in [
        ("clients", "client_id", refs.client),
        ("projects", "project_id", refs.project),
        ("quick_activities", "quick_activity_id", refs.quick_activity),
    ] {
        if let Some(id) = id
            && owner(conn, table, id).await?.as_deref() != Some(uid.as_str())
        {
            return Err(StorageError::invalid(
                field,
                format!("unknown {field} {id}"),
            ));
        }
    }
    if let Some(task) = refs.task {
        let row: Option<(String, String)> =
            sqlx::query_as("SELECT user_id, project_id FROM tasks WHERE id = ?")
                .bind(task.to_string())
                .fetch_optional(&mut *conn)
                .await?;
        match row {
            Some((u, p)) if u == uid => {
                if let Some(project) = refs.project
                    && p != project.to_string()
                {
                    return Err(StorageError::invalid(
                        "task_id",
                        "task does not belong to the project",
                    ));
                }
            }
            _ => {
                return Err(StorageError::invalid(
                    "task_id",
                    format!("unknown task_id {task}"),
                ));
            }
        }
    }
    for tag in &refs.tags {
        if owner(conn, "tags", *tag).await?.as_deref() != Some(uid.as_str()) {
            return Err(StorageError::invalid(
                "tag_ids",
                format!("unknown tag {tag}"),
            ));
        }
    }
    Ok(())
}

/// Upserts a record and appends it to the sync log. Returns the new `seq`.
/// The full API representation `payload` is logged (for entries: with attachments).
pub(crate) async fn save<R: Record>(
    tx: &mut WriteTx,
    rec: &R,
    client_id: Option<&str>,
) -> StorageResult<i64> {
    let proj = rec.projections();
    let mut cols = vec![
        "id",
        "user_id",
        "revision",
        "updated_at",
        "deleted_at",
        "data",
    ];
    cols.extend(proj.iter().map(|(c, _)| *c));
    let placeholders = vec!["?"; cols.len()].join(", ");
    let updates = cols[2..]
        .iter()
        .map(|c| format!("{c} = excluded.{c}"))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "INSERT INTO {t} ({cols}) VALUES ({placeholders}) ON CONFLICT(id) DO UPDATE SET {updates} WHERE {t}.user_id = excluded.user_id",
        t = R::TABLE,
        cols = cols.join(", "),
    );
    let mut args = SqliteArguments::default();
    bind(&mut args, Val::Text(Some(rec.entity_id().to_string())))?;
    bind(&mut args, Val::Text(Some(rec.owner_id().to_string())))?;
    bind(&mut args, Val::Int(Some(rec.revision())))?;
    bind(&mut args, Val::Int(Some(ms(rec.updated_at()))))?;
    bind(&mut args, Val::Int(opt_ms(rec.deleted_at())))?;
    bind(&mut args, Val::Text(Some(rec.stored_json()?)))?;
    for (_, v) in proj {
        bind(&mut args, v)?;
    }
    let done = sqlx::query_with(&sql, args).execute(tx.conn()).await?;
    if done.rows_affected() != 1 {
        return Err(StorageError::conflict(format!(
            "{} id is already in use",
            R::LABEL
        )));
    }
    let payload = serde_json::to_string(rec)?;
    log_change(
        tx,
        rec.owner_id(),
        R::ENTITY_TYPE,
        rec.entity_id(),
        rec.revision(),
        rec.deleted_at().is_some(),
        &payload,
        rec.updated_at(),
        client_id,
    )
    .await
}

/// Appends to the (compacted) sync log and queues a change notice.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn log_change(
    tx: &mut WriteTx,
    user_id: Uuid,
    entity_type: SyncEntityType,
    entity_id: Uuid,
    revision: i64,
    deleted: bool,
    payload_json: &str,
    updated_at: DateTime<Utc>,
    client_id: Option<&str>,
) -> StorageResult<i64> {
    sqlx::query("DELETE FROM sync_log WHERE user_id = ? AND entity_type = ? AND entity_id = ?")
        .bind(user_id.to_string())
        .bind(entity_type.as_str())
        .bind(entity_id.to_string())
        .execute(tx.conn())
        .await?;
    let seq: i64 = sqlx::query_scalar(
        "INSERT INTO sync_log (user_id, entity_type, entity_id, revision, deleted, payload_json, updated_at, client_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
    )
    .bind(user_id.to_string())
    .bind(entity_type.as_str())
    .bind(entity_id.to_string())
    .bind(revision)
    .bind(deleted)
    .bind(payload_json)
    .bind(ms(updated_at))
    .bind(client_id)
    .fetch_one(tx.conn())
    .await?;
    tx.notify(ChangeNotice {
        user_id,
        seq,
        entity_type,
        entity_id,
        revision,
        deleted,
        client_id: client_id.map(str::to_string),
    });
    Ok(seq)
}

/// Applies `expected_revision` optimistic concurrency.
pub(crate) fn check_revision<R: Record>(rec: &R, expected: Option<i64>) -> StorageResult<()> {
    match expected {
        Some(exp) if exp != rec.revision() => Err(StorageError::Conflict {
            message: format!(
                "{} was modified (expected revision {exp}, found {})",
                R::LABEL,
                rec.revision()
            ),
            current: serde_json::to_value(rec).ok(),
        }),
        _ => Ok(()),
    }
}

/// Bumps revision/updated_at, validates, checks references and saves.
pub(crate) async fn commit_update<R: Record>(
    tx: &mut WriteTx,
    rec: &mut R,
    now: DateTime<Utc>,
    client_id: Option<&str>,
) -> StorageResult<i64> {
    rec.check()?;
    check_refs(tx.conn(), rec.owner_id(), &rec.refs()).await?;
    if R::HAS_ATTACHMENTS {
        let (owner, id) = (rec.owner_id(), rec.entity_id());
        let mut map = crate::entries::attachments_for(tx.conn(), owner, &[id]).await?;
        rec.set_attachments(map.remove(&id).unwrap_or_default());
    }
    let next = rec
        .revision()
        .checked_add(1)
        .ok_or_else(|| StorageError::invalid("revision", "revision overflow"))?;
    rec.set_revision(next);
    rec.set_updated_at(now);
    save(tx, rec, client_id).await
}
