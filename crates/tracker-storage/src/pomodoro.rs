//! Guided Pomodoro sessions (schema v5).
//!
//! One row per focus block; the user's most recently updated row is the
//! current session (see [`PomodoroSession`] for the state model). The focus
//! block is a normal [`TimeEntry`] created in the same transaction; breaks
//! never create entries.
//!
//! Consistency rules:
//! * every committed entry change runs [`on_entry_committed`], so pausing,
//!   resuming, correcting, stopping or deleting the linked entry — from REST,
//!   Wear OS, exclusive starts or sync pushes — keeps `due_at` exact or
//!   cancels the block (no cycle counted);
//! * due sessions are resolved by [`Store::resolve_due_pomodoros`] (startup +
//!   every second on the server) and lazily before any Pomodoro read or
//!   action and before late timer actions on the linked entry. Each
//!   resolution re-reads the row inside `BEGIN IMMEDIATE`, stops **that same
//!   entry** at `due_at` and advances the cycle once;
//! * a stop with an explicit time earlier than `due_at` (offline stop synced
//!   late) is honoured by [`early_stop`]: before the sweep the block is
//!   cancelled (no cycle); after the sweep the swept entry's end is moved
//!   back to the real stop and the cycle increment is rolled back;
//! * every write captures `now` after `BEGIN IMMEDIATE`, and the current
//!   session prefers a timed (focus / break) block over idle rows, so a
//!   concurrent writer can never make a stale session win;
//! * transitions are published as live-only [`ChangeNotice`]s with
//!   `entity_type = pomodoro_session` (never written to the sync log).

use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use sqlx::Row;
use sqlx::sqlite::{SqliteConnection, SqliteRow};
use tracker_core::api::{StartPomodoroRequest, StartPomodoroResponse};
use tracker_core::models::{
    DEFAULT_POMODORO_CYCLES, PomodoroPhase, PomodoroSession, TimeEntry, TimerState,
};
use tracker_core::sync::SyncEntityType;
use uuid::Uuid;

use crate::entries::{commit_entry, fetch_entry, start_timer_in};
use crate::record::{from_ms, ms, uuid_of};
use crate::{ChangeNotice, StorageError, StorageResult, Store, WriteTx};

const COLS: &str = "id, user_id, block_id, cycle_index, cycles_per_long_break, phase, entry_id, \
                    focus_seconds, short_seconds, long_seconds, due_at, paused, remaining_seconds, \
                    version, updated_at";

/// Phases that can carry a `due_at` (matches `pomodoro_due_idx`).
const TIMED_PHASES: &str = "('focus', 'short_break', 'long_break')";

/// Sessions resolved per sweep pass (the rest wait for the next tick).
const SWEEP_BATCH: i64 = 200;

/// Completed (`idle`) sessions kept per user; older ones are pruned.
const KEEP_IDLE_SESSIONS: i64 = 20;

/// How often the sweeper prunes old idle sessions of every user.
const PRUNE_EVERY: Duration = Duration::from_secs(600);

/// Identical sweeper errors are logged at most once per window.
const LOG_WINDOW: Duration = Duration::from_secs(60);

/// Order of "the current session": a timed block (focus or break) wins over
/// idle rows, then the most recent write (`version` and `id` break ties).
const CURRENT_ORDER: &str = "CASE WHEN phase IN ('focus', 'short_break', 'long_break') THEN 0 ELSE 1 END, \
                             updated_at DESC, version DESC, id DESC";

