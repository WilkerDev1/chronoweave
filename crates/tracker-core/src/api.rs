//! Request / response DTOs shared by the server and its clients (web, Tauri
//! desktop & Android, Wear OS). JSON uses `snake_case` everywhere.
//!
//! PATCH bodies use `Option<Option<T>>` (via [`crate::double_option`]) where a
//! field may be cleared: absent = unchanged, `null` = clear.

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::models::{EntryKind, GoalPeriod, GoalScope, Project, TimeEntry, TimerState, User};

// ----------------------------------------------------------------- auth ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisterRequest {
    pub email: String,
    pub password: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
    #[serde(default)]
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefreshRequest {
    pub refresh_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub token_type: String,
    /// Access-token lifetime in seconds.
    pub expires_in: i64,
    pub user: User,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthProviders {
    pub email: bool,
    pub google: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub google_client_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleIdTokenRequest {
    pub id_token: String,
    #[serde(default)]
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WearPairCode {
    /// Six digits, single use.
    pub code: String,
    pub expires_at: DateTime<Utc>,
    pub expires_in: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WearPairExchange {
    /// Six-digit code; `pairing_code` is accepted as an alias.
    #[serde(alias = "pairing_code")]
    pub code: String,
    #[serde(default)]
    pub device_name: Option<String>,
}

// -------------------------------------------------------------- catalog ----

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClientInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ClientPatch {
    pub name: Option<String>,
    pub archived: Option<bool>,
    pub expected_revision: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProjectInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub client_id: Option<Uuid>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProjectPatch {
    pub name: Option<String>,
    #[serde(default, with = "crate::double_option")]
    pub client_id: Option<Option<Uuid>>,
    pub color: Option<String>,
    #[serde(default, with = "crate::double_option")]
    pub icon: Option<Option<String>>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub expected_revision: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    pub project_id: Uuid,
    pub name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TaskPatch {
    pub name: Option<String>,
    pub project_id: Option<Uuid>,
    pub completed: Option<bool>,
    pub archived: Option<bool>,
    pub expected_revision: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TagInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub color: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TagPatch {
    pub name: Option<String>,
    #[serde(default, with = "crate::double_option")]
    pub color: Option<Option<String>>,
    pub archived: Option<bool>,
    pub expected_revision: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct QuickActivityInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub task_id: Option<Uuid>,
    #[serde(default)]
    pub tag_ids: Vec<Uuid>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub sort_order: Option<i32>,
    #[serde(default)]
    pub pinned_to_wear: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct QuickActivityPatch {
    pub name: Option<String>,
    pub description: Option<String>,
    #[serde(default, with = "crate::double_option")]
    pub project_id: Option<Option<Uuid>>,
    #[serde(default, with = "crate::double_option")]
    pub task_id: Option<Option<Uuid>>,
    pub tag_ids: Option<Vec<Uuid>>,
    pub color: Option<String>,
    #[serde(default, with = "crate::double_option")]
    pub icon: Option<Option<String>>,
    pub sort_order: Option<i32>,
    pub pinned_to_wear: Option<bool>,
    pub archived: Option<bool>,
    pub expected_revision: Option<i64>,
}

// --------------------------------------------------------------- timers ----

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StartTimerRequest {
    #[serde(default)]
    pub id: Option<Uuid>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub task_id: Option<Uuid>,
    #[serde(default)]
    pub tag_ids: Option<Vec<Uuid>>,
    /// Pre-fills description / project / task / tags from a quick activity.
    #[serde(default)]
    pub quick_activity_id: Option<Uuid>,
    /// Stop every other active timer first. Forced when the user disabled
    /// `allow_multiple_timers`.
    #[serde(default)]
    pub exclusive: Option<bool>,
    /// Backdated start (defaults to now; future times are clamped to now).
    #[serde(default)]
    pub started_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TimerActionRequest {
    /// When the action happened (defaults to now; clamped to a valid range).
    #[serde(default)]
    pub at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartTimerResponse {
    pub started: TimeEntry,
    /// Timers stopped because the start was exclusive.
    pub stopped: Vec<TimeEntry>,
}

// -------------------------------------------------------------- entries ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntryInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub task_id: Option<Uuid>,
    #[serde(default)]
    pub tag_ids: Vec<Uuid>,
    #[serde(default)]
    pub quick_activity_id: Option<Uuid>,
    #[serde(default)]
    pub kind: EntryKind,
    pub start_time: DateTime<Utc>,
    pub end_time: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EntryPatch {
    pub description: Option<String>,
    pub notes: Option<String>,
    #[serde(default, with = "crate::double_option")]
    pub project_id: Option<Option<Uuid>>,
    #[serde(default, with = "crate::double_option")]
    pub task_id: Option<Option<Uuid>>,
    pub tag_ids: Option<Vec<Uuid>>,
    pub kind: Option<EntryKind>,
    pub start_time: Option<DateTime<Utc>>,
    pub end_time: Option<DateTime<Utc>>,
    /// Optimistic concurrency: 409 when the stored revision differs.
    pub expected_revision: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EntryQuery {
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
    pub project_id: Option<Uuid>,
    pub task_id: Option<Uuid>,
    pub tag_id: Option<Uuid>,
    pub kind: Option<EntryKind>,
    pub state: Option<TimerState>,
    /// Case-insensitive search in description and notes.
    pub q: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DescriptionSuggestion {
    pub description: String,
    pub project_id: Option<Uuid>,
    pub task_id: Option<Uuid>,
    pub tag_ids: Vec<Uuid>,
    pub count: i64,
    pub last_used_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct JournalQuery {
    pub from: Option<NaiveDate>,
    pub to: Option<NaiveDate>,
    pub task_id: Option<Uuid>,
    pub tag_id: Option<Uuid>,
    pub q: Option<String>,
    /// Include planned entries (default false, so older clients keep the
    /// logged-only journal). Planned time never counts toward the logged
    /// totals; it is reported separately in `planned_seconds`.
    pub include_planned: Option<bool>,
    /// Only entries that have notes or attachments.
    pub only_annotated: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JournalDay {
    pub date: NaiveDate,
    /// Logged time only.
    pub total_seconds: i64,
    /// Planned time of the day (0 unless `include_planned`).
    #[serde(default)]
    pub planned_seconds: i64,
    pub entries: Vec<TimeEntry>,
}

/// Bitácora: chronological history of a project with notes and attachments.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectJournal {
    pub project: Project,
    pub timezone: String,
    /// Logged time only; planned blocks never count as done.
    pub total_seconds: i64,
    /// Logged entries only.
    pub entry_count: u32,
    pub attachment_count: u32,
    /// Bounds of the logged entries.
    pub first_entry_at: Option<DateTime<Utc>>,
    pub last_entry_at: Option<DateTime<Utc>>,
    /// Planned time and blocks in the result (0 unless `include_planned`).
    #[serde(default)]
    pub planned_seconds: i64,
    #[serde(default)]
    pub planned_count: u32,
    pub days: Vec<JournalDay>,
}

// ---------------------------------------------------------------- goals ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoalInput {
    #[serde(default)]
    pub id: Option<Uuid>,
    pub name: String,
    pub target_seconds: i64,
    pub period: GoalPeriod,
    #[serde(default = "default_scope")]
    pub scope: GoalScope,
    #[serde(default)]
    pub start_date: Option<NaiveDate>,
    #[serde(default)]
    pub end_date: Option<NaiveDate>,
}

fn default_scope() -> GoalScope {
    GoalScope::All
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GoalPatch {
    pub name: Option<String>,
    pub target_seconds: Option<i64>,
    pub period: Option<GoalPeriod>,
    pub scope: Option<GoalScope>,
    #[serde(default, with = "crate::double_option")]
    pub start_date: Option<Option<NaiveDate>>,
    #[serde(default, with = "crate::double_option")]
    pub end_date: Option<Option<NaiveDate>>,
    pub archived: Option<bool>,
    pub expected_revision: Option<i64>,
}

// -------------------------------------------------------------- reports ----

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReportQuery {
    /// First local date (default: 6 days before today).
    pub from: Option<NaiveDate>,
    /// Last local date (default: today).
    pub to: Option<NaiveDate>,
    pub min_productive_seconds: Option<i64>,
    pub deep_work_threshold_seconds: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SettingsUpdate {
    #[serde(flatten)]
    pub settings: crate::models::UserSettings,
    #[serde(default)]
    pub expected_revision: Option<i64>,
}

// ----------------------------------------------------------------- wear ----

/// Version of the compact Wear OS wire contract (`v` in [`WearSnapshot`]).
pub const WEAR_PROTOCOL_VERSION: u8 = 1;
/// Goals included in a snapshot (keeps the payload well under 4 KB).
pub const WEAR_MAX_GOALS: usize = 5;
/// Recently acknowledged `client_action_id`s echoed in every snapshot.
pub const WEAR_MAX_ACKED_IDS: usize = 20;
/// Bezel scrubbing range (± one day).
pub const WEAR_MAX_ADJUST_SECS: i64 = 86_400;
pub const WEAR_MAX_CLIENT_ACTION_ID_LEN: usize = 128;

/// Compact timer for watches: live elapsed = `accumulated_ms + (now - running_since_ms)`.
///
/// `id` duplicates `entry_id` and `title` duplicates `name` for consumers of
/// the original contract.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WearTimer {
    pub entry_id: Uuid,
    pub id: Uuid,
    pub name: String,
    pub title: String,
    pub color: String,
    pub state: TimerState,
    /// Worked time at `server_time_ms` (pauses excluded).
    #[serde(default)]
    pub elapsed_ms: i64,
    /// Time in closed segments.
    pub accumulated_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running_since_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quick_activity_id: Option<Uuid>,
    /// `client_action_id` of the watch action that started this timer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WearQuickActivity {
    pub id: Uuid,
    pub name: String,
    pub color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// Current-period progress of an active goal.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WearGoalSummary {
    pub id: Uuid,
    pub name: String,
    pub actual_ms: i64,
    pub target_ms: i64,
    pub pacing: crate::models::PacingStatus,
    /// `"day"` or `"week"`; absent for monthly and custom goals, which the
    /// watch shows without a period label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period: Option<String>,
}

fn wear_version() -> u8 {
    WEAR_PROTOCOL_VERSION
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WearSnapshot {
    /// Wire-contract version (currently 1).
    #[serde(default = "wear_version")]
    pub v: u8,
    pub server_time_ms: i64,
    pub today_total_ms: i64,
    /// Target of the active daily goal (the "all time" one first), if any.
    #[serde(default)]
    pub daily_goal_target_ms: Option<i64>,
    pub active_timers: Vec<WearTimer>,
    pub quick_activities: Vec<WearQuickActivity>,
    #[serde(default)]
    pub goals_summary: Vec<WearGoalSummary>,
    /// Most recent `client_action_id`s the server has applied (newest first).
    #[serde(default)]
    pub acked_action_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WearAction {
    Start,
    Pause,
    Resume,
    Stop,
    /// Bezel scrubbing: add or remove worked time.
    Adjust,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WearActionRequest {
    pub action: WearAction,
    #[serde(default)]
    pub quick_activity_id: Option<Uuid>,
    #[serde(default)]
    pub entry_id: Option<Uuid>,
    /// Refers to a timer by the `client_action_id` of the action that
    /// started it (offline watches do not know the server id yet).
    #[serde(default)]
    pub entry_client_ref: Option<String>,
    /// Idempotency key (the `Idempotency-Key` header is equivalent). A replay
    /// returns the current snapshot without applying the action again.
    #[serde(default)]
    pub client_action_id: Option<String>,
    /// `adjust` only: seconds to add (positive) or remove (negative).
    #[serde(default)]
    pub adjust_delta_secs: Option<i64>,
    /// `start` only: optional focus goal chosen on the watch (seconds).
    #[serde(default)]
    pub focus_target_secs: Option<i64>,
    /// Watch-side tap time; honoured within a bounded window so queued
    /// offline taps keep their real time.
    #[serde(default)]
    pub client_ts_ms: Option<i64>,
}

impl WearActionRequest {
    /// Validates field shapes (references are resolved by storage).
    pub fn validate(&self) -> crate::error::CoreResult<()> {
        use crate::error::CoreError;
        for (field, v) in [
            ("client_action_id", &self.client_action_id),
            ("entry_client_ref", &self.entry_client_ref),
        ] {
            if let Some(v) = v
                && (v.trim().is_empty()
                    || v.len() > WEAR_MAX_CLIENT_ACTION_ID_LEN
                    || v.chars().any(char::is_control))
            {
                return Err(CoreError::validation(
                    field,
                    format!("must be 1-{WEAR_MAX_CLIENT_ACTION_ID_LEN} printable characters"),
                ));
            }
        }
        if let Some(f) = self.focus_target_secs
            && !(1..=WEAR_MAX_ADJUST_SECS).contains(&f)
        {
            return Err(CoreError::validation(
                "focus_target_secs",
                "must be between 1 and 86400",
            ));
        }
        if self.action == WearAction::Adjust {
            match self.adjust_delta_secs {
                Some(d)
                    if d != 0 && (-WEAR_MAX_ADJUST_SECS..=WEAR_MAX_ADJUST_SECS).contains(&d) => {}
                _ => {
                    return Err(CoreError::validation(
                        "adjust_delta_secs",
                        "must be a non-zero number of seconds within ±86400",
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Maximum age of a watch tap we still honour (10 minutes).
pub const WEAR_MAX_CLIENT_SKEW_MS: i64 = 10 * 60 * 1000;

/// Resolves the effective action time for a watch tap: the client time when
/// it is within `[now - 10 min, now]`, otherwise server time.
pub fn wear_action_time(client_ts_ms: Option<i64>, now: DateTime<Utc>) -> DateTime<Utc> {
    let now_ms = now.timestamp_millis();
    match client_ts_ms {
        Some(ts) if ts <= now_ms && now_ms - ts <= WEAR_MAX_CLIENT_SKEW_MS => {
            DateTime::from_timestamp_millis(ts).unwrap_or(now)
        }
        _ => now,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_distinguishes_absent_and_null() {
        let p: ProjectPatch = serde_json::from_str(r#"{"client_id":null}"#).unwrap();
        assert_eq!(p.client_id, Some(None));
        let p: ProjectPatch = serde_json::from_str(r#"{}"#).unwrap();
        assert_eq!(p.client_id, None);
    }

    #[test]
    fn wear_contract_shapes() {
        let x: WearPairExchange = serde_json::from_str(r#"{"pairing_code":"123456"}"#).unwrap();
        assert_eq!(x.code, "123456");
        let r: WearActionRequest =
            serde_json::from_str(r#"{"action":"adjust","entry_id":null,"adjust_delta_secs":0}"#)
                .unwrap();
        assert!(r.validate().is_err());
        let r: WearActionRequest =
            serde_json::from_str(r#"{"action":"adjust","adjust_delta_secs":-300}"#).unwrap();
        r.validate().unwrap();
        let r: WearActionRequest =
            serde_json::from_str(r#"{"action":"adjust","adjust_delta_secs":86401}"#).unwrap();
        assert!(r.validate().is_err());
        // Old snapshots (without the newer fields) still parse.
        let s: WearSnapshot = serde_json::from_str(
            r#"{"server_time_ms":1,"today_total_ms":0,"active_timers":[],"quick_activities":[]}"#,
        )
        .unwrap();
        assert_eq!(s.v, 1);
    }

    #[test]
    fn wear_time_window() {
        let now = DateTime::from_timestamp_millis(1_000_000_000).unwrap();
        assert_eq!(
            wear_action_time(Some(999_990_000), now).timestamp_millis(),
            999_990_000
        );
        assert_eq!(wear_action_time(Some(1_000_005_000), now), now);
        assert_eq!(wear_action_time(Some(1), now), now);
        assert_eq!(wear_action_time(None, now), now);
    }
}
