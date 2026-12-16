//! Goals, analytics reports, CSV export and the Wear OS compact views.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use sqlx::sqlite::SqliteConnection;
use tracker_core::analytics::{
    AnalyticsOptions, AnalyticsReport, STREAK_HISTORY_DAYS, build_report, clipped_intervals,
    export_csv, goal_current_progress, goal_progress, period_window,
};
use tracker_core::api::{
    GoalInput, GoalPatch, ReportQuery, StartTimerRequest, WEAR_CAPS, WEAR_MAX_ACKED_IDS,
    WEAR_MAX_GOALS, WEAR_MAX_PROJECTS, WEAR_MAX_TAGS, WEAR_PROTOCOL_VERSION, WearAction,
    WearActionRequest, WearGoalSummary, WearHilo, WearPomodoro, WearProject, WearQuickActivity,
    WearSnapshot, WearTag, WearTimer,
};
use tracker_core::models::{
    DEFAULT_PROJECT_COLOR, EntryKind, Goal, GoalPeriod, GoalProgress, GoalScope, MAX_NOTES_LEN,
    Project, QuickActivity, Tag, Task, TimeEntry, TimerState,
};
use tracker_core::time::{day_bounds, days_after, days_before, local_date, range_bounds};
use tracker_core::wear::{HiloMark, HiloSpan, WEAR_HILO_BUDGET_BYTES, build_hilo};
use uuid::Uuid;

use crate::catalog::load_catalog;
use crate::entries::{
    TimerOp, active_entries, commit_entry, entries_overlapping, live_entry, start_timer_in,
    stop_timer_in, timer_transition_in,
};
use crate::record::{check_revision, fetch, fetch_all};
use crate::settings::load_settings;
use crate::{StorageError, StorageResult, Store};

impl Store {
    // --------------------------------------------------------------- goals

    pub async fn list_goals(&self, user_id: Uuid) -> StorageResult<Vec<Goal>> {
        self.list(user_id).await
    }

    pub async fn create_goal(&self, user_id: Uuid, input: GoalInput) -> StorageResult<Goal> {
        self.create_record(Goal {
            id: input.id.unwrap_or_else(Uuid::new_v4),
            user_id,
            name: input.name,
            target_seconds: input.target_seconds,
            period: input.period,
            scope: input.scope,
            filter: input.filter,
            start_date: input.start_date,
            end_date: input.end_date,
            archived: false,
            revision: 0,
            updated_at: Utc::now(),
            deleted_at: None,
        })
        .await
    }

    pub async fn update_goal(&self, user_id: Uuid, id: Uuid, p: GoalPatch) -> StorageResult<Goal> {
        self.update_record(user_id, id, p.expected_revision, |g: &mut Goal| {
            if let Some(v) = p.name {
                g.name = v;
            }
            if let Some(v) = p.target_seconds {
                g.target_seconds = v;
            }
            if let Some(v) = p.period {
                g.period = v;
            }
            apply_goal_scope_patch(g, p.scope, p.filter);
            if let Some(v) = p.start_date {
                g.start_date = v;
            }
            if let Some(v) = p.end_date {
                g.end_date = v;
            }
            if let Some(v) = p.archived {
                g.archived = v;
            }
            Ok(())
        })
        .await
    }

    pub async fn delete_goal(&self, user_id: Uuid, id: Uuid) -> StorageResult<Goal> {
        self.set_deleted(user_id, id, true).await
    }

    /// Progress of every active goal for the period containing `now`.
    pub async fn goals_progress(
        &self,
        user_id: Uuid,
        now: DateTime<Utc>,
    ) -> StorageResult<Vec<GoalProgress>> {
        let mut c = self.reader().await?;
        let settings = load_settings(&mut c, user_id).await?.settings;
        let tz = settings.tz();
        let goals: Vec<Goal> = fetch_all(&mut c, user_id, false).await?;
        let goals: Vec<Goal> = goals.into_iter().filter(|g| !g.archived).collect();
        if goals.is_empty() {
            return Ok(Vec::new());
        }
        let today = local_date(now, tz);
        let (from, _) = day_bounds(days_before(today, STREAK_HISTORY_DAYS), tz);
        let (_, to) = day_bounds(days_after(today, 31), tz);
        let entries = entries_overlapping(&mut c, user_id, from, to).await?;
        Ok(goals
            .iter()
            .map(|g| goal_progress(g, &entries, tz, settings.week_start, now))
            .collect())
    }

    // ------------------------------------------------------------ reports