fn from_row(row: &SqliteRow) -> StorageResult<PomodoroSession> {
    let phase: String = row.try_get("phase")?;
    let entry_id: Option<String> = row.try_get("entry_id")?;
    Ok(PomodoroSession {
        id: uuid_of(row, "id")?,
        user_id: uuid_of(row, "user_id")?,
        block_id: row.try_get("block_id")?,
        cycle_index: u32::try_from(row.try_get::<i64, _>("cycle_index")?).unwrap_or(1),
        cycles_per_long_break: u32::try_from(row.try_get::<i64, _>("cycles_per_long_break")?)
            .unwrap_or(DEFAULT_POMODORO_CYCLES),
        phase: PomodoroPhase::parse(&phase)
            .ok_or_else(|| StorageError::Migration(format!("bad pomodoro phase {phase}")))?,
        entry_id: entry_id.as_deref().and_then(|s| Uuid::parse_str(s).ok()),
        focus_seconds: row.try_get("focus_seconds")?,
        short_seconds: row.try_get("short_seconds")?,
        long_seconds: row.try_get("long_seconds")?,
        due_at: row.try_get::<Option<i64>, _>("due_at")?.map(from_ms),
        paused: row.try_get::<i64, _>("paused")? != 0,
        remaining_seconds: row.try_get("remaining_seconds")?,
        version: row.try_get("version")?,
        updated_at: from_ms(row.try_get("updated_at")?),
    })
}

async fn load_by_id(
    conn: &mut SqliteConnection,
    id: Uuid,
) -> StorageResult<Option<PomodoroSession>> {
    let sql = format!("SELECT {COLS} FROM pomodoro_sessions WHERE id = ?");
    sqlx::query(&sql)
        .bind(id.to_string())
        .fetch_optional(conn)
        .await?
        .as_ref()
        .map(from_row)
        .transpose()
}

async fn load_by_block(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    block_id: &str,
) -> StorageResult<Option<PomodoroSession>> {
    let sql = format!("SELECT {COLS} FROM pomodoro_sessions WHERE user_id = ? AND block_id = ?");
    sqlx::query(&sql)
        .bind(user_id.to_string())
        .bind(block_id)
        .fetch_optional(conn)
        .await?
        .as_ref()
        .map(from_row)
        .transpose()
}

/// The account's current session: the running focus block or break if there
/// is one, else the most recently updated block (see [`CURRENT_ORDER`]).
pub(crate) async fn latest_session(
    conn: &mut SqliteConnection,
    user_id: Uuid,
) -> StorageResult<Option<PomodoroSession>> {
    let sql = format!(
        "SELECT {COLS} FROM pomodoro_sessions WHERE user_id = ? ORDER BY {CURRENT_ORDER} LIMIT 1"
    );
    sqlx::query(&sql)
        .bind(user_id.to_string())
        .fetch_optional(conn)
        .await?
        .as_ref()
        .map(from_row)
        .transpose()
}

/// The running focus block linked to `entry_id`, if any.
async fn focus_for_entry(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    entry_id: Uuid,
) -> StorageResult<Option<PomodoroSession>> {
    let sql = format!(
        "SELECT {COLS} FROM pomodoro_sessions WHERE user_id = ? AND entry_id = ? AND phase = 'focus' LIMIT 1"
    );
    sqlx::query(&sql)
        .bind(user_id.to_string())
        .bind(entry_id.to_string())
        .fetch_optional(conn)
        .await?
        .as_ref()
        .map(from_row)
        .transpose()
}

async fn save(conn: &mut SqliteConnection, s: &PomodoroSession) -> StorageResult<()> {
    sqlx::query(
        "INSERT INTO pomodoro_sessions (id, user_id, block_id, cycle_index, cycles_per_long_break, phase,
            entry_id, focus_seconds, short_seconds, long_seconds, due_at, paused, remaining_seconds,
            version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
            cycle_index = excluded.cycle_index,
            cycles_per_long_break = excluded.cycles_per_long_break,
            phase = excluded.phase,
            entry_id = excluded.entry_id,
            focus_seconds = excluded.focus_seconds,
            short_seconds = excluded.short_seconds,
            long_seconds = excluded.long_seconds,
            due_at = excluded.due_at,
            paused = excluded.paused,
            remaining_seconds = excluded.remaining_seconds,
            version = excluded.version,
            updated_at = excluded.updated_at
         WHERE pomodoro_sessions.user_id = excluded.user_id",
    )
    .bind(s.id.to_string())
    .bind(s.user_id.to_string())
    .bind(&s.block_id)
    .bind(i64::from(s.cycle_index))
    .bind(i64::from(s.cycles_per_long_break))
    .bind(s.phase.as_str())
    .bind(s.entry_id.map(|u| u.to_string()))
    .bind(s.focus_seconds)
    .bind(s.short_seconds)
    .bind(s.long_seconds)
    .bind(s.due_at.map(ms))
    .bind(i64::from(s.paused))
    .bind(s.remaining_seconds)
    .bind(s.version)
    .bind(ms(s.updated_at))
    .execute(conn)
    .await?;
    Ok(())
}

