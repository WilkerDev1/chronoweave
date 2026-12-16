//! Request / response DTOs shared by the server and its clients (web, Tauri
//! desktop & Android, Wear OS). JSON uses `snake_case` everywhere.
//!
//! PATCH bodies use `Option<Option<T>>` (via [`crate::double_option`]) where a
//! field may be cleared: absent = unchanged, `null` = clear.

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::models::{
    EntryKind, GoalFilter, GoalPeriod, GoalScope, PomodoroSession, Project, TagMatch, TimeEntry,
    TimerState, User,
};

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
    /// Supabase Auth (GoTrue) project clients sign in with before exchanging
    /// its access token at `POST /auth/supabase/exchange`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supabase: Option<SupabaseAuthProvider>,
}

/// Public Supabase Auth settings advertised to clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SupabaseAuthProvider {
    /// Project URL (e.g. `https://xyz.supabase.co`).
    pub url: String,
    /// Public (anon) API key used by the client SDK.
    pub anon_key: String,
    /// Google sign-in is enabled in the Supabase project.
    pub google: bool,
}

/// `POST /auth/supabase/exchange`: a Supabase access token (JWT) traded for
/// ChronoWeave tokens.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SupabaseExchangeRequest {
    pub access_token: String,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub device_kind: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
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
    /// Material icon key or a single emoji (see `models::normalize_icon`).
    #[serde(default)]
    pub icon: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TagPatch {
    pub name: Option<String>,
    #[serde(default, with = "crate::double_option")]
    pub color: Option<Option<String>>,
    /// Absent = unchanged, `null` = remove the badge.
    #[serde(default, with = "crate::double_option")]
    pub icon: Option<Option<String>>,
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

// ------------------------------------------------------------- pomodoro ----

/// `POST /pomodoro/start`. The focus block is a normal timer described by
/// `entry`; the top-level entry fields are accepted for convenience and only
/// fill what `entry` leaves out.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StartPomodoroRequest {
    /// Idempotency key: a retry with the same id returns the original block.
    #[serde(default)]
    pub block_id: Option<String>,
    pub focus_seconds: i64,
    pub short_seconds: i64,
    pub long_seconds: i64,
    /// Blocks per set before the long break (default: the current session's, else 4).
    #[serde(default)]
    pub cycles_per_long_break: Option<u32>,
    #[serde(default)]
    pub entry: Option<StartTimerRequest>,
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
    #[serde(default)]
    pub quick_activity_id: Option<Uuid>,
    #[serde(default)]
    pub exclusive: Option<bool>,
}

impl StartPomodoroRequest {
    /// The timer request for the focus entry (`entry` wins over top-level fields).
    pub fn entry_request(&self) -> StartTimerRequest {
        let mut e = self.entry.clone().unwrap_or_default();
        if e.description.is_none() {
            e.description.clone_from(&self.description);
        }
        if e.notes.is_none() {
            e.notes.clone_from(&self.notes);
        }
        if e.project_id.is_none() {
            e.project_id = self.project_id;
        }
        if e.task_id.is_none() {
            e.task_id = self.task_id;
        }
        if e.tag_ids.is_none() {
            e.tag_ids.clone_from(&self.tag_ids);
        }
        if e.quick_activity_id.is_none() {
            e.quick_activity_id = self.quick_activity_id;
        }
        if e.exclusive.is_none() {
            e.exclusive = self.exclusive;
        }
        e
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartPomodoroResponse {
    pub session: PomodoroSession,
    /// The linked focus entry (current state on an idempotent retry).
    pub started: TimeEntry,
    /// Timers stopped because the start was exclusive (empty on a retry).
    pub stopped: Vec<TimeEntry>,
}

/// `GET /pomodoro` and the break / skip / reset transitions.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PomodoroStateResponse {
    pub session: Option<PomodoroSession>,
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
    /// Combined scope (project + task + tags); when present it wins over
    /// `scope`, which storage then derives (see `Goal::normalize_scope`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<GoalFilter>,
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
    /// Replaces the combined scope (`{}` = all time). Omitted with a
    /// different `scope`: the filter is dropped; omitted with the same (or
    /// no) `scope`: the stored filter is kept (older clients).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<GoalFilter>,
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
/// Projects offered by the watch's Quick Start picker (non-archived, by name).
pub const WEAR_MAX_PROJECTS: usize = 12;
/// Tags offered by the watch's Quick Start picker (non-archived, by name).
pub const WEAR_MAX_TAGS: usize = 12;
/// Recently acknowledged `client_action_id`s echoed in every snapshot.
pub const WEAR_MAX_ACKED_IDS: usize = 20;
/// Bezel scrubbing range (± one day).
pub const WEAR_MAX_ADJUST_SECS: i64 = 86_400;
pub const WEAR_MAX_CLIENT_ACTION_ID_LEN: usize = 128;
/// `wear_caps` bit 0: the `assign`, `title` and `note` actions.
pub const WEAR_CAP_EDIT_ACTIONS: u32 = 1;
/// `wear_caps` bit 1: `offline: true` replays keep their original
/// `client_ts_ms` for up to [`WEAR_MAX_OFFLINE_AGE_MS`].
pub const WEAR_CAP_OFFLINE_REPLAY: u32 = 1 << 1;
/// Capabilities of this server, published as `wear_caps` (`3`).
pub const WEAR_CAPS: u32 = WEAR_CAP_EDIT_ACTIONS | WEAR_CAP_OFFLINE_REPLAY;
/// `title` text limit (characters).
pub const WEAR_MAX_TITLE_CHARS: usize = 80;
/// `note` text limit (characters).
pub const WEAR_MAX_NOTE_CHARS: usize = 240;
/// Oldest offline replay honoured (aligned with the 30-day receipt TTL).
pub const WEAR_MAX_OFFLINE_AGE_MS: i64 = 30 * 86_400_000;
/// Watch clocks may run slightly ahead of the server; beyond this an
/// offline timestamp is rejected as being in the future.
pub const WEAR_MAX_FUTURE_SKEW_MS: i64 = 2 * 60 * 1000;

pub use crate::wear::WearHilo;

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
    /// Badge of the timer: its quick activity's icon, else its project's.
    /// Older watches ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Classification (additive). With `revision` and `tag_ids` present an
    /// omitted `project_id` means «free»; without the whole group the scope
    /// is unknown (older servers).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_ids: Option<Vec<Uuid>>,
    /// Entry revision, the base of `if_revision` on `title` / `assign`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WearQuickActivity {
    pub id: Uuid,
    pub name: String,
    pub color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// Compact project for the watch's Quick Start picker.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WearProject {
    pub id: Uuid,
    pub name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}

/// Compact tag for the watch's Quick Start picker (`color` is always set:
/// tags without one get the default project color).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WearTag {
    pub id: Uuid,
    pub name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
    /// What counts toward the goal (`{"type":"all"}`,
    /// `{"type":"project","id":"…"}`, `tag`, `task`). Additive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<GoalScope>,
    /// Exclusive end of the current period (local midnight, epoch ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_ms: Option<i64>,
    /// Combined scope (additive, only for goals `scope` cannot describe
    /// alone: `scope` then holds the fallback). Older watches ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_ids: Option<Vec<Uuid>>,
    /// `"all"` when every tag must match; omitted for `any`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_match: Option<TagMatch>,
}