    /// Analytics for a local-date range (default: the last 7 days).
    pub async fn analytics(
        &self,
        user_id: Uuid,
        q: ReportQuery,
        now: DateTime<Utc>,
    ) -> StorageResult<AnalyticsReport> {
        let mut c = self.reader().await?;
        let settings = load_settings(&mut c, user_id).await?.settings;
        let tz = settings.tz();
        let today = local_date(now, tz);
        let to_date = q.to.unwrap_or(today);
        let from_date = q.from.unwrap_or_else(|| days_before(to_date, 6));
        if from_date > to_date {
            return Err(StorageError::invalid("from", "must not be after `to`"));
        }
        if (to_date - from_date).num_days() > 3 * 366 {
            return Err(StorageError::invalid("from", "range is limited to 3 years"));
        }
        let mut opts = AnalyticsOptions::new(from_date, to_date, tz, now);
        if let Some(v) = q.min_productive_seconds {
            opts.min_productive_seconds = v.max(1);
        }
        if let Some(v) = q.deep_work_threshold_seconds {
            opts.deep_work_threshold_seconds = v.max(60);
        }
        // Load the report window plus history for streaks and goals.
        let history_start = days_before(from_date.min(today), STREAK_HISTORY_DAYS);
        let (from, _) = range_bounds(history_start, to_date, tz);
        let (_, to) = range_bounds(from_date, to_date.max(today), tz);
        let entries = entries_overlapping(&mut c, user_id, from, to).await?;
        let catalog = load_catalog(&mut c, user_id).await?;
        let goals: Vec<Goal> = fetch_all(&mut c, user_id, false).await?;
        Ok(build_report(
            &entries,
            &catalog,
            &goals,
            settings.week_start,
            &opts,
        ))
    }

    /// CSV of the entries overlapping the local-date range.
    pub async fn export_csv(
        &self,
        user_id: Uuid,
        q: ReportQuery,
        now: DateTime<Utc>,
    ) -> StorageResult<String> {
        let mut c = self.reader().await?;
        let tz = load_settings(&mut c, user_id).await?.settings.tz();
        let today = local_date(now, tz);
        let to_date = q.to.unwrap_or(today);
        let from_date = q.from.unwrap_or_else(|| days_before(to_date, 30));
        if from_date > to_date {
            return Err(StorageError::invalid("from", "must not be after `to`"));
        }
        let (from, to) = range_bounds(from_date, to_date, tz);
        let entries = entries_overlapping(&mut c, user_id, from, to).await?;
        let catalog = load_catalog(&mut c, user_id).await?;
        Ok(export_csv(&entries, &catalog, tz, now))
    }

    // --------------------------------------------------------------- wear

    /// Battery-friendly snapshot for watches (see [`WearSnapshot`]). Elapsed
    /// time of each timer is `accumulated_ms + (server_time_ms -
    /// running_since_ms)` (when running); watches tick locally from that
    /// base, so there is no drift.
    pub async fn wear_snapshot(
        &self,
        user_id: Uuid,
        now: DateTime<Utc>,
    ) -> StorageResult<WearSnapshot> {
        let mut c = self.reader().await?;
        wear_snapshot_in(&mut c, user_id, now).await
    }