/// Saves the session and queues a live-only SSE notice (after commit).
async fn store_and_notify(tx: &mut WriteTx, s: &PomodoroSession) -> StorageResult<()> {
    save(tx.conn(), s).await?;
    let seq: Option<i64> = sqlx::query_scalar("SELECT MAX(seq) FROM sync_log WHERE user_id = ?")
        .bind(s.user_id.to_string())
        .fetch_one(tx.conn())
        .await?;
    tx.notify(ChangeNotice {
        user_id: s.user_id,
        seq: seq.unwrap_or(0),
        entity_type: SyncEntityType::PomodoroSession,
        entity_id: s.id,
        revision: s.version,
        deleted: false,
        client_id: None,
    });
    Ok(())
}

/// Keeps the focus block linked to `entry` in step with it. Called by
/// `entries::commit_entry` and the sync push for every entry change.
pub(crate) async fn on_entry_committed(
    tx: &mut WriteTx,
    entry: &TimeEntry,
    now: DateTime<Utc>,
) -> StorageResult<()> {
    let Some(mut s) = focus_for_entry(tx.conn(), entry.user_id, entry.id).await? else {
        return Ok(());
    };
    if s.sync_with_entry(entry, now) {
        store_and_notify(tx, &s).await?;
    }
    Ok(())
}

/// Resolves one session if it is (still) due. Returns whether it changed.
async fn resolve_one(tx: &mut WriteTx, id: Uuid, now: DateTime<Utc>) -> StorageResult<bool> {
    let Some(mut s) = load_by_id(tx.conn(), id).await? else {
        return Ok(false);
    };
    match s.due_at {
        Some(due) if !s.paused && due <= now => {}
        _ => return Ok(false),
    }
    let changed = match s.phase {
        PomodoroPhase::Idle => false,
        PomodoroPhase::ShortBreak | PomodoroPhase::LongBreak => {
            s.finish_break(now);
            true
        }
        PomodoroPhase::Focus => {
            let entry = match s.entry_id {
                Some(eid) => fetch_entry(tx.conn(), s.user_id, eid).await?,
                None => None,
            };
            match entry {
                Some(mut e) if e.deleted_at.is_none() && e.running_since().is_some() => {
                    let due = s.focus_due_at(&e).unwrap_or(now);
                    if due > now {
                        // The entry was corrected since `due_at` was stored.
                        s.sync_with_entry(&e, now)
                    } else {
                        // Session first, so the entry hook sees no focus block.
                        s.complete_focus(now);
                        store_and_notify(tx, &s).await?;
                        let at = e.clamp_action_time(due, now);
                        e.stop(at)?;
                        commit_entry(tx, &mut e, now, None).await?;
                        return Ok(true);
                    }
                }
                Some(e) => {
                    if !s.sync_with_entry(&e, now) {
                        s.cancel_focus(now);
                    }
                    true
                }
                None => {
                    s.cancel_focus(now);
                    true
                }
            }
        }
    };
    if changed {
        store_and_notify(tx, &s).await?;
    }
    Ok(changed)
}