impl WearGoalSummary {
    /// Sets the additive combined-scope fields from a goal's `filter`.
    pub fn with_filter(mut self, filter: Option<&GoalFilter>) -> Self {
        if let Some(f) = filter {
            self.project_id = f.project_id;
            self.task_id = f.task_id;
            self.tag_ids = (!f.tag_ids.is_empty()).then(|| f.tag_ids.clone());
            self.tag_match = (f.tag_match == TagMatch::All).then_some(TagMatch::All);
        }
        self
    }

    /// Drops the combined-scope fields (byte budget); `scope` remains.
    pub fn strip_filter(&mut self) -> bool {
        let had = self.project_id.is_some()
            || self.task_id.is_some()
            || self.tag_ids.is_some()
            || self.tag_match.is_some();
        self.project_id = None;
        self.task_id = None;
        self.tag_ids = None;
        self.tag_match = None;
        had
    }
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
    /// Target of the active daily goal scoped to all time, if any (a daily
    /// project/tag goal never fills this field).
    #[serde(default)]
    pub daily_goal_target_ms: Option<i64>,
    pub active_timers: Vec<WearTimer>,
    pub quick_activities: Vec<WearQuickActivity>,
    #[serde(default)]
    pub goals_summary: Vec<WearGoalSummary>,
    /// Most recent `client_action_id`s the server has applied (newest first).
    #[serde(default)]
    pub acked_action_ids: Vec<String>,
    /// Resolved dark accent (`#RRGGBB`, ≥ 5:1 on black) for the active arc;
    /// Copper Ember `#FFAF91` when the user's choice cannot pass.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_dark_hex: Option<String>,
    /// The account's guided Pomodoro session, when one exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pomodoro: Option<WearPomodoro>,
    /// Non-archived projects for Quick Start (≤ [`WEAR_MAX_PROJECTS`], by
    /// name). Omitted when empty; older watches ignore it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projects: Vec<WearProject>,
    /// Non-archived tags for Quick Start (≤ [`WEAR_MAX_TAGS`], by name).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<WearTag>,
    /// Capability bits ([`WEAR_CAPS`]); absent (0) on older servers, which
    /// keeps watches on the classic actions and local drafts.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub wear_caps: u32,
    /// «El hilo del día» (see [`crate::wear`]); absent on older servers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hilo: Option<WearHilo>,
}

fn is_zero(v: &u32) -> bool {
    *v == 0
}

/// Compact Pomodoro summary for watches (`PomodoroSummary` in the bridge).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WearPomodoro {
    /// `idle | focus | short_break | long_break`.
    pub phase: crate::models::PomodoroPhase,
    pub cycle_index: u32,
    pub cycles_per_long_break: u32,
    pub focus_seconds: i64,
    pub short_seconds: i64,
    pub long_seconds: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_id: Option<Uuid>,
    pub block_id: String,
    /// When the running block or break completes (epoch ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
    /// Seconds left at `server_time_ms`.
    pub remaining_seconds: i64,
}

impl WearPomodoro {
    pub fn from_session(s: &PomodoroSession, now: DateTime<Utc>) -> Self {
        let remaining_seconds = match (s.phase, s.due_at, s.paused) {
            (crate::models::PomodoroPhase::Idle, _, _) | (_, None, _) | (_, _, true) => {
                s.remaining_seconds
            }
            (_, Some(due), false) => ((due - now).num_milliseconds().max(0) + 999) / 1000,
        };
        Self {
            phase: s.phase,
            cycle_index: s.cycle_index,
            cycles_per_long_break: s.cycles_per_long_break,
            focus_seconds: s.focus_seconds,
            short_seconds: s.short_seconds,
            long_seconds: s.long_seconds,
            entry_id: s.entry_id,
            block_id: s.block_id.clone(),
            due_at_ms: s.due_at.map(|d| d.timestamp_millis()),
            paused: s.paused,
            remaining_seconds: remaining_seconds.max(0),
        }
    }
}

