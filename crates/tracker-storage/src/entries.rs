//! Time entries: multi-timer operations, manual/planned CRUD, trash,
//! description autocomplete, the project journal (bitácora) and attachments.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use sqlx::Row;
use sqlx::sqlite::{SqliteArguments, SqliteConnection, SqliteRow};
use tracker_core::api::{
    DescriptionSuggestion, EntryInput, EntryPatch, EntryQuery, JournalDay, JournalQuery,
    ProjectJournal, ReportAttachmentItem, ReportAttachmentsPage, ReportAttachmentsQuery,
    SplitEntryResponse, StartTimerRequest, StartTimerResponse, decode_attachment_cursor,
    encode_attachment_cursor,
};
use tracker_core::attachments::{
    AttachmentMeta, sha256_hex, sniff_mime, validate_filename, validate_size,
};
use tracker_core::models::{
    EntryFields, EntryKind, Project, QuickActivity, TimeEntry, TimerSegment, TimerState,
};
use tracker_core::time::{days_before, local_date, local_midnight, range_bounds};
use uuid::Uuid;

use crate::record::{commit_update, fetch, fetch_required, from_ms, ms, push_arg, uuid_of};
use crate::settings::load_settings;
use crate::{StorageError, StorageResult, Store, WriteTx};

const ATTACHMENT_COLS: &str = "id, entry_id, name, mime_type, size, sha256, created_at, deleted_at";

fn attachment_from_row(row: &SqliteRow) -> StorageResult<AttachmentMeta> {
    Ok(AttachmentMeta {
        id: uuid_of(row, "id")?,
        entry_id: uuid_of(row, "entry_id")?,
        name: row.try_get("name")?,
        mime_type: row.try_get("mime_type")?,
        size: row.try_get("size")?,
        sha256: row.try_get("sha256")?,
        created_at: from_ms(row.try_get("created_at")?),
        deleted_at: row.try_get::<Option<i64>, _>("deleted_at")?.map(from_ms),
    })
}

/// Non-deleted attachments for the given entries, grouped by entry.
pub(crate) async fn attachments_for(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    entry_ids: &[Uuid],
) -> StorageResult<HashMap<Uuid, Vec<AttachmentMeta>>> {
    let mut map: HashMap<Uuid, Vec<AttachmentMeta>> = HashMap::new();
    for chunk in entry_ids.chunks(500) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT {ATTACHMENT_COLS} FROM attachments WHERE user_id = ? AND deleted_at IS NULL AND entry_id IN ({placeholders}) ORDER BY created_at"
        );
        let mut q = sqlx::query(&sql).bind(user_id.to_string());
        for id in chunk {
            q = q.bind(id.to_string());
        }
        for row in q.fetch_all(&mut *conn).await? {
            let a = attachment_from_row(&row)?;
            map.entry(a.entry_id).or_default().push(a);
        }
    }
    Ok(map)
}

pub(crate) async fn populate(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    mut entries: Vec<TimeEntry>,
) -> StorageResult<Vec<TimeEntry>> {
    let ids: Vec<Uuid> = entries.iter().map(|e| e.id).collect();
    let mut map = attachments_for(conn, user_id, &ids).await?;
    for e in &mut entries {
        e.attachments = map.remove(&e.id).unwrap_or_default();
    }
    Ok(entries)
}

pub(crate) async fn fetch_entry(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    id: Uuid,
) -> StorageResult<Option<TimeEntry>> {
    match fetch::<TimeEntry>(conn, user_id, id).await? {
        Some(e) => Ok(populate(conn, user_id, vec![e]).await?.pop()),
        None => Ok(None),
    }
}

async fn fetch_live_entry(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    id: Uuid,
) -> StorageResult<TimeEntry> {
    match fetch_entry(conn, user_id, id).await? {
        Some(e) if e.deleted_at.is_none() => Ok(e),
        _ => Err(StorageError::NotFound("time entry")),
    }
}

/// Refreshes attachments (they are part of the logged payload) and commits.
/// A Pomodoro focus block linked to the entry follows the change in the
/// same transaction (pause, resume, correction, early stop, deletion).
pub(crate) async fn commit_entry(
    tx: &mut WriteTx,
    entry: &mut TimeEntry,
    now: DateTime<Utc>,
    client_id: Option<&str>,
) -> StorageResult<i64> {
    let seq = commit_update(tx, entry, now, client_id).await?;
    crate::pomodoro::on_entry_committed(tx, entry, now).await?;
    Ok(seq)
}

async fn query_entries(
    conn: &mut SqliteConnection,
    sql: &str,
    args: SqliteArguments<'_>,
) -> StorageResult<Vec<TimeEntry>> {
    let rows: Vec<(String,)> = sqlx::query_as_with(sql, args).fetch_all(conn).await?;
    rows.into_iter()
        .map(|(d,)| serde_json::from_str(&d).map_err(StorageError::from))
        .collect()
}