    /// Applies one watch action and returns the fresh snapshot (single round
    /// trip). With a `client_action_id` the action is idempotent: its receipt
    /// is written in the same transaction as the timer change, and a replay
    /// returns the current snapshot without applying anything. Actions that
    /// would not change anything (pausing a paused timer, stopping a stopped
    /// one) succeed as no-ops so queued offline taps never fail.
    pub async fn wear_action(
        &self,
        user_id: Uuid,
        req: WearActionRequest,
    ) -> StorageResult<WearSnapshot> {
        req.validate()?;
        let now = Utc::now();
        let action_id = req.client_action_id.as_deref().map(str::trim);
        let offline = req.offline == Some(true);
        let mut tx = self.begin().await?;
        if let Some(aid) = action_id {
            let seen: Option<i64> = sqlx::query_scalar(
                "SELECT 1 FROM wear_action_receipts WHERE user_id = ? AND client_action_id = ?",
            )
            .bind(user_id.to_string())
            .bind(aid)
            .fetch_optional(tx.conn())
            .await?;
            if seen.is_some() {
                drop(tx);
                return self.wear_snapshot(user_id, Utc::now()).await;
            }
        }
        // After the replay check: an accepted gesture replays even once its
        // original time has aged out of the offline window.
        let at = req.action_time(now)?;
        // Set by `bookmark`: the validated instant, kept on the receipt.
        let mut marked_at: Option<DateTime<Utc>> = None;
        let target = match (req.entry_id, req.entry_client_ref.as_deref().map(str::trim)) {
            (Some(id), _) => Some(id),
            (None, Some(r)) => {
                let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
                    "SELECT created_entry_id, entry_id FROM wear_action_receipts WHERE user_id = ? AND client_action_id = ?",
                )
                .bind(user_id.to_string())
                .bind(r)
                .fetch_optional(tx.conn())
                .await?;
                let id = row
                    .and_then(|(created, touched)| created.or(touched))
                    .and_then(|id| Uuid::parse_str(&id).ok())
                    .ok_or(StorageError::NotFound("time entry"))?;
                Some(id)
            }
            (None, None) => None,
        };
        let required =
            || target.ok_or_else(|| StorageError::invalid("entry_id", "required for this action"));
        let (touched, created) = match req.action {
            WearAction::Start => {
                if let Some(qa) = req.quick_activity_id {
                    let r = start_timer_in(
                        &mut tx,
                        user_id,
                        StartTimerRequest {
                            quick_activity_id: Some(qa),
                            started_at: Some(at),
                            ..Default::default()
                        },
                        now,
                    )
                    .await?;
                    (Some(r.started.id), Some(r.started.id))
                } else if req.project_id.is_some()
                    || req.task_id.is_some()
                    || req.tag_id.is_some()
                    || req.tag_ids.is_some()
                {
                    // Quick Start on a project / task and/or tags (also a
                    // goal's combined scope).
                    let project_id = match (req.project_id, req.task_id) {
                        (Some(p), _) => Some(p),
                        (None, Some(t)) => Some(
                            fetch::<Task>(tx.conn(), user_id, t)
                                .await?
                                .filter(|t| t.deleted_at.is_none())
                                .ok_or_else(|| {
                                    StorageError::invalid("task_id", format!("unknown task_id {t}"))
                                })?
                                .project_id,
                        ),
                        (None, None) => None,
                    };
                    let r = start_timer_in(
                        &mut tx,
                        user_id,
                        StartTimerRequest {
                            project_id,
                            task_id: req.task_id,
                            tag_ids: req.start_tag_ids(),
                            started_at: Some(at),
                            ..Default::default()
                        },
                        now,
                    )
                    .await?;
                    (Some(r.started.id), Some(r.started.id))
                } else if let Some(id) = target {
                    let e = live_entry(tx.conn(), user_id, id).await?;
                    match e.state {
                        TimerState::Running => (Some(id), None),
                        TimerState::Paused => {
                            timer_transition_in(
                                &mut tx,
                                user_id,
                                id,
                                Some(at),
                                TimeEntry::resume,
                                true,
                                now,
                            )
                            .await?;
                            (Some(id), None)
                        }
                        // "Start again": a new timer with the same details.
                        TimerState::Completed => {
                            let qa_alive = match e.quick_activity_id {
                                Some(q) => fetch::<QuickActivity>(tx.conn(), user_id, q)
                                    .await?
                                    .is_some_and(|q| q.deleted_at.is_none()),
                                None => false,
                            };
                            let r = start_timer_in(
                                &mut tx,
                                user_id,
                                StartTimerRequest {
                                    description: Some(e.description.clone()),
                                    project_id: e.project_id,
                                    task_id: e.task_id,
                                    tag_ids: Some(e.tag_ids.clone()),
                                    quick_activity_id: e.quick_activity_id.filter(|_| qa_alive),
                                    started_at: Some(at),
                                    ..Default::default()
                                },
                                now,
                            )
                            .await?;
                            (Some(r.started.id), Some(r.started.id))
                        }
                    }
                } else {
                    // Free Quick Start: an untagged timer without project.
                    let r = start_timer_in(
                        &mut tx,
                        user_id,
                        StartTimerRequest {
                            started_at: Some(at),
                            ..Default::default()
                        },
                        now,
                    )
                    .await?;
                    (Some(r.started.id), Some(r.started.id))
                }
            }
            WearAction::Stop => {
                let id = required()?;
                // An offline stop (`client_ts_ms`) before a Pomodoro block's
                // due time wins, even after the sweep closed it at `due_at`.
                let e = live_entry(tx.conn(), user_id, id).await?;
                if e.is_active() {
                    if offline {
                        check_offline_order(&e, at)?;
                    }
                    stop_timer_in(&mut tx, user_id, id, Some(at), now).await?;
                } else {
                    crate::pomodoro::early_stop(&mut tx, user_id, id, at, now).await?;
                }
                (Some(id), None)
            }
            WearAction::Pause | WearAction::Resume => {
                let id = required()?;
                let e = live_entry(tx.conn(), user_id, id).await?;
                let op: Option<(TimerOp, bool)> = match (req.action, e.state) {
                    (WearAction::Pause, TimerState::Running) => Some((TimeEntry::pause, false)),
                    (WearAction::Resume, TimerState::Paused | TimerState::Completed) => {
                        Some((TimeEntry::resume_or_reopen, true))
                    }
                    _ => None,
                };
                if op.is_some() && offline {
                    check_offline_order(&e, at)?;
                }
                if let Some((op, stop_others)) = op {
                    timer_transition_in(&mut tx, user_id, id, Some(at), op, stop_others, now)
                        .await?;
                }
                (Some(id), None)
            }
            WearAction::Adjust => {
                let id = required()?;
                let delta = req.adjust_delta_secs.unwrap_or_default();
                let mut e = live_entry(tx.conn(), user_id, id).await?;
                e.adjust_elapsed(delta.saturating_mul(1000), now)?;
                commit_entry(&mut tx, &mut e, now, None).await?;
                (Some(id), None)
            }
            WearAction::Bookmark => {
                let id = required()?;
                let mut e = live_entry(tx.conn(), user_id, id).await?;
                let tz = load_settings(tx.conn(), user_id).await?.settings.tz();
                append_bookmark(&mut e, at, now, tz)?;
                commit_entry(&mut tx, &mut e, now, None).await?;
                marked_at = Some(at);
                (Some(id), None)
            }
            WearAction::Assign | WearAction::Title | WearAction::Note => {
                let id = required()?;
                // The revision the watch saw is checked before a due
                // Pomodoro block closes (that internal bump is not a
                // conflicting edit).
                check_revision(&live_entry(tx.conn(), user_id, id).await?, req.if_revision)?;
                crate::pomodoro::resolve_due_for_entry(&mut tx, user_id, id, now).await?;
                let mut e = live_entry(tx.conn(), user_id, id).await?;
                if apply_wear_edit(&mut e, &req)? {
                    commit_entry(&mut tx, &mut e, now, None).await?;
                }
                (Some(id), None)
            }
        };
        if let Some(aid) = action_id {
            sqlx::query(
                "INSERT INTO wear_action_receipts (user_id, client_action_id, action, entry_id, created_entry_id, created_at, marked_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(user_id.to_string())
            .bind(aid)
            .bind(req.action.as_str())
            .bind(touched.map(|u| u.to_string()))
            .bind(created.map(|u| u.to_string()))
            .bind(now.timestamp_millis())
            .bind(marked_at.map(|t| t.timestamp_millis()))
            .execute(tx.conn())
            .await?;
            // Receipts only need to outlive a watch's offline queue.
            sqlx::query("DELETE FROM wear_action_receipts WHERE user_id = ? AND created_at < ?")
                .bind(user_id.to_string())
                .bind(now.timestamp_millis() - WEAR_RECEIPT_TTL_MS)
                .execute(tx.conn())
                .await?;
        }
        tx.commit().await?;
        self.wear_snapshot(user_id, Utc::now()).await
    }
}