// -------------------------------------------------- report attachments ----

/// Default and maximum page size of `GET /reports/attachments`.
pub const REPORT_ATTACHMENTS_DEFAULT_LIMIT: u32 = 12;
pub const REPORT_ATTACHMENTS_MAX_LIMIT: u32 = 50;

/// `GET /reports/attachments`: files of the entries a filtered report shows.
///
/// Same semantics as the Reports screen (`entriesBetween` + `filterEntries`):
/// `from`/`to` are inclusive local dates in the user's timezone, an entry
/// matches when it overlaps the range; `project_ids` (comma separated) and
/// `include_unassigned` («Sin proyecto», also accepted as `__none__` in
/// `project_ids`) restrict projects; `tag_ids` matches any of the tags.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReportAttachmentsQuery {
    pub from: Option<NaiveDate>,
    pub to: Option<NaiveDate>,
    #[serde(default)]
    pub project_ids: Option<String>,
    #[serde(default)]
    pub tag_ids: Option<String>,
    #[serde(default)]
    pub include_unassigned: Option<bool>,
    /// Opaque `next_cursor` of the previous page.
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

/// Sentinel the web uses for «Sin proyecto» in project filters.
pub const NO_PROJECT_FILTER: &str = "__none__";

/// Parsed filters of [`ReportAttachmentsQuery`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ReportAttachmentsFilter {
    pub project_ids: Vec<Uuid>,
    pub include_unassigned: bool,
    pub tag_ids: Vec<Uuid>,
}

impl ReportAttachmentsFilter {
    /// `true` when the project filter is active (any id or «Sin proyecto»).
    pub fn filters_projects(&self) -> bool {
        !self.project_ids.is_empty() || self.include_unassigned
    }

    /// Mirrors `filterEntries` in `apps/web/src/lib/analytics.ts`.
    pub fn matches(&self, e: &TimeEntry) -> bool {
        if e.deleted_at.is_some() {
            return false;
        }
        if self.filters_projects() {
            let ok = match e.project_id {
                Some(p) => self.project_ids.contains(&p),
                None => self.include_unassigned,
            };
            if !ok {
                return false;
            }
        }
        self.tag_ids.is_empty() || e.tag_ids.iter().any(|t| self.tag_ids.contains(t))
    }
}

impl ReportAttachmentsQuery {
    pub fn filter(&self) -> crate::error::CoreResult<ReportAttachmentsFilter> {
        let ids = |field: &str, raw: Option<&str>| -> crate::error::CoreResult<(Vec<Uuid>, bool)> {
            let mut out = Vec::new();
            let mut none = false;
            for part in raw
                .unwrap_or("")
                .split(',')
                .map(str::trim)
                .filter(|p| !p.is_empty())
            {
                if part == NO_PROJECT_FILTER {
                    none = true;
                    continue;
                }
                let id = Uuid::parse_str(part).map_err(|_| {
                    crate::error::CoreError::validation(field, "must be comma separated UUIDs")
                })?;
                if !out.contains(&id) {
                    out.push(id);
                }
            }
            if out.len() > 500 {
                return Err(crate::error::CoreError::validation(
                    field,
                    "at most 500 ids",
                ));
            }
            Ok((out, none))
        };
        let (project_ids, none) = ids("project_ids", self.project_ids.as_deref())?;
        let (tag_ids, _) = ids("tag_ids", self.tag_ids.as_deref())?;
        Ok(ReportAttachmentsFilter {
            project_ids,
            include_unassigned: none || self.include_unassigned.unwrap_or(false),
            tag_ids,
        })
    }

    /// Page size clamped to `1..=50` (default 12).
    pub fn page_size(&self) -> u32 {
        self.limit
            .unwrap_or(REPORT_ATTACHMENTS_DEFAULT_LIMIT)
            .clamp(1, REPORT_ATTACHMENTS_MAX_LIMIT)
    }
}

/// One file in «Evidencias / Multimedia» with a reference to its entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportAttachmentItem {
    /// Attachment id (download: `GET /attachments/{id}/content`).
    pub id: Uuid,
    pub entry_id: Uuid,
    pub entry_description: String,
    pub entry_start_at: DateTime<Utc>,
    /// `logged` or `planned`.
    pub entry_type: EntryKind,
    pub project_id: Option<Uuid>,
    pub filename: String,
    pub mime_type: String,
    pub size_bytes: i64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportAttachmentsPage {
    pub items: Vec<ReportAttachmentItem>,
    pub next_cursor: Option<String>,
}

/// Keyset cursor of [`ReportAttachmentsPage`]: `"<entry start ms>_<attachment id>"`.
pub fn encode_attachment_cursor(start_ms: i64, attachment_id: Uuid) -> String {
    format!("{start_ms}_{attachment_id}")
}

pub fn decode_attachment_cursor(cursor: &str) -> crate::error::CoreResult<(i64, Uuid)> {
    let bad = || crate::error::CoreError::validation("cursor", "invalid cursor");
    let (ms, id) = cursor.trim().split_once('_').ok_or_else(bad)?;
    Ok((
        ms.parse().map_err(|_| bad())?,
        Uuid::parse_str(id).map_err(|_| bad())?,
    ))
}