async fn due_ids(
    conn: &mut SqliteConnection,
    user_id: Option<Uuid>,
    now: DateTime<Utc>,
) -> StorageResult<Vec<Uuid>> {
    let sql = format!(
        "SELECT id FROM pomodoro_sessions
         WHERE phase IN {TIMED_PHASES} AND paused = 0 AND due_at IS NOT NULL AND due_at <= ?
           AND (? IS NULL OR user_id = ?)
         ORDER BY due_at LIMIT ?"
    );
    let uid = user_id.map(|u| u.to_string());
    let rows: Vec<(String,)> = sqlx::query_as(&sql)
        .bind(ms(now))
        .bind(&uid)
        .bind(&uid)
        .bind(SWEEP_BATCH)
        .fetch_all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id,)| Uuid::parse_str(&id).ok())
        .collect())
}

/// Resolves every due session of `user_id` inside an open transaction.
pub(crate) async fn resolve_due_for_user(
    tx: &mut WriteTx,
    user_id: Uuid,
    now: DateTime<Utc>,
) -> StorageResult<()> {
    for id in due_ids(tx.conn(), Some(user_id), now).await? {
        resolve_one(tx, id, now).await?;
    }
    Ok(())
}

/// "Resolve due work before accepting late actions": completes the focus
/// block linked to `entry_id` when it is already due. Returns `true` when
/// that stopped the entry.
pub(crate) async fn resolve_due_for_entry(
    tx: &mut WriteTx,
    user_id: Uuid,
    entry_id: Uuid,
    now: DateTime<Utc>,
) -> StorageResult<bool> {
    let Some(s) = focus_for_entry(tx.conn(), user_id, entry_id).await? else {
        return Ok(false);
    };
    if s.paused || s.due_at.is_none_or(|d| d > now) {
        return Ok(false);
    }
    resolve_one(tx, s.id, now).await?;
    Ok(focus_for_entry(tx.conn(), user_id, entry_id)
        .await?
        .is_none()
        && fetch_entry(tx.conn(), user_id, entry_id)
            .await?
            .is_some_and(|e| !e.is_active()))
}

/// Honours a stop whose explicit time `at` is earlier than the focus block's
/// due time (H6: a watch / phone stopped the block offline and synced late).
/// Returns the stopped entry when the stop was handled here; `None` leaves it
/// to the regular stop path.
///
/// * The block is still running (the sweep has not closed it yet, even if
///   `due_at <= now`): the entry stops at `at` and the block is cancelled
///   without counting a cycle (the entry hook sees a short focus).
/// * The sweep already closed it at `due_at`: the swept entry's final segment
///   now ends at `at`, and the cycle increment is rolled back (session back
///   to `idle` with a full focus left, no break offered).
///
/// `at` must fall inside the last segment (`start < at < due`).
pub(crate) async fn early_stop(
    tx: &mut WriteTx,
    user_id: Uuid,
    entry_id: Uuid,
    at: DateTime<Utc>,
    now: DateTime<Utc>,
) -> StorageResult<Option<TimeEntry>> {
    let at = at.min(now);
    let Some(mut entry) = fetch_entry(tx.conn(), user_id, entry_id).await? else {
        return Ok(None);
    };
    if entry.deleted_at.is_some() {
        return Ok(None);
    }
    if let Some(s) = focus_for_entry(tx.conn(), user_id, entry_id).await? {
        let (Some(since), Some(due)) = (entry.running_since(), s.focus_due_at(&entry)) else {
            return Ok(None);
        };
        if s.paused || at <= since || at >= due {
            return Ok(None);
        }
        entry.stop(at)?;
        // The entry hook cancels the block: worked time < focus.
        commit_entry(tx, &mut entry, now, None).await?;
        return Ok(Some(entry));
    }
    let Some(mut s) = latest_session(tx.conn(), user_id).await? else {
        return Ok(None);
    };
    let swept = s.entry_id == Some(entry_id) && (s.break_ready() || s.phase.is_break());
    if !swept || entry.state != TimerState::Completed {
        return Ok(None);
    }
    let (Some(end), Some(last)) = (entry.end_time, entry.segments.last()) else {
        return Ok(None);
    };
    // Only a block that reached its target (closed at `due_at`) is reopened.
    if at >= end || at <= last.started_at || entry.elapsed_ms(end) < s.focus_seconds * 1000 {
        return Ok(None);
    }
    s.revert_completion(now);
    store_and_notify(tx, &s).await?;
    entry.set_end(at)?;
    commit_entry(tx, &mut entry, now, None).await?;
    Ok(Some(entry))
}