/// Wear receipts are kept for 30 days.
const WEAR_RECEIPT_TTL_MS: i64 = 30 * 86_400_000;

/// An offline replay must not rewrite history before the entry's latest
/// boundary (another device changed it meanwhile): a conflict, never a
/// silent clamp that would turn hours of work into minutes.
fn check_offline_order(e: &TimeEntry, at: DateTime<Utc>) -> StorageResult<()> {
    let floor = e
        .segments
        .last()
        .map(|s| s.ended_at.unwrap_or(s.started_at))
        .unwrap_or(e.start_time);
    if at < floor {
        return Err(StorageError::conflict(
            "offline gesture predates the timer's latest change",
        ));
    }
    Ok(())
}

/// Applies `assign` / `title` / `note` to `e`. Segments, state, favorite,
/// remaining tags and the Pomodoro link are untouched. Returns `false` when
/// nothing changes (adding a present tag, the same project…), so the entry
/// is not rewritten.
fn apply_wear_edit(e: &mut TimeEntry, req: &WearActionRequest) -> StorageResult<bool> {
    let text = req.clean_text().unwrap_or_default();
    match req.action {
        WearAction::Title => {
            if e.description == text {
                return Ok(false);
            }
            e.description = text.to_string();
        }
        WearAction::Note => {
            let mut notes = e.notes.clone();
            if !notes.is_empty() && !notes.ends_with('\n') {
                notes.push('\n');
            }
            notes.push_str("- ");
            notes.push_str(text);
            if notes.chars().count() > MAX_NOTES_LEN {
                return Err(StorageError::invalid(
                    "text",
                    format!("the note would exceed {MAX_NOTES_LEN} characters"),
                ));
            }
            e.notes = notes;
        }
        WearAction::Assign => {
            if let Some(p) = req.project_id {
                if e.project_id == Some(p) {
                    return Ok(false);
                }
                if e.task_id.is_some() {
                    return Err(StorageError::invalid(
                        "project_id",
                        "the entry's task belongs to another project; clear the task before moving it",
                    ));
                }
                e.project_id = Some(p);
            } else if req.clear_project == Some(true) {
                if e.project_id.is_none() {
                    return Ok(false);
                }
                if e.task_id.is_some() {
                    return Err(StorageError::invalid(
                        "project_id",
                        "the entry's task needs its project; clear the task before removing it",
                    ));
                }
                e.project_id = None;
            } else if let Some(t) = req.add_tag_id {
                if e.tag_ids.contains(&t) {
                    return Ok(false);
                }
                e.tag_ids.push(t);
            } else if let Some(t) = req.remove_tag_id {
                let before = e.tag_ids.len();
                e.tag_ids.retain(|x| *x != t);
                if e.tag_ids.len() == before {
                    return Ok(false);
                }
            }
        }
        _ => return Ok(false),
    }
    Ok(true)
}