// -------------------------------------------------------- entry split ----

/// `POST /entries/{id}/split`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SplitEntryRequest {
    pub split_at: DateTime<Utc>,
}

/// The shortened original (`first`, keeps notes and files) and the new entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SplitEntryResponse {
    pub first: TimeEntry,
    pub second: TimeEntry,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WearAction {
    #[default]
    Start,
    Pause,
    Resume,
    Stop,
    /// Bezel scrubbing: add or remove worked time.
    Adjust,
    /// «Marca este momento»: appends `- 🔖 Marca a las HH:MM (+Xm)` to the
    /// running entry's notes. Needs exactly one of `entry_id` /
    /// `entry_client_ref`; the client sends no text. The validated instant
    /// is kept on the receipt (`marked_at_ms`) for `hilo.m`.
    Bookmark,
    /// Classify an entry (`wear_caps` bit 0): exactly one of `project_id`,
    /// `clear_project: true`, `add_tag_id`, `remove_tag_id`.
    Assign,
    /// Replace the entry description with `text` (≤ 80 characters).
    Title,
    /// Append `text` (≤ 240 characters) as one line of the entry notes.
    Note,
}

impl WearAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Stop => "stop",
            Self::Adjust => "adjust",
            Self::Bookmark => "bookmark",
            Self::Assign => "assign",
            Self::Title => "title",
            Self::Note => "note",
        }
    }

    /// Actions gated by `wear_caps` bit 0, which edit an existing entry.
    pub fn is_edit(self) -> bool {
        matches!(self, Self::Assign | Self::Title | Self::Note)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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
    /// `start`: start a new timer on this project (Quick Start).
    /// `assign`: move the entry to this project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    /// `start` only: start a new timer with this tag (Quick Start).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_id: Option<Uuid>,
    /// `start` only: start a new timer on this task (its project is implied;
    /// a `project_id` sent with it must match).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Uuid>,
    /// `start` only: tags of the new timer (merged with `tag_id`), e.g. a
    /// goal's combined scope launched from the watch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_ids: Option<Vec<Uuid>>,
    /// `assign` only: remove the entry's project (`true`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_project: Option<bool>,
    /// `assign` only: add this tag to the entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub add_tag_id: Option<Uuid>,
    /// `assign` only: remove this tag from the entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remove_tag_id: Option<Uuid>,
    /// `title` / `note`: the dictated or typed text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// `assign` / `title` / `note`: the entry revision the watch saw. Required
    /// for `title` and project changes on an entry addressed by `entry_id`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_revision: Option<i64>,
    /// Replay of a gesture queued offline (`wear_caps` bit 1): `client_ts_ms`
    /// is honoured up to 30 days back instead of 10 minutes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offline: Option<bool>,
}

impl WearActionRequest {
    /// `start`: the tags of the new timer (`tag_id` first, then `tag_ids`,
    /// without duplicates); `None` when neither was sent.
    pub fn start_tag_ids(&self) -> Option<Vec<Uuid>> {
        if self.tag_id.is_none() && self.tag_ids.is_none() {
            return None;
        }
        let mut out: Vec<Uuid> = Vec::new();
        for t in self.tag_id.iter().chain(self.tag_ids.iter().flatten()) {
            if !out.contains(t) {
                out.push(*t);
            }
        }
        Some(out)
    }