/// Deletes completed (`idle`) sessions beyond the newest
/// [`KEEP_IDLE_SESSIONS`] of each user (`user_id = None`: every user). The
/// current session is never idle-and-old, so it is always kept.
pub(crate) async fn prune_idle_sessions(
    conn: &mut SqliteConnection,
    user_id: Option<Uuid>,
) -> StorageResult<u64> {
    let sql = format!(
        "DELETE FROM pomodoro_sessions WHERE id IN (
            SELECT id FROM (
                SELECT id, phase, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY {CURRENT_ORDER}) AS rn
                FROM pomodoro_sessions WHERE (? IS NULL OR user_id = ?)
            ) WHERE rn > ? AND phase = 'idle'
        )"
    );
    let uid = user_id.map(|u| u.to_string());
    let done = sqlx::query(&sql)
        .bind(&uid)
        .bind(&uid)
        .bind(KEEP_IDLE_SESSIONS)
        .execute(conn)
        .await?;
    Ok(done.rows_affected())
}

/// Rate limiter for repeated sweeper errors: the same message is logged at
/// most once per [`LOG_WINDOW`], with the number of suppressed repeats.
#[derive(Default)]
struct LogThrottle {
    last: Option<(String, Instant)>,
    suppressed: u64,
}

impl LogThrottle {
    /// `Some(suppressed repeats)` when `msg` should be logged now.
    fn admit(&mut self, msg: &str) -> Option<u64> {
        let now = Instant::now();
        if let Some((last, at)) = &self.last
            && last == msg
            && now.duration_since(*at) < LOG_WINDOW
        {
            self.suppressed += 1;
            return None;
        }
        self.last = Some((msg.to_string(), now));
        Some(std::mem::take(&mut self.suppressed))
    }
}

fn is_pool_closed(e: &StorageError) -> bool {
    matches!(e, StorageError::Database(sqlx::Error::PoolClosed))
}

impl Store {
    /// Resolves every due Pomodoro session (all users). Each session gets its
    /// own `BEGIN IMMEDIATE` transaction. Returns how many changed.
    pub async fn resolve_due_pomodoros(&self) -> StorageResult<usize> {
        self.resolve_due_throttled(&mut LogThrottle::default())
            .await
    }

    async fn resolve_due_throttled(&self, logs: &mut LogThrottle) -> StorageResult<usize> {
        let ids = {
            let mut c = self.reader().await?;
            due_ids(&mut c, None, Utc::now()).await?
        };
        let mut changed = 0;
        for id in ids {
            let mut tx = self.begin().await?;
            // After the write lock: a concurrent writer is already visible.
            let now = Utc::now();
            match resolve_one(&mut tx, id, now).await {
                Ok(true) => {
                    tx.commit().await?;
                    changed += 1;
                }
                Ok(false) => drop(tx),
                Err(e) if is_pool_closed(&e) => return Err(e),
                // One broken session must not block the others.
                Err(e) => {
                    let msg = format!("{id}: {e}");
                    if let Some(suppressed) = logs.admit(&msg) {
                        tracing::warn!(session = %id, error = %e, suppressed, "pomodoro resolution failed");
                    }
                }
            }
        }
        Ok(changed)
    }

    /// Prunes old completed sessions of every user (see [`KEEP_IDLE_SESSIONS`]).
    pub async fn prune_pomodoro_sessions(&self) -> StorageResult<u64> {
        let mut tx = self.begin().await?;
        let n = prune_idle_sessions(tx.conn(), None).await?;
        tx.commit().await?;
        Ok(n)
    }

