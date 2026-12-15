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
    #[serde(default)]
    pub device_name: Option<String>,
    /// `web | desktop | android | wear | unknown`; derived from the
    /// `User-Agent` when absent.
    #[serde(default)]
    pub device_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub device_kind: Option<String>,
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
    /// New accounts may be created (older servers: always).
    #[serde(default = "default_true")]
    pub registration_open: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleIdTokenRequest {
    pub id_token: String,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub device_kind: Option<String>,
}

/// `POST /account/google/link/start`: where to send the browser to link
/// Google to the signed-in account (Authorization Code + PKCE).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleLinkStart {
    pub authorize_url: String,
}

// ------------------------------------------------- devices & sessions ----

/// Kind of client holding a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DeviceKind {
    Web,
    Desktop,
    Android,
    Wear,
    #[default]
    Unknown,
}

impl DeviceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Desktop => "desktop",
            Self::Android => "android",
            Self::Wear => "wear",
            Self::Unknown => "unknown",
        }
    }

    /// Lenient parse: unrecognised values become [`DeviceKind::Unknown`].
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "web" | "browser" => Self::Web,
            "desktop" => Self::Desktop,
            "android" | "mobile" => Self::Android,
            "wear" | "wear_os" | "wearos" | "watch" => Self::Wear,
            _ => Self::Unknown,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Web => "Navegador",
            Self::Desktop => "Escritorio",
            Self::Android => "Android",
            Self::Wear => "Wear OS",
            Self::Unknown => "Dispositivo desconocido",
        }
    }
}

/// Longest stored device name.
pub const MAX_DEVICE_NAME_LEN: usize = 80;

/// Trims a client-supplied device name, drops control characters and caps
/// its length; `None` when nothing usable is left.
pub fn sanitize_device_name(name: &str) -> Option<String> {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let capped: String = cleaned.chars().take(MAX_DEVICE_NAME_LEN).collect();
    (!capped.is_empty()).then_some(capped)
}

/// Best-effort device description from a `User-Agent` header: a readable
/// name ("Firefox en Linux") and a [`DeviceKind`].
pub fn device_from_user_agent(ua: Option<&str>) -> (String, DeviceKind) {
    let Some(ua) = ua.map(str::trim).filter(|u| !u.is_empty()) else {
        return (DeviceKind::Unknown.label().into(), DeviceKind::Unknown);
    };
    let lower = ua.to_ascii_lowercase();
    if lower.contains("wear os") || lower.contains("wearos") || lower.contains("; wear") {
        return ("Wear OS".into(), DeviceKind::Wear);
    }
    if lower.contains("tauri")
        || lower.contains("electron")
        || lower.contains("chronoweave-desktop")
    {
        return (
            format!("ChronoWeave en {}", os_of(&lower).unwrap_or("escritorio")),
            DeviceKind::Desktop,
        );
    }
    if lower.contains("okhttp") || lower.contains("dalvik") || lower.contains("; wv)") {
        return ("ChronoWeave en Android".into(), DeviceKind::Android);
    }
    if lower.starts_with("mozilla/") {
        let browser = if lower.contains("edg/") {
            "Edge"
        } else if lower.contains("opr/") || lower.contains("opera") {
            "Opera"
        } else if lower.contains("firefox/") {
            "Firefox"
        } else if lower.contains("chrome/") || lower.contains("chromium/") {
            "Chrome"
        } else if lower.contains("safari/") {
            "Safari"
        } else {
            DeviceKind::Web.label()
        };
        let name = match os_of(&lower) {
            Some(os) => format!("{browser} en {os}"),
            None => browser.to_string(),
        };
        return (name, DeviceKind::Web);
    }
    // Tool or library ("curl/8.0", "okhttp/4" handled above): first product token.
    let product = ua.split(['/', ' ']).next().unwrap_or_default();
    let name = sanitize_device_name(product).unwrap_or_else(|| DeviceKind::Unknown.label().into());
    (name, DeviceKind::Unknown)
}

fn os_of(lower_ua: &str) -> Option<&'static str> {
    if lower_ua.contains("android") {
        Some("Android")
    } else if lower_ua.contains("iphone") || lower_ua.contains("ipad") {
        Some("iOS")
    } else if lower_ua.contains("windows") {
        Some("Windows")
    } else if lower_ua.contains("mac os") || lower_ua.contains("macintosh") {
        Some("macOS")
    } else if lower_ua.contains("cros") {
        Some("ChromeOS")
    } else if lower_ua.contains("linux") || lower_ua.contains("x11") {
        Some("Linux")
    } else {
        None
    }
}