pub(crate) async fn active_entries(
    conn: &mut SqliteConnection,
    user_id: Uuid,
) -> StorageResult<Vec<TimeEntry>> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT data FROM time_entries WHERE user_id = ? AND deleted_at IS NULL AND state IN ('running', 'paused') ORDER BY start_time",
    )
    .bind(user_id.to_string())
    .fetch_all(&mut *conn)
    .await?;
    let entries = rows
        .into_iter()
        .map(|(d,)| serde_json::from_str(&d))
        .collect::<Result<Vec<TimeEntry>, _>>()?;
    populate(conn, user_id, entries).await
}

/// Entries (any kind, non-deleted) overlapping `[from, to)`; active timers included.
pub(crate) async fn entries_overlapping(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
) -> StorageResult<Vec<TimeEntry>> {
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT data FROM time_entries WHERE user_id = ? AND deleted_at IS NULL
         AND start_time < ? AND (end_time IS NULL OR end_time > ?) ORDER BY start_time",
    )
    .bind(user_id.to_string())
    .bind(ms(to))
    .bind(ms(from))
    .fetch_all(conn)
    .await?;
    rows.into_iter()
        .map(|(d,)| serde_json::from_str(&d).map_err(StorageError::from))
        .collect()
}

fn contains_ci(haystack: &str, needle_lower: &str) -> bool {
    haystack.to_lowercase().contains(needle_lower)
}

impl Store {
    // -------------------------------------------------------------- timers