    /// Runs [`Store::resolve_due_pomodoros`] now and then every `every`,
    /// until the store is closed.
    pub fn spawn_pomodoro_sweeper(&self, every: Duration) -> tokio::task::JoinHandle<()> {
        let store = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut logs = LogThrottle::default();
            let mut last_prune: Option<Instant> = None;
            loop {
                tick.tick().await;
                match store.resolve_due_throttled(&mut logs).await {
                    Ok(_) => {}
                    Err(e) if is_pool_closed(&e) => break,
                    Err(e) => {
                        if let Some(suppressed) = logs.admit(&format!("sweep: {e}")) {
                            tracing::warn!(error = %e, suppressed, "pomodoro sweep failed");
                        }
                    }
                }
                if last_prune.is_none_or(|t| t.elapsed() >= PRUNE_EVERY) {
                    last_prune = Some(Instant::now());
                    match store.prune_pomodoro_sessions().await {
                        Ok(n) if n > 0 => {
                            tracing::debug!(pruned = n, "old pomodoro sessions pruned")
                        }
                        Ok(_) => {}
                        Err(e) if is_pool_closed(&e) => break,
                        Err(e) => {
                            if let Some(suppressed) = logs.admit(&format!("prune: {e}")) {
                                tracing::warn!(error = %e, suppressed, "pomodoro prune failed");
                            }
                        }
                    }
                }
            }
        })
    }

    /// Resolves the user's due sessions (only takes the write lock when needed).
    async fn resolve_user_due(&self, user_id: Uuid) -> StorageResult<()> {
        let pending = {
            let mut c = self.reader().await?;
            !due_ids(&mut c, Some(user_id), Utc::now()).await?.is_empty()
        };
        if pending {
            let mut tx = self.begin().await?;
            let now = Utc::now();
            resolve_due_for_user(&mut tx, user_id, now).await?;
            tx.commit().await?;
        }
        Ok(())
    }

    /// The current session (or the last transition), after resolving due work.
    pub async fn get_pomodoro(&self, user_id: Uuid) -> StorageResult<Option<PomodoroSession>> {
        self.resolve_user_due(user_id).await?;
        let mut c = self.reader().await?;
        latest_session(&mut c, user_id).await
    }

    /// Starts a focus block: the linked timer and the session row are created
    /// atomically. Idempotent on `(user_id, block_id)`; another running focus
    /// block answers 409 with that session as `current`.
    pub async fn start_pomodoro(
        &self,
        user_id: Uuid,
        req: StartPomodoroRequest,
    ) -> StorageResult<StartPomodoroResponse> {
        let block_id = req
            .block_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(|| Uuid::new_v4().to_string(), str::to_string);
        let mut tx = self.begin().await?;
        let now = Utc::now();
        resolve_due_for_user(&mut tx, user_id, now).await?;
        if let Some(existing) = load_by_block(tx.conn(), user_id, &block_id).await? {
            let started = match existing.entry_id {
                Some(eid) => fetch_entry(tx.conn(), user_id, eid).await?,
                None => None,
            }
            .ok_or(StorageError::NotFound("time entry"))?;
            tx.commit().await?;
            return Ok(StartPomodoroResponse {
                session: existing,
                started,
                stopped: Vec::new(),
            });
        }
        let latest = latest_session(tx.conn(), user_id).await?;
        let cycles = req
            .cycles_per_long_break
            .or(latest.as_ref().map(|s| s.cycles_per_long_break))
            .unwrap_or(DEFAULT_POMODORO_CYCLES);
        PomodoroSession::validate_config(
            &block_id,
            req.focus_seconds,
            req.short_seconds,
            req.long_seconds,
            cycles,
        )?;
        if let Some(cur) = &latest {
            if cur.phase == PomodoroPhase::Focus {
                return Err(StorageError::Conflict {
                    message: "another Pomodoro focus block is running".into(),
                    current: serde_json::to_value(cur).ok(),
                });
            }
            if cur.phase.is_break() {
                // Starting the next focus explicitly ends the break.
                let mut ended = cur.clone();
                ended.finish_break(now);
                store_and_notify(&mut tx, &ended).await?;
            }
        }
        let started = start_timer_in(&mut tx, user_id, req.entry_request(), now).await?;
        let cycle_index = latest
            .as_ref()
            .map_or(1, |s| s.cycle_index)
            .clamp(1, cycles);
        let mut session = PomodoroSession {
            id: Uuid::new_v4(),
            user_id,
            block_id,
            cycle_index,
            cycles_per_long_break: cycles,
            phase: PomodoroPhase::Focus,
            entry_id: Some(started.started.id),
            focus_seconds: req.focus_seconds,
            short_seconds: req.short_seconds,
            long_seconds: req.long_seconds,
            due_at: None,
            paused: false,
            remaining_seconds: req.focus_seconds,
            version: 0,
            updated_at: now,
        };
        session.sync_with_entry(&started.started, now);
        if session.version == 0 {
            session.version = 1;
        }
        store_and_notify(&mut tx, &session).await?;
        prune_idle_sessions(tx.conn(), Some(user_id)).await?;
        tx.commit().await?;
        Ok(StartPomodoroResponse {
            session,
            started: started.started,
            stopped: started.stopped,
        })
    }

    /// Starts the break offered after a completed focus block (no time entry).
    pub async fn pomodoro_break(&self, user_id: Uuid) -> StorageResult<Option<PomodoroSession>> {
        let mut tx = self.begin().await?;
        let now = Utc::now();
        resolve_due_for_user(&mut tx, user_id, now).await?;
        let mut s = latest_session(tx.conn(), user_id).await?.ok_or_else(|| {
            StorageError::Invalid(tracker_core::CoreError::InvalidState(
                "there is no Pomodoro session".into(),
            ))
        })?;
        if !s.phase.is_break() {
            s.start_break(now)?;
            store_and_notify(&mut tx, &s).await?;
        }
        tx.commit().await?;
        Ok(Some(s))
    }

    /// Skips the pending or running break; the next focus needs an explicit start.
    pub async fn pomodoro_skip(&self, user_id: Uuid) -> StorageResult<Option<PomodoroSession>> {
        let mut tx = self.begin().await?;
        let now = Utc::now();
        resolve_due_for_user(&mut tx, user_id, now).await?;
        let Some(mut s) = latest_session(tx.conn(), user_id).await? else {
            return Ok(None);
        };
        if s.skip_break(now)? {
            store_and_notify(&mut tx, &s).await?;
        }
        tx.commit().await?;
        Ok(Some(s))
    }

    /// Back to block 1 of the set. A running focus entry is stopped now (its
    /// real time is kept, no cycle counted); completed entries are untouched.
    pub async fn pomodoro_reset(&self, user_id: Uuid) -> StorageResult<Option<PomodoroSession>> {
        let mut tx = self.begin().await?;
        let now = Utc::now();
        resolve_due_for_user(&mut tx, user_id, now).await?;
        let Some(mut s) = latest_session(tx.conn(), user_id).await? else {
            return Ok(None);
        };
        let pristine = s.phase == PomodoroPhase::Idle
            && s.cycle_index == 1
            && s.remaining_seconds == s.focus_seconds;
        if !pristine {
            let focus_entry = (s.phase == PomodoroPhase::Focus)
                .then_some(s.entry_id)
                .flatten();
            s.reset(now);
            store_and_notify(&mut tx, &s).await?;
            if let Some(eid) = focus_entry
                && let Some(mut e) = fetch_entry(tx.conn(), user_id, eid).await?
                && e.deleted_at.is_none()
                && e.is_active()
            {
                let at = e.clamp_action_time(now, now);
                e.stop(at)?;
                commit_entry(&mut tx, &mut e, now, None).await?;
            }
        }
        tx.commit().await?;
        Ok(Some(s))
    }
}