/// Resolves the device of a new session: explicit fields win, the
/// `User-Agent` fills the gaps.
pub fn resolve_device(
    name: Option<&str>,
    kind: Option<&str>,
    user_agent: Option<&str>,
) -> (String, DeviceKind) {
    let (ua_name, ua_kind) = device_from_user_agent(user_agent);
    let kind = kind
        .map(DeviceKind::parse)
        .filter(|k| *k != DeviceKind::Unknown)
        .unwrap_or(ua_kind);
    if let Some(name) = name.and_then(sanitize_device_name) {
        return (name, kind);
    }
    if kind == ua_kind {
        return (ua_name, kind);
    }
    let os = user_agent.and_then(|u| os_of(&u.to_ascii_lowercase()));
    let name = match kind {
        DeviceKind::Desktop => format!("ChronoWeave en {}", os.unwrap_or("escritorio")),
        DeviceKind::Android => "ChronoWeave en Android".into(),
        DeviceKind::Wear | DeviceKind::Web | DeviceKind::Unknown => kind.label().into(),
    };
    (name, kind)
}

/// One signed-in device (a refresh-token family) of the caller.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AccountSession {
    /// Session id (stable across refresh-token rotations).
    pub id: Uuid,
    pub device_name: String,
    pub device_kind: DeviceKind,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub expires_at: DateTime<Utc>,
    /// The session the request was made with.
    #[serde(default)]
    pub is_current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountSessions {
    pub sessions: Vec<AccountSession>,
}

// ---------------------------------------------------------- account ----

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProfileRequest {
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangePasswordRequest {
    /// Required when the account already has a password.
    #[serde(default)]
    pub current_password: Option<String>,
    pub new_password: String,
    #[serde(default)]
    pub revoke_other_sessions: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangePasswordResponse {
    pub user: User,
    pub revoked_sessions: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeleteAccountRequest {
    pub confirm_email: String,
    #[serde(default)]
    pub current_password: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct RevokedSessions {
    pub revoked: u64,
}

// ------------------------------------------------------------ admin ----
//
// Privacy invariant: admin DTOs carry account metadata and aggregate counts
// only — never entries, notes, names of projects/tasks/tags, goals or
// attachment names/contents.

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AdminOverview {
    pub registration_open: bool,
    pub total_users: i64,
    pub active_users: i64,
    pub disabled_users: i64,
    /// Bytes of stored attachment blobs (deduplicated).
    pub total_storage_bytes: i64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct ServerConfigView {
    pub registration_open: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct AdminConfigPatch {
    pub registration_open: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AdminUserSummary {
    pub id: Uuid,
    pub email: String,
    pub display_name: String,
    pub auth_provider: crate::models::AuthProvider,
    pub is_admin: bool,
    pub has_password: bool,
    pub must_change_password: bool,
    pub disabled_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub last_active_at: Option<DateTime<Utc>>,
    /// Non-deleted time entries.
    pub entry_count: i64,
    /// Stored attachments (including ones in the trash).
    pub attachment_count: i64,
    /// Bytes of those attachments.
    pub storage_bytes: i64,
    pub active_session_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminUserList {
    pub users: Vec<AdminUserSummary>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct AdminUserPatch {
    #[serde(default)]
    pub is_admin: Option<bool>,
    #[serde(default)]
    pub disabled: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AdminResetPasswordRequest {
    #[serde(default)]
    pub new_password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminResetPasswordResponse {
    pub user_id: Uuid,
    pub temporary_password: String,
    pub revoked_sessions: u64,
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
    /// `"day" | "week" | "month" | "custom"` (watch labels: Hoy / Semana /
    /// Mes / Período). Optional for older servers, which omitted it.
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
    fn devices_from_user_agents_and_explicit_fields() {
        let ff = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
        assert_eq!(
            device_from_user_agent(Some(ff)),
            ("Firefox en Linux".into(), DeviceKind::Web)
        );
        let chrome_win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
        assert_eq!(
            device_from_user_agent(Some(chrome_win)).0,
            "Chrome en Windows"
        );
        let webview = "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36";
        assert_eq!(device_from_user_agent(Some(webview)).1, DeviceKind::Android);
        assert_eq!(
            device_from_user_agent(Some("okhttp/4.12.0")).1,
            DeviceKind::Android
        );
        assert_eq!(
            device_from_user_agent(Some("curl/8.5.0")),
            ("curl".into(), DeviceKind::Unknown)
        );
        assert_eq!(device_from_user_agent(None).1, DeviceKind::Unknown);
        // Explicit fields win; the name is sanitised.
        assert_eq!(
            resolve_device(Some("  Mi\u{7}  portátil "), Some("desktop"), Some(ff)),
            ("Mi portátil".into(), DeviceKind::Desktop)
        );
        assert_eq!(
            resolve_device(None, Some("desktop"), Some(ff)),
            ("ChronoWeave en Linux".into(), DeviceKind::Desktop)
        );
        assert_eq!(
            resolve_device(None, Some("nonsense"), Some(ff)),
            ("Firefox en Linux".into(), DeviceKind::Web)
        );
        assert_eq!(DeviceKind::parse("WEAR"), DeviceKind::Wear);
        assert_eq!(
            sanitize_device_name(&"x".repeat(500)).unwrap().len(),
            MAX_DEVICE_NAME_LEN
        );
        assert_eq!(sanitize_device_name(" \n "), None);
        // Older servers omit `registration_open`.
        let p: AuthProviders = serde_json::from_str(r#"{"email":true,"google":false}"#).unwrap();
        assert!(p.registration_open);
    }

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