    /// Starts a timer. Other active timers keep running unless `exclusive` is
    /// requested or the user disabled `allow_multiple_timers`, in which case
    /// they are stopped at the new timer's start — all in one transaction.
    pub async fn start_timer(
        &self,
        user_id: Uuid,
        req: StartTimerRequest,
    ) -> StorageResult<StartTimerResponse> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        let resp = start_timer_in(&mut tx, user_id, req, now).await?;
        tx.commit().await?;
        Ok(resp)
    }

    async fn timer_transition(
        &self,
        user_id: Uuid,
        id: Uuid,
        at: Option<DateTime<Utc>>,
        op: TimerOp,
        stop_others: bool,
    ) -> StorageResult<TimeEntry> {
        let mut tx = self.begin().await?;
        let now = Utc::now();
        let entry = timer_transition_in(&mut tx, user_id, id, at, op, stop_others, now).await?;
        tx.commit().await?;
        Ok(entry)
    }

    pub async fn pause_timer(
        &self,
        user_id: Uuid,
        id: Uuid,
        at: Option<DateTime<Utc>>,
    ) -> StorageResult<TimeEntry> {
        self.timer_transition(user_id, id, at, TimeEntry::pause, false)
            .await
    }

    /// Resumes a paused timer, or reopens a completed logged entry (the web
    /// app's "Undo" after Stop): a fresh open segment starts at `at` and the
    /// previous segments are kept.
    pub async fn resume_timer(
        &self,
        user_id: Uuid,
        id: Uuid,
        at: Option<DateTime<Utc>>,
    ) -> StorageResult<TimeEntry> {
        self.timer_transition(user_id, id, at, TimeEntry::resume_or_reopen, true)
            .await
    }

    /// Stops a timer at `at` (default: now). An explicit `at` earlier than a
    /// linked Pomodoro block's due time is honoured even when the block was
    /// already closed at `due_at` (see `pomodoro::early_stop`).
    pub async fn stop_timer(
        &self,
        user_id: Uuid,
        id: Uuid,
        at: Option<DateTime<Utc>>,
    ) -> StorageResult<TimeEntry> {
        let mut tx = self.begin().await?;
        let now = Utc::now();
        let entry = stop_timer_in(&mut tx, user_id, id, at, now).await?;
        tx.commit().await?;
        Ok(entry)
    }

    /// Active attachments of a live entry.
    pub async fn list_entry_attachments(
        &self,
        user_id: Uuid,
        entry_id: Uuid,
    ) -> StorageResult<Vec<AttachmentMeta>> {
        let mut c = self.reader().await?;
        Ok(fetch_live_entry(&mut c, user_id, entry_id)
            .await?
            .attachments)
    }

    /// Running and paused timers, oldest first.
    pub async fn list_active_timers(&self, user_id: Uuid) -> StorageResult<Vec<TimeEntry>> {
        let mut c = self.reader().await?;
        active_entries(&mut c, user_id).await
    }

    // ------------------------------------------------------------- entries

    /// Creates a completed logged or planned entry.
    pub async fn create_entry(&self, user_id: Uuid, input: EntryInput) -> StorageResult<TimeEntry> {
        let now = Utc::now();
        let fields = EntryFields {
            description: input.description,
            notes: input.notes,
            project_id: input.project_id,
            task_id: input.task_id,
            tag_ids: input.tag_ids,
            quick_activity_id: input.quick_activity_id,
        };
        let id = input.id.unwrap_or_else(Uuid::new_v4);
        let mut entry = TimeEntry::completed(
            id,
            user_id,
            fields,
            input.kind,
            input.start_time,
            input.end_time,
            now,
        )?;
        entry.revision = 0;
        let mut tx = self.begin().await?;
        if fetch::<TimeEntry>(tx.conn(), user_id, id).await?.is_some() {
            return Err(StorageError::conflict("time entry already exists"));
        }
        commit_entry(&mut tx, &mut entry, now, None).await?;
        tx.commit().await?;
        Ok(entry)
    }

    /// Returns an entry with its attachments (also when it is in the trash).
    pub async fn get_entry(&self, user_id: Uuid, id: Uuid) -> StorageResult<TimeEntry> {
        let mut c = self.reader().await?;
        fetch_entry(&mut c, user_id, id)
            .await?
            .ok_or(StorageError::NotFound("time entry"))
    }

    /// Lists non-deleted entries overlapping `[from, to)`, newest first.
    pub async fn list_entries(
        &self,
        user_id: Uuid,
        q: EntryQuery,
    ) -> StorageResult<Vec<TimeEntry>> {
        let mut sql =
            String::from("SELECT data FROM time_entries WHERE user_id = ? AND deleted_at IS NULL");
        let mut args = SqliteArguments::default();
        push_arg(&mut args, user_id.to_string())?;
        if let Some(to) = q.to {
            sql.push_str(" AND start_time < ?");
            push_arg(&mut args, ms(to))?;
        }
        if let Some(from) = q.from {
            sql.push_str(" AND (end_time IS NULL OR end_time > ?)");
            push_arg(&mut args, ms(from))?;
        }
        for (col, v) in [
            ("project_id", q.project_id.map(|v| v.to_string())),
            ("task_id", q.task_id.map(|v| v.to_string())),
            ("kind", q.kind.map(|k| k.as_str().to_string())),
            ("state", q.state.map(|s| s.as_str().to_string())),
        ] {
            if let Some(v) = v {
                sql.push_str(&format!(" AND {col} = ?"));
                push_arg(&mut args, v)?;
            }
        }
        sql.push_str(" ORDER BY start_time DESC");
        let limit = q.limit.unwrap_or(1000).clamp(1, 10_000) as usize;
        let post_filter =
            q.tag_id.is_some() || q.q.as_deref().is_some_and(|s| !s.trim().is_empty());
        if !post_filter {
            sql.push_str(&format!(" LIMIT {limit}"));
        }
        let mut c = self.reader().await?;
        let mut entries = query_entries(&mut c, &sql, args).await?;
        if post_filter {
            let needle =
                q.q.as_deref()
                    .map(|s| s.trim().to_lowercase())
                    .filter(|s| !s.is_empty());
            entries.retain(|e| {
                q.tag_id.is_none_or(|t| e.tag_ids.contains(&t))
                    && needle
                        .as_deref()
                        .is_none_or(|n| contains_ci(&e.description, n) || contains_ci(&e.notes, n))
            });
            entries.truncate(limit);
        }
        populate(&mut c, user_id, entries).await
    }

    /// Edits an entry with optional optimistic concurrency (`expected_revision`).
    pub async fn update_entry(
        &self,
        user_id: Uuid,
        id: Uuid,
        p: EntryPatch,
    ) -> StorageResult<TimeEntry> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        crate::pomodoro::resolve_due_for_entry(&mut tx, user_id, id, now).await?;
        let mut e = fetch_live_entry(tx.conn(), user_id, id).await?;
        crate::record::check_revision(&e, p.expected_revision)?;
        if let Some(v) = p.description {
            e.description = v;
        }
        if let Some(v) = p.notes {
            e.notes = v;
        }
        if let Some(v) = p.project_id {
            e.project_id = v;
            if v.is_none() {
                e.task_id = None;
            }
        }
        if let Some(v) = p.task_id {
            e.task_id = v;
        }
        if let Some(v) = p.tag_ids {
            e.tag_ids = v;
        }
        if let Some(kind) = p.kind {
            if kind == EntryKind::Planned && e.state != TimerState::Completed {
                return Err(StorageError::invalid(
                    "kind",
                    "stop the timer before turning it into a plan",
                ));
            }
            e.kind = kind;
        }
        match (p.start_time, p.end_time) {
            (Some(s), Some(end)) if e.state == TimerState::Completed && e.segments.len() == 1 => {
                if end <= s {
                    return Err(StorageError::invalid("end_time", "end must be after start"));
                }
                e.segments = vec![TimerSegment::closed(s, end)];
                e.normalize();
            }
            (s, end) => {
                if let Some(end) = end {
                    e.set_end(end)?;
                }
                if let Some(s) = s {
                    if e.is_active() {
                        if s > now + chrono::Duration::seconds(FUTURE_START_SKEW_SECS) {
                            return Err(StorageError::invalid(
                                "start_time",
                                "an active timer cannot start in the future",
                            ));
                        }
                        e.set_start(s.min(now))?;
                    } else {
                        e.set_start(s)?;
                    }
                }
            }
        }
        commit_entry(&mut tx, &mut e, now, None).await?;
        tx.commit().await?;
        Ok(e)
    }

    async fn set_entry_deleted(
        &self,
        user_id: Uuid,
        id: Uuid,
        deleted: bool,
    ) -> StorageResult<TimeEntry> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        if deleted {
            crate::pomodoro::resolve_due_for_entry(&mut tx, user_id, id, now).await?;
        }
        let mut e = fetch_entry(tx.conn(), user_id, id)
            .await?
            .ok_or(StorageError::NotFound("time entry"))?;
        if e.deleted_at.is_some() == deleted {
            return Ok(e);
        }
        if e.is_active() {
            // Time spent in the trash never counts: a deleted timer stops when
            // it is deleted, and a legacy active timer found in the trash
            // stops at its deletion time when restored.
            let at = e.clamp_action_time(e.deleted_at.unwrap_or(now), now);
            e.stop(at)?;
        }
        e.deleted_at = deleted.then_some(now);
        commit_entry(&mut tx, &mut e, now, None).await?;
        tx.commit().await?;
        Ok(e)
    }

    /// Moves an entry to the trash (soft delete). Active timers are stopped first.
    pub async fn delete_entry(&self, user_id: Uuid, id: Uuid) -> StorageResult<TimeEntry> {
        self.set_entry_deleted(user_id, id, true).await
    }

    pub async fn restore_entry(&self, user_id: Uuid, id: Uuid) -> StorageResult<TimeEntry> {
        self.set_entry_deleted(user_id, id, false).await
    }

    /// Soft-deleted entries, most recently deleted first.
    pub async fn list_trash(&self, user_id: Uuid) -> StorageResult<Vec<TimeEntry>> {
        let mut c = self.reader().await?;
        let mut args = SqliteArguments::default();
        push_arg(&mut args, user_id.to_string())?;
        let entries = query_entries(
            &mut c,
            "SELECT data FROM time_entries WHERE user_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 500",
            args,
        )
        .await?;
        populate(&mut c, user_id, entries).await
    }

    /// Distinct recent descriptions (case-insensitive) matching `q`, each with
    /// the project / task / tags of its latest use.
    pub async fn description_suggestions(
        &self,
        user_id: Uuid,
        q: Option<&str>,
        limit: u32,
    ) -> StorageResult<Vec<DescriptionSuggestion>> {
        let pattern = q.map(|s| s.trim()).filter(|s| !s.is_empty()).map(|s| {
            let escaped = s
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            format!("%{escaped}%")
        });
        let mut c = self.reader().await?;
        let rows = sqlx::query(
            "WITH ranked AS (
                SELECT data, start_time,
                       COUNT(*) OVER (PARTITION BY lower(description)) AS uses,
                       ROW_NUMBER() OVER (PARTITION BY lower(description) ORDER BY start_time DESC) AS rn
                FROM time_entries
                WHERE user_id = ? AND deleted_at IS NULL AND kind = 'logged' AND trim(description) != ''
                  AND (? IS NULL OR description LIKE ? ESCAPE '\\')
             )
             SELECT data, uses FROM ranked WHERE rn = 1 ORDER BY start_time DESC LIMIT ?",
        )
        .bind(user_id.to_string())
        .bind(&pattern)
        .bind(&pattern)
        .bind(i64::from(limit.clamp(1, 100)))
        .fetch_all(&mut *c)
        .await?;
        rows.iter()
            .map(|row| {
                let e: TimeEntry = serde_json::from_str(&row.try_get::<String, _>("data")?)?;
                Ok(DescriptionSuggestion {
                    description: e.description,
                    project_id: e.project_id,
                    task_id: e.task_id,
                    tag_ids: e.tag_ids,
                    count: row.try_get("uses")?,
                    last_used_at: e.start_time,
                })
            })
            .collect()
    }

    /// Chronological history of a project across all time: entries, notes and
    /// attachments grouped by local day.
    pub async fn get_project_journal(
        &self,
        user_id: Uuid,
        project_id: Uuid,
        q: JournalQuery,
    ) -> StorageResult<ProjectJournal> {
        let now = Utc::now();
        let mut c = self.reader().await?;
        let project: Project = fetch_required(&mut c, user_id, project_id).await?;
        let settings = load_settings(&mut c, user_id).await?.settings;
        let tz = settings.tz();
        let mut sql = String::from(
            "SELECT data FROM time_entries WHERE user_id = ? AND project_id = ? AND deleted_at IS NULL",
        );
        let mut args = SqliteArguments::default();
        push_arg(&mut args, user_id.to_string())?;
        push_arg(&mut args, project_id.to_string())?;
        if let Some(from) = q.from {
            sql.push_str(" AND (end_time IS NULL OR end_time > ?)");
            push_arg(&mut args, ms(local_midnight(from, tz)))?;
        }
        if let Some(to) = q.to {
            sql.push_str(" AND start_time < ?");
            let end = to.succ_opt().map_or(now, |d| local_midnight(d, tz));
            push_arg(&mut args, ms(end))?;
        }
        if !q.include_planned.unwrap_or(false) {
            sql.push_str(" AND kind = 'logged'");
        }
        sql.push_str(" ORDER BY start_time ASC");
        let entries = query_entries(&mut c, &sql, args).await?;
        let mut entries = populate(&mut c, user_id, entries).await?;
        let needle =
            q.q.as_deref()
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty());
        entries.retain(|e| {
            q.task_id.is_none_or(|t| e.task_id == Some(t))
                && q.tag_id.is_none_or(|t| e.tag_ids.contains(&t))
                && needle
                    .as_deref()
                    .is_none_or(|n| contains_ci(&e.description, n) || contains_ci(&e.notes, n))
                && (!q.only_annotated.unwrap_or(false)
                    || !e.notes.trim().is_empty()
                    || !e.attachments.is_empty())
        });

        // Planned blocks share the timeline but never count as done: logged and
        // planned time are summed separately, and the project-level counts and
        // bounds describe logged work only (unchanged for older clients).
        let mut days: Vec<JournalDay> = Vec::new();
        let (mut total_ms, mut planned_ms) = (0i64, 0i64);
        let (mut logged_count, mut planned_count) = (0u32, 0u32);
        let mut attachment_count = 0u32;
        let (mut first_entry_at, mut last_entry_at) = (None, None);
        for e in &entries {
            let ms = e.elapsed_ms(now);
            let planned = e.kind == EntryKind::Planned;
            if planned {
                planned_ms += ms;
                planned_count += 1;
            } else {
                total_ms += ms;
                logged_count += 1;
                first_entry_at.get_or_insert(e.effective_start());
                last_entry_at = Some(e.effective_end(now));
            }
            attachment_count += e.attachments.len() as u32;
            let date = local_date(e.effective_start(), tz);
            let (logged_s, planned_s) = if planned {
                (0, ms / 1000)
            } else {
                (ms / 1000, 0)
            };
            match days.last_mut() {
                Some(day) if day.date == date => {
                    day.total_seconds += logged_s;
                    day.planned_seconds += planned_s;
                    day.entries.push(e.clone());
                }
                _ => days.push(JournalDay {
                    date,
                    total_seconds: logged_s,
                    planned_seconds: planned_s,
                    entries: vec![e.clone()],
                }),
            }
        }
        Ok(ProjectJournal {
            project,
            timezone: tz.name().to_string(),
            total_seconds: total_ms / 1000,
            entry_count: logged_count,
            attachment_count,
            first_entry_at,
            last_entry_at,
            planned_seconds: planned_ms / 1000,
            planned_count,
            days,
        })
    }

    // --------------------------------------------------------- attachments

    /// Stores an attachment (content-addressed blob + metadata). The MIME type
    /// is sniffed from the bytes; the entry's revision is bumped.
    pub async fn add_attachment(
        &self,
        user_id: Uuid,
        entry_id: Uuid,
        filename: &str,
        data: Vec<u8>,
    ) -> StorageResult<AttachmentMeta> {
        let name = validate_filename(filename)?;
        validate_size(data.len())?;
        let sha256 = sha256_hex(&data);
        let mime = sniff_mime(&data, &name).to_string();
        let now = Utc::now();
        let mut tx = self.begin().await?;
        let mut entry = fetch_live_entry(tx.conn(), user_id, entry_id).await?;
        sqlx::query("INSERT INTO attachment_blobs (sha256, size, data) VALUES (?, ?, ?) ON CONFLICT(sha256) DO NOTHING")
            .bind(&sha256)
            .bind(data.len() as i64)
            .bind(&data)
            .execute(tx.conn())
            .await?;
        let meta = AttachmentMeta {
            id: Uuid::new_v4(),
            entry_id,
            name,
            mime_type: mime,
            size: data.len() as i64,
            sha256,
            created_at: now,
            deleted_at: None,
        };
        insert_attachment_meta(tx.conn(), user_id, &meta).await?;
        commit_entry(&mut tx, &mut entry, now, None).await?;
        tx.commit().await?;
        Ok(meta)
    }

    async fn attachment_meta(
        &self,
        conn: &mut SqliteConnection,
        user_id: Uuid,
        id: Uuid,
    ) -> StorageResult<AttachmentMeta> {
        let sql = format!("SELECT {ATTACHMENT_COLS} FROM attachments WHERE id = ? AND user_id = ?");
        let row = sqlx::query(&sql)
            .bind(id.to_string())
            .bind(user_id.to_string())
            .fetch_optional(conn)
            .await?
            .ok_or(StorageError::NotFound("attachment"))?;
        attachment_from_row(&row)
    }

    /// Metadata and bytes of a non-deleted attachment.
    pub async fn get_attachment_content(
        &self,
        user_id: Uuid,
        id: Uuid,
    ) -> StorageResult<(AttachmentMeta, Vec<u8>)> {
        let mut c = self.reader().await?;
        let meta = self.attachment_meta(&mut c, user_id, id).await?;
        if meta.deleted_at.is_some() {
            return Err(StorageError::NotFound("attachment"));
        }
        let data: Vec<u8> =
            sqlx::query_scalar("SELECT data FROM attachment_blobs WHERE sha256 = ?")
                .bind(&meta.sha256)
                .fetch_one(&mut *c)
                .await?;
        Ok((meta, data))
    }

    async fn set_attachment_deleted(
        &self,
        user_id: Uuid,
        id: Uuid,
        deleted: bool,
    ) -> StorageResult<AttachmentMeta> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        let mut meta = self.attachment_meta(tx.conn(), user_id, id).await?;
        if meta.deleted_at.is_some() == deleted {
            return Ok(meta);
        }
        meta.deleted_at = deleted.then_some(now);
        sqlx::query("UPDATE attachments SET deleted_at = ? WHERE id = ?")
            .bind(meta.deleted_at.map(ms))
            .bind(id.to_string())
            .execute(tx.conn())
            .await?;
        if let Some(mut entry) = fetch_entry(tx.conn(), user_id, meta.entry_id).await? {
            commit_entry(&mut tx, &mut entry, now, None).await?;
        }
        tx.commit().await?;
        Ok(meta)
    }

    pub async fn delete_attachment(
        &self,
        user_id: Uuid,
        id: Uuid,
    ) -> StorageResult<AttachmentMeta> {
        self.set_attachment_deleted(user_id, id, true).await
    }

    pub async fn restore_attachment(
        &self,
        user_id: Uuid,
        id: Uuid,
    ) -> StorageResult<AttachmentMeta> {
        self.set_attachment_deleted(user_id, id, false).await
    }
}