/// Appends `- 🔖 Marca a las HH:MM (+Xm)` to a running entry's notes: `HH:MM`
/// is `at` in the account's timezone and `X` the whole minutes worked up to
/// `at` (pauses excluded). The timer must be running and `at` must fall
/// inside one of its worked segments; notes over the limit are rejected,
/// never truncated. Segments and state are left untouched.
fn append_bookmark(
    e: &mut TimeEntry,
    at: DateTime<Utc>,
    now: DateTime<Utc>,
    tz: chrono_tz::Tz,
) -> StorageResult<()> {
    use chrono::Timelike;
    if e.state != TimerState::Running {
        return Err(StorageError::invalid(
            "entry_id",
            "bookmarks need a running timer",
        ));
    }
    let inside = e
        .segments
        .iter()
        .any(|s| s.started_at <= at && at <= s.ended_at.unwrap_or(now));
    if !inside {
        return Err(StorageError::invalid(
            "client_ts_ms",
            "the timer was not running at the bookmark time",
        ));
    }
    let worked_ms: i64 = e
        .segments
        .iter()
        .map(|s| {
            let end = s.ended_at.unwrap_or(now).min(at);
            (end - s.started_at).num_milliseconds().max(0)
        })
        .sum();
    let local = at.with_timezone(&tz);
    let line = format!(
        "- 🔖 Marca a las {:02}:{:02} (+{}m)",
        local.hour(),
        local.minute(),
        worked_ms / 60_000
    );
    let mut notes = e.notes.clone();
    if !notes.is_empty() && !notes.ends_with('\n') {
        notes.push('\n');
    }
    notes.push_str(&line);
    if notes.chars().count() > MAX_NOTES_LEN {
        return Err(StorageError::invalid(
            "notes",
            format!("bookmark would exceed {MAX_NOTES_LEN} characters"),
        ));
    }
    e.notes = notes;
    Ok(())
}

/// Scope part of a goal PATCH. An explicit `filter` wins (`scope` is then
/// derived by `Goal::normalize_scope`). A `scope` alone that differs from
/// the stored one replaces the whole scope (filter dropped); the same scope
/// without `filter` (older clients echoing it) keeps the combined filter.
pub(crate) fn apply_goal_scope_patch(
    g: &mut Goal,
    scope: Option<GoalScope>,
    filter: Option<tracker_core::models::GoalFilter>,
) {
    match (scope, filter) {
        (_, Some(f)) => g.filter = Some(f),
        (Some(s), None) if s != g.scope => {
            g.scope = s;
            g.filter = None;
        }
        _ => {}
    }
}

/// Byte budget of a serialized watch snapshot (one Data Layer item).
pub const WEAR_SNAPSHOT_BUDGET_BYTES: usize = 4095;

/// Sheds the optional combined-scope fields of goal summaries (newest
/// first) until the snapshot fits [`WEAR_SNAPSHOT_BUDGET_BYTES`]: `scope`
/// alone still describes every goal for older watches.
fn fit_wear_budget(snap: &mut WearSnapshot) {
    let len = |s: &WearSnapshot| serde_json::to_string(s).map_or(0, |j| j.len());
    let mut i = snap.goals_summary.len();
    while len(snap) >= WEAR_SNAPSHOT_BUDGET_BYTES && i > 0 {
        i -= 1;
        snap.goals_summary[i].strip_filter();
    }
}

fn period_rank(p: GoalPeriod) -> u8 {
    match p {
        GoalPeriod::Daily => 0,
        GoalPeriod::Weekly => 1,
        GoalPeriod::Monthly => 2,
        GoalPeriod::Custom => 3,
    }
}