    /// Validates field shapes (references are resolved by storage). `start`
    /// needs no reference at all: without one it starts a free, untagged
    /// timer.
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
        if self.offline == Some(true) && self.client_ts_ms.is_none() {
            return Err(CoreError::validation(
                "client_ts_ms",
                "required for offline replays",
            ));
        }
        let single_entry = self.entry_id.is_some() != self.entry_client_ref.is_some();
        let action = self.action.as_str();
        if matches!(self.action, WearAction::Bookmark) || self.action.is_edit() {
            if !single_entry {
                return Err(CoreError::validation(
                    "entry_id",
                    format!("{action} needs exactly one of entry_id or entry_client_ref"),
                ));
            }
            for (field, set) in [
                ("quick_activity_id", self.quick_activity_id.is_some()),
                ("tag_id", self.tag_id.is_some()),
                ("adjust_delta_secs", self.adjust_delta_secs.is_some()),
                ("focus_target_secs", self.focus_target_secs.is_some()),
            ] {
                if set {
                    return Err(CoreError::validation(
                        field,
                        format!("not allowed for {action}"),
                    ));
                }
            }
        }
        // Fields that only the edit actions understand.
        let assign_fields = [
            ("clear_project", self.clear_project.is_some()),
            ("add_tag_id", self.add_tag_id.is_some()),
            ("remove_tag_id", self.remove_tag_id.is_some()),
        ];
        if self.action != WearAction::Assign {
            for (field, set) in assign_fields {
                if set {
                    return Err(CoreError::validation(
                        field,
                        format!("not allowed for {action}"),
                    ));
                }
            }
        }
        if !matches!(self.action, WearAction::Title | WearAction::Note) && self.text.is_some() {
            return Err(CoreError::validation(
                "text",
                format!("not allowed for {action}"),
            ));
        }
        if !self.action.is_edit() && self.if_revision.is_some() {
            return Err(CoreError::validation(
                "if_revision",
                format!("not allowed for {action}"),
            ));
        }
        if !matches!(self.action, WearAction::Start | WearAction::Assign)
            && self.project_id.is_some()
        {
            return Err(CoreError::validation(
                "project_id",
                format!("not allowed for {action}"),
            ));
        }
        if self.action != WearAction::Start {
            for (field, set) in [
                ("task_id", self.task_id.is_some()),
                ("tag_ids", self.tag_ids.is_some()),
            ] {
                if set {
                    return Err(CoreError::validation(
                        field,
                        format!("not allowed for {action}"),
                    ));
                }
            }
        }
        if let Some(tags) = &self.tag_ids
            && tags.len() > crate::models::MAX_TAGS_PER_ENTRY
        {
            return Err(CoreError::validation(
                "tag_ids",
                format!("at most {} tags", crate::models::MAX_TAGS_PER_ENTRY),
            ));
        }
        if self.action.is_edit() && self.client_action_id.is_none() {
            return Err(CoreError::validation(
                "client_action_id",
                format!("{action} needs a stable client_action_id"),
            ));
        }
        if self.action.is_edit() && self.client_ts_ms.is_none() {
            return Err(CoreError::validation(
                "client_ts_ms",
                format!("{action} needs client_ts_ms"),
            ));
        }
        if let Some(r) = self.if_revision
            && r < 0
        {
            return Err(CoreError::validation("if_revision", "must not be negative"));
        }
        // A remote entry (addressed by server id) needs the revision the
        // watch saw before its title or project can change.
        let remote = self.entry_id.is_some();
        match self.action {
            WearAction::Assign => {
                let n = [
                    self.project_id.is_some(),
                    self.clear_project == Some(true),
                    self.add_tag_id.is_some(),
                    self.remove_tag_id.is_some(),
                ]
                .iter()
                .filter(|b| **b)
                .count();
                if n != 1 || self.clear_project == Some(false) {
                    return Err(CoreError::validation(
                        "assign",
                        "needs exactly one of project_id, clear_project: true, add_tag_id or remove_tag_id",
                    ));
                }
                let moves_project = self.project_id.is_some() || self.clear_project.is_some();
                if remote && moves_project && self.if_revision.is_none() {
                    return Err(CoreError::validation(
                        "if_revision",
                        "required to change the project of an entry addressed by entry_id",
                    ));
                }
            }
            WearAction::Title | WearAction::Note => {
                let max = if self.action == WearAction::Title {
                    WEAR_MAX_TITLE_CHARS
                } else {
                    WEAR_MAX_NOTE_CHARS
                };
                let text = self.text.as_deref().unwrap_or("").trim();
                if text.is_empty() {
                    return Err(CoreError::validation("text", "must not be empty"));
                }
                if text.chars().count() > max {
                    return Err(CoreError::validation(
                        "text",
                        format!("must be at most {max} characters"),
                    ));
                }
                if text.chars().any(char::is_control) {
                    return Err(CoreError::validation(
                        "text",
                        "must be a single line without control characters",
                    ));
                }
                if self.action == WearAction::Title && remote && self.if_revision.is_none() {
                    return Err(CoreError::validation(
                        "if_revision",
                        "required to retitle an entry addressed by entry_id",
                    ));
                }
            }
            WearAction::Adjust => match self.adjust_delta_secs {
                Some(d)
                    if d != 0 && (-WEAR_MAX_ADJUST_SECS..=WEAR_MAX_ADJUST_SECS).contains(&d) => {}
                _ => {
                    return Err(CoreError::validation(
                        "adjust_delta_secs",
                        "must be a non-zero number of seconds within ±86400",
                    ));
                }
            },
            _ => {}
        }
        Ok(())
    }

    /// The trimmed `text` of `title` / `note`.
    pub fn clean_text(&self) -> Option<&str> {
        self.text.as_deref().map(str::trim)
    }

    /// Effective time of the gesture: offline replays (`offline: true`)
    /// keep their original `client_ts_ms` for up to 30 days and are rejected
    /// when older or in the future; live taps use [`wear_action_time`].
    pub fn action_time(&self, now: DateTime<Utc>) -> crate::error::CoreResult<DateTime<Utc>> {
        match (self.offline, self.client_ts_ms) {
            (Some(true), Some(ts)) => wear_offline_action_time(ts, now),
            (Some(true), None) => Err(crate::error::CoreError::validation(
                "client_ts_ms",
                "required for offline replays",
            )),
            _ => Ok(wear_action_time(self.client_ts_ms, now)),
        }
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

/// Time of an offline replay (`wear_caps` bit 1): `client_ts_ms` itself when
/// it is at most 30 days old; up to 2 minutes ahead (watch clock skew) is
/// clamped to `now`, anything later is rejected.
pub fn wear_offline_action_time(
    client_ts_ms: i64,
    now: DateTime<Utc>,
) -> crate::error::CoreResult<DateTime<Utc>> {
    use crate::error::CoreError;
    let now_ms = now.timestamp_millis();
    if client_ts_ms > now_ms.saturating_add(WEAR_MAX_FUTURE_SKEW_MS) {
        return Err(CoreError::validation(
            "client_ts_ms",
            "offline gesture is in the future",
        ));
    }
    if now_ms.saturating_sub(client_ts_ms) > WEAR_MAX_OFFLINE_AGE_MS {
        return Err(CoreError::validation(
            "client_ts_ms",
            "offline gesture is older than 30 days",
        ));
    }
    Ok(DateTime::from_timestamp_millis(client_ts_ms.min(now_ms)).unwrap_or(now))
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
        assert!(s.projects.is_empty() && s.tags.is_empty());
        // Empty catalogs are omitted from the wire.
        let v = serde_json::to_value(&s).unwrap();
        assert!(v.get("projects").is_none() && v.get("tags").is_none());
        // Quick Start: a bare `start` and a project/tag start are valid.
        for body in [
            r#"{"action":"start"}"#,
            r#"{"action":"start","project_id":"00000000-0000-0000-0000-000000000001"}"#,
            r#"{"action":"start","tag_id":"00000000-0000-0000-0000-000000000002"}"#,
        ] {
            let r: WearActionRequest = serde_json::from_str(body).unwrap();
            r.validate().unwrap();
        }
        // Bookmark: exactly one reference, nothing else.
        let r: WearActionRequest = serde_json::from_str(
            r#"{"action":"bookmark","entry_client_ref":"start-42","client_action_id":"mark-73","client_ts_ms":1797424920000}"#,
        )
        .unwrap();
        assert_eq!(r.action, WearAction::Bookmark);
        r.validate().unwrap();
        let r: WearActionRequest = serde_json::from_str(
            r#"{"action":"bookmark","entry_id":"00000000-0000-0000-0000-000000000001"}"#,
        )
        .unwrap();
        r.validate().unwrap();
        for body in [
            r#"{"action":"bookmark"}"#,
            r#"{"action":"bookmark","entry_id":"00000000-0000-0000-0000-000000000001","entry_client_ref":"s"}"#,
            r#"{"action":"bookmark","entry_client_ref":"s","adjust_delta_secs":60}"#,
            r#"{"action":"bookmark","entry_client_ref":"s","project_id":"00000000-0000-0000-0000-000000000001"}"#,
            r#"{"action":"bookmark","entry_client_ref":"s","tag_id":"00000000-0000-0000-0000-000000000001"}"#,
            r#"{"action":"bookmark","entry_client_ref":"s","quick_activity_id":"00000000-0000-0000-0000-000000000001"}"#,
        ] {
            let r: WearActionRequest = serde_json::from_str(body).unwrap();
            assert!(r.validate().is_err(), "{body}");
        }
        let r: WearActionRequest = serde_json::from_str(r#"{"action":"start"}"#).unwrap();
        let v = serde_json::to_value(&r).unwrap();
        assert!(v.get("project_id").is_none() && v.get("tag_id").is_none());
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

    /// The four independent bodies of the spec («Acciones»), each < 1024 B.
    const SPEC_EDIT_ACTIONS: [&str; 4] = [
        r#"{"action":"assign","client_action_id":"a1","client_ts_ms":1797426000000,"entry_client_ref":"s1","project_id":"11111111-1111-4111-8111-111111111111"}"#,
        r#"{"action":"assign","client_action_id":"a2","client_ts_ms":1797426010000,"entry_client_ref":"s1","add_tag_id":"22222222-2222-4222-8222-222222222222"}"#,
        r#"{"action":"title","client_action_id":"a3","client_ts_ms":1797426020000,"entry_client_ref":"s1","text":"Revisión de planos"}"#,
        r#"{"action":"note","client_action_id":"a4","client_ts_ms":1797426030000,"entry_client_ref":"s1","text":"Falta la medida del patio."}"#,
    ];

    #[test]
    fn canonical_edit_actions_validate_and_round_trip() {
        for body in SPEC_EDIT_ACTIONS {
            assert!(body.len() < 1024);
            let r: WearActionRequest = serde_json::from_str(body).unwrap();
            assert!(r.action.is_edit());
            r.validate().unwrap();
            // Re-serialization carries every field the watch sent.
            let back: WearActionRequest =
                serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap();
            assert_eq!(
                serde_json::to_value(&back).unwrap(),
                serde_json::to_value(&r).unwrap()
            );
        }
        let caps: Vec<u32> = vec![WEAR_CAP_EDIT_ACTIONS, WEAR_CAP_OFFLINE_REPLAY, WEAR_CAPS];
        assert_eq!(caps, vec![1, 2, 3]);
    }

    #[test]
    fn edit_actions_reject_ambiguous_or_oversized_bodies() {
        let base = r#""client_action_id":"x1","client_ts_ms":1"#;
        let ok = |body: String| {
            let r: WearActionRequest = serde_json::from_str(&body).unwrap();
            r.validate()
        };
        let p = "11111111-1111-4111-8111-111111111111";
        let id = "33333333-3333-4333-8333-333333333333";
        // Exactly one assign operation.
        for extra in [
            String::new(),
            format!(r#","project_id":"{p}","add_tag_id":"{p}""#),
            format!(r#","clear_project":true,"remove_tag_id":"{p}""#),
            r#","clear_project":false"#.to_string(),
            format!(r#","project_id":"{p}","clear_project":true"#),
        ] {
            assert!(
                ok(format!(
                    r#"{{"action":"assign","entry_client_ref":"s1",{base}{extra}}}"#
                ))
                .is_err(),
                "{extra}"
            );
        }
        ok(format!(
            r#"{{"action":"assign","entry_client_ref":"s1",{base},"clear_project":true}}"#
        ))
        .unwrap();
        ok(format!(
            r#"{{"action":"assign","entry_client_ref":"s1",{base},"remove_tag_id":"{p}"}}"#
        ))
        .unwrap();
        // Remote entries need if_revision for project and title changes,
        // not for tags or notes.
        assert!(
            ok(format!(
                r#"{{"action":"assign","entry_id":"{id}",{base},"project_id":"{p}"}}"#
            ))
            .is_err()
        );
        assert!(
            ok(format!(
                r#"{{"action":"assign","entry_id":"{id}",{base},"clear_project":true}}"#
            ))
            .is_err()
        );
        ok(format!(
            r#"{{"action":"assign","entry_id":"{id}",{base},"project_id":"{p}","if_revision":4}}"#
        ))
        .unwrap();
        ok(format!(
            r#"{{"action":"assign","entry_id":"{id}",{base},"add_tag_id":"{p}"}}"#
        ))
        .unwrap();
        assert!(
            ok(format!(
                r#"{{"action":"title","entry_id":"{id}",{base},"text":"Plano"}}"#
            ))
            .is_err()
        );
        ok(format!(
            r#"{{"action":"title","entry_id":"{id}",{base},"text":"Plano","if_revision":0}}"#
        ))
        .unwrap();
        ok(format!(
            r#"{{"action":"note","entry_id":"{id}",{base},"text":"Plano"}}"#
        ))
        .unwrap();
        // Text limits (characters, not bytes), emptiness and single line.
        let t80 = "ñ".repeat(80);
        ok(format!(
            r#"{{"action":"title","entry_client_ref":"s1",{base},"text":"{t80}"}}"#
        ))
        .unwrap();
        assert!(
            ok(format!(
                r#"{{"action":"title","entry_client_ref":"s1",{base},"text":"{t80}x"}}"#
            ))
            .is_err()
        );
        let n240 = "🙂".repeat(240);
        ok(format!(
            r#"{{"action":"note","entry_client_ref":"s1",{base},"text":"{n240}"}}"#
        ))
        .unwrap();
        assert!(
            ok(format!(
                r#"{{"action":"note","entry_client_ref":"s1",{base},"text":"{n240}x"}}"#
            ))
            .is_err()
        );
        for bad in [r#""""#, r#""   ""#, r#""a\nb""#] {
            assert!(
                ok(format!(
                    r#"{{"action":"note","entry_client_ref":"s1",{base},"text":{bad}}}"#
                ))
                .is_err(),
                "{bad}"
            );
        }
        // Both or no references; missing id or time; stray fields.
        assert!(ok(format!(r#"{{"action":"note",{base},"text":"a"}}"#)).is_err());
        assert!(
            ok(format!(
                r#"{{"action":"note","entry_id":"{id}","entry_client_ref":"s1",{base},"text":"a"}}"#
            ))
            .is_err()
        );
        assert!(
            ok(r#"{"action":"note","entry_client_ref":"s1","client_ts_ms":1,"text":"a"}"#.into())
                .is_err()
        );
        assert!(
            ok(
                r#"{"action":"note","entry_client_ref":"s1","client_action_id":"x","text":"a"}"#
                    .into()
            )
            .is_err()
        );
        assert!(
            ok(format!(
                r#"{{"action":"pause","entry_client_ref":"s1",{base},"text":"a"}}"#
            ))
            .is_err()
        );
        assert!(
            ok(format!(
                r#"{{"action":"stop","entry_client_ref":"s1",{base},"if_revision":1}}"#
            ))
            .is_err()
        );
        assert!(ok(format!(r#"{{"action":"start",{base},"add_tag_id":"{p}"}}"#)).is_err());
        assert!(ok(format!(r#"{{"action":"note","entry_client_ref":"s1",{base},"text":"a","project_id":"{p}"}}"#)).is_err());
        assert!(
            ok(format!(
                r#"{{"action":"title","entry_client_ref":"s1",{base},"text":"a","if_revision":-1}}"#
            ))
            .is_err()
        );
        // Offline replays need their original time.
        assert!(ok(r#"{"action":"start","offline":true}"#.into()).is_err());
        ok(r#"{"action":"start","offline":true,"client_ts_ms":5}"#.into()).unwrap();
        // Quick Start keeps project + tag together.
        let r: WearActionRequest = serde_json::from_str(&format!(
            r#"{{"action":"start","project_id":"{p}","tag_id":"{id}"}}"#
        ))
        .unwrap();
        r.validate().unwrap();
        assert!(r.project_id.is_some() && r.tag_id.is_some());
    }

    #[test]
    fn offline_replays_keep_their_time_for_thirty_days() {
        let now = DateTime::from_timestamp_millis(10_000_000_000).unwrap();
        let now_ms = now.timestamp_millis();
        let two_hours = now_ms - 2 * 3_600_000;
        let req = |offline: Option<bool>, ts: i64| WearActionRequest {
            offline,
            client_ts_ms: Some(ts),
            ..serde_json::from_str(r#"{"action":"start"}"#).unwrap()
        };
        // Classic window: a 2 h old tap collapses to now; offline keeps it.
        assert_eq!(req(None, two_hours).action_time(now).unwrap(), now);
        assert_eq!(
            req(Some(true), two_hours)
                .action_time(now)
                .unwrap()
                .timestamp_millis(),
            two_hours
        );
        let month = now_ms - WEAR_MAX_OFFLINE_AGE_MS;
        assert_eq!(
            req(Some(true), month)
                .action_time(now)
                .unwrap()
                .timestamp_millis(),
            month
        );
        assert!(req(Some(true), month - 1).action_time(now).is_err());
        // Slight watch skew clamps to now; the real future is rejected.
        assert_eq!(
            req(Some(true), now_ms + 60_000).action_time(now).unwrap(),
            now
        );
        assert!(
            req(Some(true), now_ms + WEAR_MAX_FUTURE_SKEW_MS + 1)
                .action_time(now)
                .is_err()
        );
        assert_eq!(req(Some(false), two_hours).action_time(now).unwrap(), now);
    }

    #[test]
    fn flagship_snapshot_fields_are_additive() {
        let id = Uuid::from_u128(7);
        let timer = WearTimer {
            entry_id: id,
            id,
            name: "Diseño".into(),
            title: "Diseño".into(),
            color: "#FFAF91".into(),
            state: TimerState::Running,
            elapsed_ms: 1,
            accumulated_ms: 0,
            running_since_ms: Some(1),
            quick_activity_id: None,
            client_ref: None,
            icon: None,
            project_id: None,
            tag_ids: Some(Vec::new()),
            revision: Some(3),
        };
        let v = serde_json::to_value(&timer).unwrap();
        // Free timer: project omitted, empty tag list and revision present.
        assert!(v.get("project_id").is_none());
        assert_eq!(v["tag_ids"], serde_json::json!([]));
        assert_eq!(v["revision"], 3);
        let goal = WearGoalSummary {
            id,
            name: "Tesis".into(),
            actual_ms: 1,
            target_ms: 2,
            pacing: crate::models::PacingStatus::OnTrack,
            period: Some("day".into()),
            scope: Some(GoalScope::Project(id)),
            until_ms: Some(86_400_000),
            project_id: None,
            task_id: None,
            tag_ids: None,
            tag_match: None,
        };
        let v = serde_json::to_value(&goal).unwrap();
        assert_eq!(
            v["scope"],
            serde_json::json!({"type": "project", "id": "00000000-0000-0000-0000-000000000007"})
        );
        assert_eq!(v["until_ms"], 86_400_000);
        let all = serde_json::to_value(GoalScope::All).unwrap();
        assert_eq!(all, serde_json::json!({"type": "all"}));
        // Legacy timers and goals (no new fields) still parse.
        let t: WearTimer = serde_json::from_str(
            r##"{"entry_id":"00000000-0000-0000-0000-000000000007","id":"00000000-0000-0000-0000-000000000007","name":"a","title":"a","color":"#000000","state":"paused","accumulated_ms":0}"##,
        )
        .unwrap();
        assert!(t.tag_ids.is_none() && t.revision.is_none() && t.project_id.is_none());
        let s: WearSnapshot = serde_json::from_str(
            r#"{"server_time_ms":1,"today_total_ms":0,"active_timers":[],"quick_activities":[],"wear_caps":3,"hilo":{"d":0,"z":"UTC","n":1440,"p":[],"b":[],"m":[],"cut":0}}"#,
        )
        .unwrap();
        assert_eq!(s.wear_caps, 3);
        assert_eq!(s.hilo.as_ref().unwrap().n, 1440);
        let mut s = s;
        s.wear_caps = 0;
        s.hilo = None;
        let v = serde_json::to_value(&s).unwrap();
        assert!(v.get("wear_caps").is_none() && v.get("hilo").is_none());
    }

    #[test]
    fn wear_start_accepts_task_and_tags_and_goal_summary_is_additive() {
        let (t, a, b) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        let req: WearActionRequest = serde_json::from_value(serde_json::json!({
            "action": "start", "task_id": t, "tag_id": b, "tag_ids": [a, b]
        }))
        .unwrap();
        req.validate().unwrap();
        assert_eq!(req.start_tag_ids(), Some(vec![b, a]));
        assert_eq!(WearActionRequest::default().start_tag_ids(), None);
        for action in ["pause", "stop"] {
            let bad: WearActionRequest = serde_json::from_value(serde_json::json!({
                "action": action, "entry_id": t, "task_id": t
            }))
            .unwrap();
            assert!(bad.validate().is_err(), "{action}");
        }
        let too_many: WearActionRequest = serde_json::from_value(serde_json::json!({
            "action": "start",
            "tag_ids": (0..=crate::models::MAX_TAGS_PER_ENTRY as u128)
                .map(Uuid::from_u128)
                .collect::<Vec<_>>()
        }))
        .unwrap();
        assert!(too_many.validate().is_err());

        let base = WearGoalSummary {
            id: t,
            name: "G".into(),
            actual_ms: 0,
            target_ms: 1,
            pacing: crate::models::PacingStatus::Behind,
            period: None,
            scope: Some(GoalScope::Tag(a)),
            until_ms: None,
            project_id: None,
            task_id: None,
            tag_ids: None,
            tag_match: None,
        };
        let plain = serde_json::to_value(base.clone().with_filter(None)).unwrap();
        for key in ["project_id", "task_id", "tag_ids", "tag_match"] {
            assert!(plain.get(key).is_none(), "{key}");
        }
        let f = GoalFilter {
            tag_ids: vec![a, b],
            tag_match: TagMatch::All,
            ..Default::default()
        };
        let mut combined = base.with_filter(Some(&f));
        let v = serde_json::to_value(&combined).unwrap();
        assert_eq!(v["tag_ids"], serde_json::json!([a, b]));
        assert_eq!(v["tag_match"], "all");
        assert!(v.get("project_id").is_none());
        assert!(combined.strip_filter());
        assert!(!combined.strip_filter());
        assert_eq!(combined.scope, Some(GoalScope::Tag(a)));
    }
}