/// Tolerated client clock skew for "start now" edits of active timers.
const FUTURE_START_SKEW_SECS: i64 = 60;

pub(crate) type TimerOp = fn(&mut TimeEntry, DateTime<Utc>) -> tracker_core::error::CoreResult<()>;

/// Stops every active timer except `keep` at `at` (clamped per timer).
/// Side-effect changes are logged without a client id so every device,
/// including the one that caused them, pulls them.
pub(crate) async fn stop_other_timers(
    tx: &mut WriteTx,
    user_id: Uuid,
    keep: Option<Uuid>,
    at: DateTime<Utc>,
    now: DateTime<Utc>,
) -> StorageResult<Vec<TimeEntry>> {
    let mut stopped = Vec::new();
    for mut other in active_entries(tx.conn(), user_id).await? {
        if Some(other.id) == keep {
            continue;
        }
        let t = other.clamp_action_time(at, now);
        other.stop(t)?;
        commit_entry(tx, &mut other, now, None).await?;
        stopped.push(other);
    }
    Ok(stopped)
}

/// [`Store::start_timer`] inside an existing transaction.
pub(crate) async fn start_timer_in(
    tx: &mut WriteTx,
    user_id: Uuid,
    req: StartTimerRequest,
    now: DateTime<Utc>,
) -> StorageResult<StartTimerResponse> {
    let settings = load_settings(tx.conn(), user_id).await?.settings;
    let exclusive = req.exclusive.unwrap_or(false) || !settings.allow_multiple_timers;
    let mut fields = EntryFields::default();
    if let Some(qa_id) = req.quick_activity_id {
        let qa: QuickActivity = fetch_required(tx.conn(), user_id, qa_id).await?;
        if qa.deleted_at.is_some() {
            return Err(StorageError::NotFound("quick activity"));
        }
        fields = EntryFields {
            description: if qa.description.trim().is_empty() {
                qa.name.clone()
            } else {
                qa.description.clone()
            },
            notes: String::new(),
            project_id: qa.project_id,
            task_id: qa.task_id,
            tag_ids: qa.tag_ids.clone(),
            quick_activity_id: Some(qa.id),
        };
    }
    if let Some(v) = req.description {
        fields.description = v;
    }
    if let Some(v) = req.notes {
        fields.notes = v;
    }
    if req.project_id.is_some() {
        fields.project_id = req.project_id;
        fields.task_id = None;
    }
    if req.task_id.is_some() {
        fields.task_id = req.task_id;
    }
    if let Some(v) = req.tag_ids {
        fields.tag_ids = v;
    }
    let started_at = req.started_at.map_or(now, |t| t.min(now));
    let stopped = if exclusive {
        stop_other_timers(tx, user_id, None, started_at, now).await?
    } else {
        Vec::new()
    };
    let id = req.id.unwrap_or_else(Uuid::new_v4);
    if fetch::<TimeEntry>(tx.conn(), user_id, id).await?.is_some() {
        return Err(StorageError::conflict("time entry already exists"));
    }
    let mut entry = TimeEntry::start_running(id, user_id, fields, started_at, now);
    entry.revision = 0;
    commit_entry(tx, &mut entry, now, None).await?;
    Ok(StartTimerResponse {
        started: entry,
        stopped,
    })
}