async fn wear_snapshot_in(
    c: &mut SqliteConnection,
    user_id: Uuid,
    now: DateTime<Utc>,
) -> StorageResult<WearSnapshot> {
    let settings = load_settings(&mut *c, user_id).await?.settings;
    let tz = settings.tz();
    let active = active_entries(&mut *c, user_id).await?;
    let projects: HashMap<Uuid, Project> = fetch_all::<Project>(&mut *c, user_id, true)
        .await?
        .into_iter()
        .map(|p| (p.id, p))
        .collect();
    let tags: HashMap<Uuid, Tag> = fetch_all::<Tag>(&mut *c, user_id, true)
        .await?
        .into_iter()
        .map(|t| (t.id, t))
        .collect();
    let quick: Vec<QuickActivity> = fetch_all(&mut *c, user_id, false).await?;
    let quick_by_id: HashMap<Uuid, &QuickActivity> = quick.iter().map(|q| (q.id, q)).collect();

    // Watch-side references of timers the watch itself started.
    let mut client_refs: HashMap<Uuid, String> = HashMap::new();
    if !active.is_empty() {
        let placeholders = vec!["?"; active.len()].join(", ");
        let sql = format!(
            "SELECT created_entry_id, client_action_id FROM wear_action_receipts
             WHERE user_id = ? AND created_entry_id IN ({placeholders})"
        );
        let mut q = sqlx::query_as::<_, (String, String)>(&sql).bind(user_id.to_string());
        for e in &active {
            q = q.bind(e.id.to_string());
        }
        for (entry, aid) in q.fetch_all(&mut *c).await? {
            if let Ok(id) = Uuid::parse_str(&entry) {
                client_refs.insert(id, aid);
            }
        }
    }

    let active_timers = active
        .iter()
        .map(|e| {
            let project = e.project_id.and_then(|id| projects.get(&id));
            let qa = e.quick_activity_id.and_then(|id| quick_by_id.get(&id));
            // A tag-only Quick Start timer is shown by its first tag.
            let tag = e.tag_ids.first().and_then(|id| tags.get(id));
            let name = if !e.description.trim().is_empty() {
                e.description.clone()
            } else if let Some(p) = project {
                p.name.clone()
            } else if let Some(q) = qa {
                q.name.clone()
            } else if let Some(t) = tag {
                format!("#{}", t.name)
            } else {
                // A free (unfiltered) timer: the watch shows its own label.
                String::new()
            };
            let tag_color = tag
                .and_then(|t| t.color.clone())
                .filter(|c| !c.trim().is_empty());
            let color = project
                .map(|p| p.color.clone())
                .or_else(|| qa.map(|q| q.color.clone()))
                .or(tag_color)
                .unwrap_or_else(|| DEFAULT_PROJECT_COLOR.into());
            // Badge: the quick activity's first, then the project's, then
            // the first tag's.
            let icon = qa
                .and_then(|q| q.icon.clone())
                .or_else(|| project.and_then(|p| p.icon.clone()))
                .or_else(|| tag.and_then(|t| t.icon.clone()));
            WearTimer {
                entry_id: e.id,
                id: e.id,
                title: name.clone(),
                name,
                color,
                state: e.state,
                elapsed_ms: e.elapsed_ms(now),
                accumulated_ms: e.accumulated_ms(),
                running_since_ms: e.running_since().map(|t| t.timestamp_millis()),
                quick_activity_id: e.quick_activity_id,
                client_ref: client_refs.get(&e.id).cloned(),
                icon,
                project_id: e.project_id,
                tag_ids: Some(e.tag_ids.clone()),
                revision: Some(e.revision),
            }
        })
        .collect();

    let today_date = local_date(now, tz);
    let (day_start, day_end) = day_bounds(today_date, tz);
    let today: Vec<TimeEntry> = entries_overlapping(&mut *c, user_id, day_start, day_end).await?;
    let today_total_ms = today
        .iter()
        .filter(|e| e.kind == EntryKind::Logged)
        .map(|e| {
            clipped_intervals(e, day_start, day_end, now)
                .iter()
                .map(|(s, t)| (*t - *s).num_milliseconds())
                .sum::<i64>()
        })
        .sum();
    // The day thread is projected before `today` is reused for goals.
    let hilo = wear_hilo(
        &mut *c,
        user_id,
        &today,
        HiloCatalog {
            projects: &projects,
            tags: &tags,
            quick: &quick_by_id,
        },
        tz,
        (day_start, day_end),
        now,
    )
    .await?;

    // Goals: current-period progress only (no streak history).
    let mut goals: Vec<Goal> = fetch_all::<Goal>(&mut *c, user_id, false)
        .await?
        .into_iter()
        .filter(|g| !g.archived)
        .collect();
    goals.sort_by(|a, b| {
        period_rank(a.period)
            .cmp(&period_rank(b.period))
            .then_with(|| (a.scope != GoalScope::All).cmp(&(b.scope != GoalScope::All)))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    // Only an all-time daily goal describes «today's total»: a daily
    // project or tag goal measures something else.
    let daily_goal_target_ms = goals
        .iter()
        .find(|g| g.period == GoalPeriod::Daily && g.scope == GoalScope::All && g.filter.is_none())
        .map(|g| g.target_seconds.saturating_mul(1000));
    // Quick Start offers what the goals measure first.
    let mut priority_projects: Vec<Uuid> = Vec::new();
    let mut priority_tags: Vec<Uuid> = Vec::new();
    for g in &goals {
        let f = g.effective_filter();
        let project = match (f.project_id, f.task_id) {
            (Some(p), _) => Some(p),
            (None, Some(t)) => fetch::<Task>(&mut *c, user_id, t)
                .await?
                .map(|t| t.project_id),
            (None, None) => None,
        };
        if let Some(p) = project
            && !priority_projects.contains(&p)
        {
            priority_projects.push(p);
        }
        for t in f.tag_ids {
            if !priority_tags.contains(&t) {
                priority_tags.push(t);
            }
        }
    }
    goals.truncate(WEAR_MAX_GOALS);
    let goals_summary = if goals.is_empty() {
        Vec::new()
    } else {
        let windows: Vec<_> = goals
            .iter()
            .map(|g| period_window(g, today_date, settings.week_start))
            .collect();
        let from = windows.iter().map(|w| w.0).min().unwrap_or(today_date);
        let to = windows.iter().map(|w| w.1).max().unwrap_or(today_date);
        let (from, to) = range_bounds(from, to, tz);
        let entries = if from >= day_start && to <= day_end {
            today
        } else {
            entries_overlapping(&mut *c, user_id, from, to).await?
        };
        goals
            .iter()
            .map(|g| {
                let p = goal_current_progress(g, &entries, tz, settings.week_start, now);
                WearGoalSummary {
                    id: g.id,
                    name: g.name.clone(),
                    actual_ms: p.actual_seconds.saturating_mul(1000),
                    target_ms: p.target_seconds.saturating_mul(1000),
                    pacing: p.pacing_status,
                    period: match g.period {
                        GoalPeriod::Daily => Some("day".into()),
                        GoalPeriod::Weekly => Some("week".into()),
                        GoalPeriod::Monthly => Some("month".into()),
                        GoalPeriod::Custom => Some("custom".into()),
                    },
                    scope: Some(g.scope),
                    until_ms: Some(day_bounds(p.period_end, tz).1.timestamp_millis()),
                    project_id: None,
                    task_id: None,
                    tag_ids: None,
                    tag_match: None,
                }
                .with_filter(g.filter.as_ref())
            })
            .collect()
    };

    let acked_action_ids: Vec<String> = sqlx::query_scalar(
        "SELECT client_action_id FROM wear_action_receipts WHERE user_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(user_id.to_string())
    .bind(WEAR_MAX_ACKED_IDS as i64)
    .fetch_all(&mut *c)
    .await?;

    let mut snap = WearSnapshot {
        v: WEAR_PROTOCOL_VERSION,
        server_time_ms: now.timestamp_millis(),
        today_total_ms,
        daily_goal_target_ms,
        active_timers,
        quick_activities: quick
            .iter()
            .filter(|q| q.pinned_to_wear && !q.archived)
            .map(|q| WearQuickActivity {
                id: q.id,
                name: q.name.clone(),
                color: q.color.clone(),
                icon: q.icon.clone(),
            })
            .collect(),
        goals_summary,
        acked_action_ids,
        projects: wear_projects(projects.into_values(), &priority_projects),
        tags: wear_tags(tags.into_values(), &priority_tags),
        accent_dark_hex: Some(settings.wear_accent_dark_hex()),
        pomodoro: crate::pomodoro::latest_session(&mut *c, user_id)
            .await?
            .map(|s| WearPomodoro::from_session(&s, now)),
        wear_caps: WEAR_CAPS,
        hilo: Some(hilo),
    };
    fit_wear_budget(&mut snap);
    Ok(snap)
}

/// Catalog lookups for the day thread's dictionary.
struct HiloCatalog<'a> {
    projects: &'a HashMap<Uuid, Project>,
    tags: &'a HashMap<Uuid, Tag>,
    quick: &'a HashMap<Uuid, &'a QuickActivity>,
}

/// «El hilo del día» (see [`tracker_core::wear`]): worked `Logged` segments
/// of the local day up to `now`, labelled by project, else favorite, else
/// first tag, else description; plus bookmarks whose receipt kept an exact
/// instant. Never carries notes.
async fn wear_hilo(
    c: &mut SqliteConnection,
    user_id: Uuid,
    today: &[TimeEntry],
    cat: HiloCatalog<'_>,
    tz: chrono_tz::Tz,
    (day_start, day_end): (DateTime<Utc>, DateTime<Utc>),
    now: DateTime<Utc>,
) -> StorageResult<WearHilo> {
    let mut spans = Vec::new();
    for e in today.iter().filter(|e| e.kind == EntryKind::Logged) {
        let project = e.project_id.and_then(|id| cat.projects.get(&id));
        let qa = e.quick_activity_id.and_then(|id| cat.quick.get(&id));
        let tag = e.tag_ids.first().and_then(|id| cat.tags.get(id));
        let (key, color, name) = if let Some(p) = project {
            (format!("p:{}", p.id), p.color.clone(), p.name.clone())
        } else if let Some(q) = qa {
            (format!("q:{}", q.id), q.color.clone(), q.name.clone())
        } else if let Some(t) = tag {
            (
                format!("t:{}", t.id),
                t.color
                    .clone()
                    .unwrap_or_else(|| DEFAULT_PROJECT_COLOR.into()),
                format!("#{}", t.name),
            )
        } else {
            let d = e.description.trim();
            (
                format!("f:{d}"),
                DEFAULT_PROJECT_COLOR.into(),
                d.to_string(),
            )
        };
        for (s, t) in clipped_intervals(e, day_start, day_end.min(now), now) {
            spans.push(HiloSpan {
                entry_id: e.id,
                key: key.clone(),
                color: color.clone(),
                name: name.clone(),
                start: s,
                end: t,
            });
        }
    }
    let rows: Vec<(Option<String>, i64)> = sqlx::query_as(
        "SELECT entry_id, marked_at_ms FROM wear_action_receipts
         WHERE user_id = ? AND marked_at_ms IS NOT NULL AND marked_at_ms >= ? AND marked_at_ms < ?
         ORDER BY marked_at_ms, rowid",
    )
    .bind(user_id.to_string())
    .bind(day_start.timestamp_millis())
    .bind(day_end.timestamp_millis())
    .fetch_all(&mut *c)
    .await?;
    let marks: Vec<HiloMark> = rows
        .into_iter()
        .filter_map(|(entry, at)| {
            Some(HiloMark {
                entry_id: Uuid::parse_str(&entry?).ok()?,
                at: DateTime::from_timestamp_millis(at)?,
            })
        })
        .collect();
    Ok(build_hilo(
        tz.name(),
        day_start,
        day_end,
        now,
        &spans,
        &marks,
        WEAR_HILO_BUDGET_BYTES,
    ))
}

/// Quick Start projects: live and non-archived, by name, capped.
fn wear_projects(all: impl Iterator<Item = Project>, priority: &[Uuid]) -> Vec<WearProject> {
    let mut v: Vec<Project> = all
        .filter(|p| p.deleted_at.is_none() && !p.archived)
        .collect();
    // Goal-referenced projects claim the capped slots first; the list
    // itself stays alphabetical.
    v.sort_by_cached_key(|p| (!priority.contains(&p.id), p.name.to_lowercase(), p.id));
    v.truncate(WEAR_MAX_PROJECTS);
    v.sort_by_cached_key(|p| (p.name.to_lowercase(), p.id));
    v.into_iter()
        .map(|p| WearProject {
            id: p.id,
            name: p.name,
            color: p.color,
            icon: p.icon,
        })
        .collect()
}

/// Quick Start tags: live and non-archived, by name, capped. Tags without a
/// color get the default project color.
fn wear_tags(all: impl Iterator<Item = Tag>, priority: &[Uuid]) -> Vec<WearTag> {
    let mut v: Vec<Tag> = all
        .filter(|t| t.deleted_at.is_none() && !t.archived)
        .collect();
    v.sort_by_cached_key(|t| (!priority.contains(&t.id), t.name.to_lowercase(), t.id));
    v.truncate(WEAR_MAX_TAGS);
    v.sort_by_cached_key(|t| (t.name.to_lowercase(), t.id));
    v.into_iter()
        .map(|t| WearTag {
            id: t.id,
            name: t.name,
            color: t
                .color
                .filter(|c| !c.trim().is_empty())
                .unwrap_or_else(|| DEFAULT_PROJECT_COLOR.into()),
            icon: t.icon,
        })
        .collect()
}