/// Applies a timer transition inside an existing transaction. When
/// `stop_others` is set and the user disabled `allow_multiple_timers`, other
/// active timers are stopped at the transition time.
pub(crate) async fn timer_transition_in(
    tx: &mut WriteTx,
    user_id: Uuid,
    id: Uuid,
    at: Option<DateTime<Utc>>,
    op: TimerOp,
    stop_others: bool,
    now: DateTime<Utc>,
) -> StorageResult<TimeEntry> {
    // A Pomodoro focus block that is already due closes first, at its due
    // time; the late pause/stop then finds the entry completed and keeps it.
    if crate::pomodoro::resolve_due_for_entry(tx, user_id, id, now).await? {
        let done = fetch_live_entry(tx.conn(), user_id, id).await?;
        if !done.is_active() {
            return Ok(done);
        }
    }
    let mut entry = fetch_live_entry(tx.conn(), user_id, id).await?;
    let t = entry.clamp_action_time(at.unwrap_or(now), now);
    op(&mut entry, t)?;
    if stop_others
        && entry.is_active()
        && !load_settings(tx.conn(), user_id)
            .await?
            .settings
            .allow_multiple_timers
    {
        stop_other_timers(tx, user_id, Some(id), t, now).await?;
    }
    commit_entry(tx, &mut entry, now, None).await?;
    Ok(entry)
}

/// Stop inside an existing transaction: an explicit earlier stop of a
/// Pomodoro focus block wins over its due time (before or after the sweep);
/// everything else is a regular [`TimeEntry::stop`] transition.
pub(crate) async fn stop_timer_in(
    tx: &mut WriteTx,
    user_id: Uuid,
    id: Uuid,
    at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
) -> StorageResult<TimeEntry> {
    if let Some(at) = at
        && let Some(stopped) = crate::pomodoro::early_stop(tx, user_id, id, at, now).await?
    {
        return Ok(stopped);
    }
    timer_transition_in(tx, user_id, id, at, TimeEntry::stop, false, now).await
}

/// Loads a non-deleted entry (with attachments) inside a transaction.
pub(crate) async fn live_entry(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    id: Uuid,
) -> StorageResult<TimeEntry> {
    fetch_live_entry(conn, user_id, id).await
}

pub(crate) async fn insert_attachment_meta(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    meta: &AttachmentMeta,
) -> StorageResult<()> {
    sqlx::query(
        "INSERT INTO attachments (id, user_id, entry_id, name, mime_type, size, sha256, created_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(meta.id.to_string())
    .bind(user_id.to_string())
    .bind(meta.entry_id.to_string())
    .bind(&meta.name)
    .bind(&meta.mime_type)
    .bind(meta.size)
    .bind(&meta.sha256)
    .bind(ms(meta.created_at))
    .bind(meta.deleted_at.map(ms))
    .execute(conn)
    .await?;
    Ok(())
}

// ------------------------------------------- report evidence & entry split

impl Store {
    /// Page of «Evidencias / Multimedia»: attachments of the entries the
    /// filtered report shows, newest entry first (`start_time DESC, attachment
    /// id DESC`), scoped to the user, without deleted entries or files.
    pub async fn report_attachments(
        &self,
        user_id: Uuid,
        q: ReportAttachmentsQuery,
        now: DateTime<Utc>,
    ) -> StorageResult<ReportAttachmentsPage> {
        let filter = q.filter()?;
        let limit = q.page_size();
        let cursor = q
            .cursor
            .as_deref()
            .filter(|c| !c.trim().is_empty())
            .map(decode_attachment_cursor)
            .transpose()?;
        let mut c = self.reader().await?;
        let tz = load_settings(&mut c, user_id).await?.settings.tz();
        let today = local_date(now, tz);
        let to_date = q.to.unwrap_or(today);
        let from_date = q.from.unwrap_or_else(|| days_before(to_date, 6));
        if from_date > to_date {
            return Err(StorageError::invalid("from", "must not be after `to`"));
        }
        if (to_date - from_date).num_days() > 3 * 366 {
            return Err(StorageError::invalid("from", "range is limited to 3 years"));
        }
        let (from, to) = range_bounds(from_date, to_date, tz);

        // Same overlap rule as `entries_overlapping` / the web `entriesBetween`;
        // the inner join on blobs drops attachments whose content is missing.
        let mut sql = String::from(
            "SELECT a.id, a.entry_id, a.name, a.mime_type, a.size, a.created_at,
                    t.description, t.start_time, t.kind, t.project_id
             FROM attachments a
             JOIN time_entries t ON t.id = a.entry_id AND t.user_id = a.user_id
             JOIN attachment_blobs b ON b.sha256 = a.sha256
             WHERE a.user_id = ? AND a.deleted_at IS NULL AND t.deleted_at IS NULL
               AND t.start_time < ? AND (t.end_time IS NULL OR t.end_time > ?)",
        );
        let mut args = SqliteArguments::default();
        push_arg(&mut args, user_id.to_string())?;
        push_arg(&mut args, ms(to))?;
        push_arg(&mut args, ms(from))?;
        if filter.filters_projects() {
            let mut parts = Vec::new();
            if !filter.project_ids.is_empty() {
                parts.push(format!(
                    "t.project_id IN ({})",
                    vec!["?"; filter.project_ids.len()].join(", ")
                ));
                for p in &filter.project_ids {
                    push_arg(&mut args, p.to_string())?;
                }
            }
            if filter.include_unassigned {
                parts.push("t.project_id IS NULL".into());
            }
            sql.push_str(&format!(" AND ({})", parts.join(" OR ")));
        }
        if !filter.tag_ids.is_empty() {
            sql.push_str(&format!(
                " AND EXISTS (SELECT 1 FROM json_each(t.data, '$.tag_ids') j WHERE j.value IN ({}))",
                vec!["?"; filter.tag_ids.len()].join(", ")
            ));
            for t in &filter.tag_ids {
                push_arg(&mut args, t.to_string())?;
            }
        }
        if let Some((start_ms, att_id)) = cursor {
            sql.push_str(" AND (t.start_time < ? OR (t.start_time = ? AND a.id < ?))");
            push_arg(&mut args, start_ms)?;
            push_arg(&mut args, start_ms)?;
            push_arg(&mut args, att_id.to_string())?;
        }
        sql.push_str(&format!(
            " ORDER BY t.start_time DESC, a.id DESC LIMIT {}",
            limit + 1
        ));
        let rows = sqlx::query_with(&sql, args).fetch_all(&mut *c).await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in &rows {
            let kind: String = row.try_get("kind")?;
            let project: Option<String> = row.try_get("project_id")?;
            items.push(ReportAttachmentItem {
                id: uuid_of(row, "id")?,
                entry_id: uuid_of(row, "entry_id")?,
                entry_description: row.try_get("description")?,
                entry_start_at: from_ms(row.try_get("start_time")?),
                entry_type: if kind == "planned" {
                    EntryKind::Planned
                } else {
                    EntryKind::Logged
                },
                project_id: project.and_then(|p| Uuid::parse_str(&p).ok()),
                filename: row.try_get("name")?,
                mime_type: row.try_get("mime_type")?,
                size_bytes: row.try_get("size")?,
                created_at: from_ms(row.try_get("created_at")?),
            });
        }
        let next_cursor = if items.len() > limit as usize {
            items.truncate(limit as usize);
            items
                .last()
                .map(|i| encode_attachment_cursor(ms(i.entry_start_at), i.id))
        } else {
            None
        };
        Ok(ReportAttachmentsPage { items, next_cursor })
    }

    /// «Dividir aquí»: splits a completed entry at `split_at` in one
    /// `BEGIN IMMEDIATE` transaction. The original keeps its id, notes and
    /// attachments; the second entry gets the remaining segments (pauses
    /// preserved) and the same description, project, task, tags and kind.
    /// Both changes are logged for sync / SSE.
    pub async fn split_entry(
        &self,
        user_id: Uuid,
        id: Uuid,
        split_at: DateTime<Utc>,
    ) -> StorageResult<SplitEntryResponse> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        crate::pomodoro::resolve_due_for_entry(&mut tx, user_id, id, now).await?;
        let entry = fetch_live_entry(tx.conn(), user_id, id).await?;
        if entry.is_active() {
            return Err(StorageError::invalid(
                "state",
                "stop the timer before splitting it",
            ));
        }
        let (mut first, mut second) = entry.split_at(split_at, Uuid::new_v4(), now)?;
        second.revision = 0;
        commit_entry(&mut tx, &mut first, now, None).await?;
        commit_entry(&mut tx, &mut second, now, None).await?;
        tx.commit().await?;
        Ok(SplitEntryResponse { first, second })
    }
}
