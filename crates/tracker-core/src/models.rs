//! Domain entities, validation rules and the multi-segment timer state machine.
//!
//! All timestamps are UTC (`DateTime<Utc>`); local-time concerns live in
//! [`crate::time`] and [`crate::analytics`]. There are intentionally no
//! billing / money fields: the product is about hours, focus and goals.

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::attachments::AttachmentMeta;
use crate::error::{CoreError, CoreResult};

pub const MAX_NAME_LEN: usize = 200;
pub const MAX_DESCRIPTION_LEN: usize = 10_000;
pub const MAX_NOTES_LEN: usize = 100_000;
pub const MAX_TAGS_PER_ENTRY: usize = 100;
pub const MAX_ICON_LEN: usize = 32;
/// Upper bound for a goal target (one leap year of seconds).
pub const MAX_GOAL_TARGET_SECONDS: i64 = 366 * 86_400;
/// Copper Ember (`DESIGN.md` project swatch #1).
pub const DEFAULT_PROJECT_COLOR: &str = "#943B20";
/// Default workspace name (the UI ships in Spanish).
pub const DEFAULT_WORKSPACE_NAME: &str = "Mi espacio";

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/// Trims and validates a display name (non-empty, <= 200 chars, no control chars).
pub fn validate_name(field: &str, name: &str) -> CoreResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::validation(field, "must not be empty"));
    }
    if trimmed.chars().count() > MAX_NAME_LEN {
        return Err(CoreError::validation(
            field,
            format!("must be at most {MAX_NAME_LEN} characters"),
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(CoreError::validation(
            field,
            "must not contain control characters",
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates a `#RRGGBB` hex color and normalises it to upper case.
pub fn normalize_hex_color(field: &str, color: &str) -> CoreResult<String> {
    let c = color.trim();
    let ok = c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|ch| ch.is_ascii_hexdigit());
    if !ok {
        return Err(CoreError::validation(
            field,
            "must be a hex color like #A1B2C3",
        ));
    }
    Ok(c.to_ascii_uppercase())
}

/// `true` for a Material icon key such as `bolt`, `code` or `menu_book`
/// (`^[a-z0-9_]{1,32}$`).
pub fn is_material_icon_key(icon: &str) -> bool {
    !icon.is_empty()
        && icon.len() <= MAX_ICON_LEN
        && icon
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Code points that make a grapheme an emoji (pictographs, symbols, regional
/// indicators, keycaps). Deliberately broad: the grapheme rule does the
/// heavy lifting, this only rejects plain letters, digits and punctuation.
fn is_emoji_code_point(c: char) -> bool {
    matches!(
        c as u32,
        0x00A9 | 0x00AE | 0x203C | 0x2049 | 0x2122 | 0x2139 | 0x20E3 | 0x3030 | 0x303D
            | 0x3297 | 0x3299
            | 0x2190..=0x21FF
            | 0x2300..=0x23FF
            | 0x24C2
            | 0x25A0..=0x25FF
            | 0x2600..=0x27BF
            | 0x2934..=0x2935
            | 0x2B00..=0x2BFF
            | 0x1F000..=0x1FAFF
    )
}

/// `true` when `icon` is exactly one extended grapheme cluster that is an
/// emoji: accepts ZWJ sequences (👩🏽‍💻), flags (🇩🇴), keycaps (1️⃣) and
/// variation selectors (❤️); rejects two emojis, words and control chars.
pub fn is_single_emoji(icon: &str) -> bool {
    use unicode_segmentation::UnicodeSegmentation;
    if icon.is_empty()
        || icon.chars().count() > MAX_ICON_LEN
        || icon.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let mut graphemes = icon.graphemes(true);
    graphemes.next().is_some()
        && graphemes.next().is_none()
        && icon.chars().any(is_emoji_code_point)
}

/// Validates a badge for a project, tag or quick activity: a Material icon
/// key (`bolt`, `menu_book`) or a single emoji grapheme (`👩🏽‍💻`, `🇩🇴`,
/// `❤️`). Blank means none. Used for every value a client sends.
pub fn normalize_icon(field: &str, icon: Option<&str>) -> CoreResult<Option<String>> {
    let Some(icon) = icon else { return Ok(None) };
    let icon = icon.trim();
    if icon.is_empty() {
        return Ok(None);
    }
    if is_material_icon_key(icon) || is_single_emoji(icon) {
        return Ok(Some(icon.to_string()));
    }
    Err(CoreError::validation(
        field,
        "must be a Material icon key (e.g. \"bolt\") or a single emoji",
    ))
}

/// Icon carried by a sync push (or any full-record write from a client): a
/// value identical to the stored one keeps the lenient legacy rules (older
/// builds accepted any short token, so re-pushing an unchanged record never
/// fails); any new or changed value must pass [`normalize_icon`].
pub fn normalize_synced_icon(
    field: &str,
    incoming: Option<&str>,
    existing: Option<&str>,
) -> CoreResult<Option<String>> {
    fn trimmed(v: Option<&str>) -> Option<&str> {
        v.map(str::trim).filter(|v| !v.is_empty())
    }
    let incoming_t = trimmed(incoming);
    if incoming_t.is_some() && incoming_t == trimmed(existing) {
        normalize_stored_icon(field, incoming)
    } else {
        normalize_icon(field, incoming)
    }
}

/// Lenient check for icons already stored (older builds accepted any short
/// token): editing other fields of a record never invalidates its icon.
/// New values go through [`normalize_icon`] first.
pub fn normalize_stored_icon(field: &str, icon: Option<&str>) -> CoreResult<Option<String>> {
    let Some(icon) = icon else { return Ok(None) };
    let icon = icon.trim();
    if icon.is_empty() {
        return Ok(None);
    }
    if icon.chars().count() > MAX_ICON_LEN {
        return Err(CoreError::validation(
            field,
            format!("must be at most {MAX_ICON_LEN} characters"),
        ));
    }
    if icon.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(CoreError::validation(
            field,
            "must not contain whitespace or control characters",
        ));
    }
    Ok(Some(icon.to_string()))
}

fn validate_tag_ids(field: &str, tag_ids: &[Uuid]) -> CoreResult<()> {
    if tag_ids.len() > MAX_TAGS_PER_ENTRY {
        return Err(CoreError::validation(
            field,
            format!("at most {MAX_TAGS_PER_ENTRY} tags"),
        ));
    }
    let mut seen = std::collections::HashSet::with_capacity(tag_ids.len());
    if !tag_ids.iter().all(|t| seen.insert(*t)) {
        return Err(CoreError::validation(field, "must not contain duplicates"));
    }
    Ok(())
}

fn validate_len(field: &str, value: &str, max: usize) -> CoreResult<()> {
    if value.chars().count() > max {
        return Err(CoreError::validation(
            field,
            format!("must be at most {max} characters"),
        ));
    }
    Ok(())
}

/// Validates an IANA timezone name.
pub fn validate_timezone(tz: &str) -> CoreResult<chrono_tz::Tz> {
    tz.parse::<chrono_tz::Tz>()
        .map_err(|_| CoreError::validation("timezone", format!("unknown IANA timezone '{tz}'")))
}

// ---------------------------------------------------------------------------
// Users & catalog
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthProvider {
    Email,
    Google,
    Both,
}

impl AuthProvider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Email => "email",
            Self::Google => "google",
            Self::Both => "both",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "email" => Some(Self::Email),
            "google" => Some(Self::Google),
            "both" => Some(Self::Both),
            _ => None,
        }
    }
    /// Provider set after additionally linking `other`.
    pub fn with(self, other: AuthProvider) -> Self {
        if self == other { self } else { Self::Both }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct User {
    pub id: Uuid,
    pub email: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub auth_provider: AuthProvider,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Server administrator (manages accounts; never sees their content).
    #[serde(default)]
    pub is_admin: bool,
    /// A local password is set (Google-only accounts have none and cannot
    /// unlink Google until they set one).
    #[serde(default)]
    pub has_password: bool,
    /// Set after an administrator reset the password: the client should ask
    /// for a new one. Cleared by `POST /account/password`.
    #[serde(default)]
    pub must_change_password: bool,
    #[serde(default)]
    pub disabled_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub last_active_at: Option<DateTime<Utc>>,
}

/// Longest accepted display name.
pub const MAX_DISPLAY_NAME_LEN: usize = 120;

/// Trims and validates a display name (non-empty, at most
/// [`MAX_DISPLAY_NAME_LEN`] characters, no control characters).
pub fn validate_display_name(name: &str) -> CoreResult<String> {
    let name = validate_name("display_name", name)?;
    if name.chars().count() > MAX_DISPLAY_NAME_LEN {
        return Err(CoreError::validation(
            "display_name",
            format!("must be at most {MAX_DISPLAY_NAME_LEN} characters"),
        ));
    }
    Ok(name)
}

/// Normalises and lightly validates an email address (lower-cased, trimmed).
pub fn normalize_email(email: &str) -> CoreResult<String> {
    let e = email.trim().to_lowercase();
    let valid = e.len() <= 254
        && e.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && domain.contains('.')
                && !domain.starts_with('.')
                && !domain.ends_with('.')
        })
        && !e.chars().any(|c| c.is_whitespace() || c.is_control());
    if !valid {
        return Err(CoreError::validation(
            "email",
            "must be a valid email address",
        ));
    }
    Ok(e)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Client {
    pub id: Uuid,
    /// Owner. Optional in backups: storage always overwrites it with the
    /// authenticated user.
    #[serde(default)]
    pub user_id: Uuid,
    pub name: String,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
}

impl Client {
    pub fn validate(&mut self) -> CoreResult<()> {
        self.name = validate_name("name", &self.name)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Project {
    pub id: Uuid,
    /// Owner. Optional in backups: storage always overwrites it with the
    /// authenticated user.
    #[serde(default)]
    pub user_id: Uuid,
    #[serde(default)]
    pub client_id: Option<Uuid>,
    pub name: String,
    #[serde(default = "default_project_color")]
    pub color: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
}

fn default_project_color() -> String {
    DEFAULT_PROJECT_COLOR.to_string()
}

impl Project {
    pub fn validate(&mut self) -> CoreResult<()> {
        self.name = validate_name("name", &self.name)?;
        self.color = normalize_hex_color("color", &self.color)?;
        self.icon = normalize_stored_icon("icon", self.icon.as_deref())?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Task {
    pub id: Uuid,
    /// Owner. Optional in backups: storage always overwrites it with the
    /// authenticated user.
    #[serde(default)]
    pub user_id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
}

impl Task {
    pub fn validate(&mut self) -> CoreResult<()> {
        self.name = validate_name("name", &self.name)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tag {
    pub id: Uuid,
    /// Owner. Optional in backups: storage always overwrites it with the
    /// authenticated user.
    #[serde(default)]
    pub user_id: Uuid,
    pub name: String,
    #[serde(default)]
    pub color: Option<String>,
    /// Optional badge: Material icon key or a single emoji (older JSON has none).
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
}

impl Tag {
    pub fn validate(&mut self) -> CoreResult<()> {
        self.name = validate_name("name", &self.name)?;
        self.color = self
            .color
            .as_deref()
            .map(|c| normalize_hex_color("color", c))
            .transpose()?;
        self.icon = normalize_stored_icon("icon", self.icon.as_deref())?;
        Ok(())
    }
}

/// A one-tap activity button (desktop, mobile and Wear OS): starts a timer
/// pre-filled with description / project / task / tags.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuickActivity {
    pub id: Uuid,
    /// Owner. Optional in backups: storage always overwrites it with the
    /// authenticated user.
    #[serde(default)]
    pub user_id: Uuid,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub task_id: Option<Uuid>,
    #[serde(default)]
    pub tag_ids: Vec<Uuid>,
    #[serde(default = "default_project_color")]
    pub color: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub pinned_to_wear: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
}

impl QuickActivity {
    pub fn validate(&mut self) -> CoreResult<()> {
        self.name = validate_name("name", &self.name)?;
        validate_len("description", &self.description, MAX_DESCRIPTION_LEN)?;
        self.color = normalize_hex_color("color", &self.color)?;
        self.icon = normalize_stored_icon("icon", self.icon.as_deref())?;
        validate_tag_ids("tag_ids", &self.tag_ids)?;
        if self.task_id.is_some() && self.project_id.is_none() {
            return Err(CoreError::validation(
                "project_id",
                "a task requires its project",
            ));
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Time entries & the timer state machine
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    #[default]
    Logged,
    Planned,
}

impl EntryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Logged => "logged",
            Self::Planned => "planned",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimerState {
    Running,
    Paused,
    Completed,
}

impl TimerState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Paused => "paused",
            Self::Completed => "completed",
        }
    }
    pub fn is_active(self) -> bool {
        !matches!(self, Self::Completed)
    }
}

/// One contiguous stretch of work. Pauses are the gaps between segments.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimerSegment {
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
}

impl TimerSegment {
    pub fn closed(started_at: DateTime<Utc>, ended_at: DateTime<Utc>) -> Self {
        Self {
            started_at,
            ended_at: Some(ended_at),
        }
    }
    pub fn open(started_at: DateTime<Utc>) -> Self {
        Self {
            started_at,
            ended_at: None,
        }
    }
    /// Duration in milliseconds, using `now` for an open segment. Never negative.
    pub fn duration_ms(&self, now: DateTime<Utc>) -> i64 {
        (self.ended_at.unwrap_or(now) - self.started_at)
            .num_milliseconds()
            .max(0)
    }
}

/// A logged or planned block of time. Supports multiple concurrent timers,
/// each of which can be paused/resumed any number of times.
///
/// Invariants (enforced by [`TimeEntry::validate`]):
/// * `segments` is non-empty, chronologically ordered and non-overlapping;
/// * `Running`: only the last segment is open (`ended_at == None`), `end_time == None`;
/// * `Paused`: every segment closed, `end_time == None`;
/// * `Completed`: every segment closed, `end_time == Some(last segment end)`;
/// * `start_time == segments[0].started_at`; planned entries are always `Completed`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TimeEntry {
    pub id: Uuid,
    /// Owner. Optional in backups: storage always overwrites it with the
    /// authenticated user.
    #[serde(default)]
    pub user_id: Uuid,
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
    pub state: TimerState,
    pub segments: Vec<TimerSegment>,
    pub start_time: DateTime<Utc>,
    #[serde(default)]
    pub end_time: Option<DateTime<Utc>>,
    #[serde(default)]
    pub revision: i64,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub attachments: Vec<AttachmentMeta>,
}

/// Descriptive fields used when creating an entry or starting a timer.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EntryFields {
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
}

impl TimeEntry {
    fn base(id: Uuid, user_id: Uuid, fields: EntryFields, now: DateTime<Utc>) -> Self {
        Self {
            id,
            user_id,
            description: fields.description,
            notes: fields.notes,
            project_id: fields.project_id,
            task_id: fields.task_id,
            tag_ids: fields.tag_ids,
            quick_activity_id: fields.quick_activity_id,
            kind: EntryKind::Logged,
            state: TimerState::Completed,
            segments: Vec::new(),
            start_time: now,
            end_time: None,
            revision: 1,
            deleted_at: None,
            created_at: now,
            updated_at: now,
            attachments: Vec::new(),
        }
    }

    /// A new running timer started at `started_at`.
    pub fn start_running(
        id: Uuid,
        user_id: Uuid,
        fields: EntryFields,
        started_at: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Self {
        let mut e = Self::base(id, user_id, fields, now);
        e.state = TimerState::Running;
        e.segments = vec![TimerSegment::open(started_at)];
        e.start_time = started_at;
        e
    }

    /// A completed (manual) logged or planned entry spanning `start..end`.
    pub fn completed(
        id: Uuid,
        user_id: Uuid,
        fields: EntryFields,
        kind: EntryKind,
        start: DateTime<Utc>,
        end: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> CoreResult<Self> {
        if end <= start {
            return Err(CoreError::validation("end_time", "end must be after start"));
        }
        let mut e = Self::base(id, user_id, fields, now);
        e.kind = kind;
        e.segments = vec![TimerSegment::closed(start, end)];
        e.start_time = start;
        e.end_time = Some(end);
        Ok(e)
    }

    pub fn is_active(&self) -> bool {
        self.state.is_active()
    }

    /// Total worked time (pauses excluded), in milliseconds.
    pub fn elapsed_ms(&self, now: DateTime<Utc>) -> i64 {
        self.segments.iter().map(|s| s.duration_ms(now)).sum()
    }

    /// Time accumulated in closed segments only (what a watch adds to
    /// `now - running_since` for an exact, drift-free live display).
    pub fn accumulated_ms(&self) -> i64 {
        self.segments
            .iter()
            .filter(|s| s.ended_at.is_some())
            .map(|s| s.duration_ms(s.started_at))
            .sum()
    }

    /// Start of the currently open segment, if the timer is running.
    pub fn running_since(&self) -> Option<DateTime<Utc>> {
        match (self.state, self.segments.last()) {
            (TimerState::Running, Some(seg)) if seg.ended_at.is_none() => Some(seg.started_at),
            _ => None,
        }
    }

    /// Wall-clock epoch (ms) such that `now_ms - base_epoch_ms == elapsed_ms(now)`.
    /// A client ticking `now - base` stays exact without accumulating drift.
    pub fn base_epoch_ms(&self, now: DateTime<Utc>) -> i64 {
        now.timestamp_millis() - self.elapsed_ms(now)
    }

    pub fn effective_start(&self) -> DateTime<Utc> {
        self.segments
            .first()
            .map_or(self.start_time, |s| s.started_at)
    }

    /// End of the entry: `end_time` when completed, `now` while running, and the
    /// last segment end while paused.
    pub fn effective_end(&self, now: DateTime<Utc>) -> DateTime<Utc> {
        match self.state {
            TimerState::Completed => self
                .end_time
                .or_else(|| self.last_closed_end())
                .unwrap_or(now),
            TimerState::Running => now.max(self.effective_start()),
            TimerState::Paused => self.last_closed_end().unwrap_or(now),
        }
    }

    fn last_closed_end(&self) -> Option<DateTime<Utc>> {
        self.segments.last().and_then(|s| s.ended_at)
    }

    /// Worked intervals `[start, end)` with open segments closed at `now`.
    pub fn intervals(&self, now: DateTime<Utc>) -> Vec<(DateTime<Utc>, DateTime<Utc>)> {
        self.segments
            .iter()
            .filter_map(|s| {
                let end = s.ended_at.unwrap_or(now);
                (end > s.started_at).then_some((s.started_at, end))
            })
            .collect()
    }

    /// Pauses a running timer at `now` (closes the open segment).
    pub fn pause(&mut self, now: DateTime<Utc>) -> CoreResult<()> {
        let since = self.running_since().ok_or_else(|| {
            CoreError::InvalidState(format!("cannot pause a {} timer", self.state.as_str()))
        })?;
        if now < since {
            return Err(CoreError::InvalidState(
                "pause time is before the segment start".into(),
            ));
        }
        if let Some(last) = self.segments.last_mut() {
            last.ended_at = Some(now);
        }
        self.state = TimerState::Paused;
        self.end_time = None;
        Ok(())
    }

    /// Resumes a paused timer at `now` (opens a new segment).
    pub fn resume(&mut self, now: DateTime<Utc>) -> CoreResult<()> {
        if self.state != TimerState::Paused {
            return Err(CoreError::InvalidState(format!(
                "cannot resume a {} timer",
                self.state.as_str()
            )));
        }
        if let Some(end) = self.last_closed_end()
            && now < end
        {
            return Err(CoreError::InvalidState(
                "resume time is before the last pause".into(),
            ));
        }
        self.segments.push(TimerSegment::open(now));
        self.state = TimerState::Running;
        Ok(())
    }

    /// Stops a running or paused timer. A paused timer ends at its last pause.
    pub fn stop(&mut self, now: DateTime<Utc>) -> CoreResult<()> {
        match self.state {
            TimerState::Running => {
                self.pause(now)?;
            }
            TimerState::Paused => {}
            TimerState::Completed => {
                return Err(CoreError::InvalidState("timer is already stopped".into()));
            }
        }
        self.state = TimerState::Completed;
        self.end_time = self.last_closed_end();
        Ok(())
    }

    /// Reopens a completed logged entry (e.g. "Undo" right after Stop): a new
    /// open segment starts at `now`, previous segments are preserved.
    pub fn reopen(&mut self, now: DateTime<Utc>) -> CoreResult<()> {
        if self.state != TimerState::Completed {
            return Err(CoreError::InvalidState(format!(
                "cannot reopen a {} timer",
                self.state.as_str()
            )));
        }
        if self.kind != EntryKind::Logged {
            return Err(CoreError::InvalidState(
                "planned entries cannot be resumed".into(),
            ));
        }
        if let Some(end) = self.last_closed_end()
            && now < end
        {
            return Err(CoreError::InvalidState(
                "resume time is before the entry end".into(),
            ));
        }
        self.segments.push(TimerSegment::open(now));
        self.state = TimerState::Running;
        self.end_time = None;
        Ok(())
    }

    /// Resumes a paused timer, or reopens a completed logged entry.
    pub fn resume_or_reopen(&mut self, now: DateTime<Utc>) -> CoreResult<()> {
        match self.state {
            TimerState::Completed => self.reopen(now),
            _ => self.resume(now),
        }
    }

    /// Adds (`delta_ms > 0`) or removes (`delta_ms < 0`) worked time by moving
    /// the start of the entry (watch bezel scrubbing). Removing more time than
    /// was worked clamps elapsed time at zero; segments never become negative.
    pub fn adjust_elapsed(&mut self, delta_ms: i64, now: DateTime<Utc>) -> CoreResult<()> {
        if delta_ms == 0 {
            return Err(CoreError::validation(
                "adjust_delta_secs",
                "must not be zero",
            ));
        }
        if self.segments.is_empty() {
            return Err(CoreError::validation("segments", "empty"));
        }
        if delta_ms > 0 {
            let first = &mut self.segments[0];
            first.started_at -= chrono::Duration::milliseconds(delta_ms);
        } else {
            let mut remaining = delta_ms.saturating_neg();
            while remaining > 0 {
                let len = self.segments.len();
                let seg = &mut self.segments[0];
                let end = seg.ended_at.unwrap_or(now).max(seg.started_at);
                let dur = (end - seg.started_at).num_milliseconds();
                if dur > remaining {
                    seg.started_at += chrono::Duration::milliseconds(remaining);
                    remaining = 0;
                } else if len > 1 {
                    self.segments.remove(0);
                    remaining -= dur;
                } else {
                    seg.started_at = end;
                    remaining = 0;
                }
            }
        }
        self.normalize();
        Ok(())
    }

    /// negative segment: at least the latest boundary, at most `now`.
    pub fn clamp_action_time(&self, at: DateTime<Utc>, now: DateTime<Utc>) -> DateTime<Utc> {
        let floor = self
            .segments
            .last()
            .map(|s| s.ended_at.unwrap_or(s.started_at))
            .unwrap_or(self.start_time);
        at.min(now).max(floor)
    }

    /// Moves the entry start (first segment start). Must stay before the first
    /// segment end (or `now` for a running single segment).
    pub fn set_start(&mut self, start: DateTime<Utc>) -> CoreResult<()> {
        let first = self
            .segments
            .first_mut()
            .ok_or_else(|| CoreError::validation("segments", "empty"))?;
        if let Some(end) = first.ended_at
            && start >= end
        {
            return Err(CoreError::validation(
                "start_time",
                "start must be before the first segment ends",
            ));
        }
        first.started_at = start;
        self.start_time = start;
        Ok(())
    }

    /// Moves the end of a completed entry (last segment end).
    pub fn set_end(&mut self, end: DateTime<Utc>) -> CoreResult<()> {
        if self.state != TimerState::Completed {
            return Err(CoreError::validation(
                "end_time",
                "only completed entries have an editable end",
            ));
        }
        let last = self
            .segments
            .last_mut()
            .ok_or_else(|| CoreError::validation("segments", "empty"))?;
        if end <= last.started_at {
            return Err(CoreError::validation("end_time", "end must be after start"));
        }
        last.ended_at = Some(end);
        self.end_time = Some(end);
        Ok(())
    }

    /// Re-derives `start_time` / `end_time` from the segments.
    pub fn normalize(&mut self) {
        if let Some(first) = self.segments.first() {
            self.start_time = first.started_at;
        }
        self.end_time = match self.state {
            TimerState::Completed => self.last_closed_end(),
            _ => None,
        };
    }

    /// Validates every invariant documented on [`TimeEntry`].
    pub fn validate(&self) -> CoreResult<()> {
        validate_len("description", &self.description, MAX_DESCRIPTION_LEN)?;
        validate_len("notes", &self.notes, MAX_NOTES_LEN)?;
        validate_tag_ids("tag_ids", &self.tag_ids)?;
        if self.task_id.is_some() && self.project_id.is_none() {
            return Err(CoreError::validation(
                "project_id",
                "a task requires its project",
            ));
        }
        if self.segments.is_empty() {
            return Err(CoreError::validation(
                "segments",
                "an entry needs at least one segment",
            ));
        }
        let last_idx = self.segments.len() - 1;
        let mut prev_end: Option<DateTime<Utc>> = None;
        for (i, seg) in self.segments.iter().enumerate() {
            if let Some(prev) = prev_end
                && seg.started_at < prev
            {
                return Err(CoreError::validation(
                    "segments",
                    "segments must be ordered and non-overlapping",
                ));
            }
            match seg.ended_at {
                Some(end) if end < seg.started_at => {
                    return Err(CoreError::validation(
                        "segments",
                        "segment ends before it starts",
                    ));
                }
                Some(end) => prev_end = Some(end),
                None if i != last_idx => {
                    return Err(CoreError::validation(
                        "segments",
                        "only the last segment may be open",
                    ));
                }
                None => {}
            }
        }
        let last_open = self.segments[last_idx].ended_at.is_none();
        match self.state {
            TimerState::Running if !last_open => {
                return Err(CoreError::validation(
                    "state",
                    "a running timer needs an open last segment",
                ));
            }
            TimerState::Paused | TimerState::Completed if last_open => {
                return Err(CoreError::validation(
                    "state",
                    "paused/completed entries must close every segment",
                ));
            }
            _ => {}
        }
        if self.start_time != self.segments[0].started_at {
            return Err(CoreError::validation(
                "start_time",
                "must equal the first segment start",
            ));
        }
        match (self.state, self.end_time) {
            (TimerState::Completed, Some(end)) if Some(end) == self.last_closed_end() => {}
            (TimerState::Completed, _) => {
                return Err(CoreError::validation(
                    "end_time",
                    "must equal the last segment end",
                ));
            }
            (_, Some(_)) => {
                return Err(CoreError::validation(
                    "end_time",
                    "active timers have no end time",
                ));
            }
            _ => {}
        }
        if self.kind == EntryKind::Planned && self.state != TimerState::Completed {
            return Err(CoreError::validation(
                "kind",
                "planned entries cannot be running timers",
            ));
        }
        Ok(())
    }

    /// Splits a completed entry at `at` («Dividir aquí»). Returns the
    /// shortened original (keeps id, notes and attachments) and a new entry
    /// `second_id` with the remaining segments and the same description,
    /// project, task, tags, quick activity and kind (no notes, no files).
    /// A segment that contains `at` is cut in two; pauses on either side are
    /// preserved. `at` must lie strictly inside `(start, end)`.
    pub fn split_at(
        &self,
        at: DateTime<Utc>,
        second_id: Uuid,
        now: DateTime<Utc>,
    ) -> CoreResult<(TimeEntry, TimeEntry)> {
        if self.state != TimerState::Completed {
            return Err(CoreError::validation(
                "state",
                "stop the timer before splitting it",
            ));
        }
        let (Some(first_start), Some(last_end)) = (
            self.segments.first().map(|s| s.started_at),
            self.segments.last().and_then(|s| s.ended_at),
        ) else {
            return Err(CoreError::validation(
                "segments",
                "an entry needs at least one closed segment",
            ));
        };
        if at <= first_start || at >= last_end {
            return Err(CoreError::validation(
                "split_at",
                "must be strictly between the start and the end of the entry",
            ));
        }
        let mut before = Vec::new();
        let mut after = Vec::new();
        for seg in &self.segments {
            let end = seg.ended_at.unwrap_or(seg.started_at);
            if end <= at {
                before.push(*seg);
            } else if seg.started_at >= at {
                after.push(*seg);
            } else {
                before.push(TimerSegment::closed(seg.started_at, at));
                after.push(TimerSegment::closed(at, end));
            }
        }
        let mut first = self.clone();
        first.segments = before;
        first.normalize();
        let mut second = TimeEntry::base(
            second_id,
            self.user_id,
            EntryFields {
                description: self.description.clone(),
                notes: String::new(),
                project_id: self.project_id,
                task_id: self.task_id,
                tag_ids: self.tag_ids.clone(),
                quick_activity_id: self.quick_activity_id,
            },
            now,
        );
        second.kind = self.kind;
        second.segments = after;
        second.normalize();
        first.validate()?;
        second.validate()?;
        Ok((first, second))
    }
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GoalPeriod {
    Daily,
    Weekly,
    Monthly,
    /// A single window `start_date..=end_date`.
    Custom,
}

/// What time counts toward a goal. JSON: `{"type":"all"}`, `{"type":"project","id":"…"}`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "type", content = "id", rename_all = "snake_case")]
pub enum GoalScope {
    All,
    Project(Uuid),
    Task(Uuid),
    Tag(Uuid),
}

impl GoalScope {
    pub fn matches(&self, entry: &TimeEntry) -> bool {
        match self {
            Self::All => true,
            Self::Project(id) => entry.project_id == Some(*id),
            Self::Task(id) => entry.task_id == Some(*id),
            Self::Tag(id) => entry.tag_ids.contains(id),
        }
    }
}

/// How a [`GoalFilter`] with several tags matches an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TagMatch {
    /// The entry carries at least one of the tags.
    #[default]
    Any,
    /// The entry carries every tag.
    All,
}

impl TagMatch {
    fn is_any(&self) -> bool {
        *self == Self::Any
    }
}

/// Combined goal scope (additive to [`GoalScope`]): every present condition
/// must hold. JSON omits `None` / empty / default fields, so `{}` = all time.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
pub struct GoalFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tag_ids: Vec<Uuid>,
    #[serde(default, skip_serializing_if = "TagMatch::is_any")]
    pub tag_match: TagMatch,
}

impl GoalFilter {
    /// The filter equivalent to a single-scope goal.
    pub fn from_scope(scope: GoalScope) -> Self {
        match scope {
            GoalScope::All => Self::default(),
            GoalScope::Project(id) => Self {
                project_id: Some(id),
                ..Self::default()
            },
            GoalScope::Task(id) => Self {
                task_id: Some(id),
                ..Self::default()
            },
            GoalScope::Tag(id) => Self {
                tag_ids: vec![id],
                ..Self::default()
            },
        }
    }

    pub fn matches(&self, entry: &TimeEntry) -> bool {
        if self.project_id.is_some_and(|p| entry.project_id != Some(p)) {
            return false;
        }
        if self.task_id.is_some_and(|t| entry.task_id != Some(t)) {
            return false;
        }
        if self.tag_ids.is_empty() {
            return true;
        }
        match self.tag_match {
            TagMatch::Any => self.tag_ids.iter().any(|t| entry.tag_ids.contains(t)),
            TagMatch::All => self.tag_ids.iter().all(|t| entry.tag_ids.contains(t)),
        }
    }

    /// Canonical form: duplicate tags dropped, `tag_match` reset to `Any`
    /// unless several tags make it meaningful.
    pub fn canonical(mut self) -> Self {
        let mut seen = std::collections::HashSet::with_capacity(self.tag_ids.len());
        self.tag_ids.retain(|t| seen.insert(*t));
        if self.tag_ids.len() < 2 {
            self.tag_match = TagMatch::Any;
        }
        self
    }

    /// `(scope, filter)`: a filter one [`GoalScope`] can express collapses
    /// into it (`filter = None`); a combined one keeps the filter plus a
    /// fallback scope (task, else project, else first tag) older clients
    /// still parse.
    pub fn to_scope(&self) -> (GoalScope, Option<GoalFilter>) {
        let f = self.clone().canonical();
        match (f.project_id, f.task_id, f.tag_ids.as_slice()) {
            (None, None, []) => (GoalScope::All, None),
            (Some(p), None, []) => (GoalScope::Project(p), None),
            (_, Some(t), []) => (GoalScope::Task(t), None),
            (None, None, [tag]) => (GoalScope::Tag(*tag), None),
            (p, t, tags) => {
                let fallback = match (t, p) {
                    (Some(t), _) => GoalScope::Task(t),
                    (None, Some(p)) => GoalScope::Project(p),
                    (None, None) => GoalScope::Tag(tags[0]),
                };
                (fallback, Some(f))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Goal {
    pub id: Uuid,
    /// Owner. Optional in backups: storage always overwrites it with the
    /// authenticated user.
    #[serde(default)]
    pub user_id: Uuid,
    pub name: String,
    pub target_seconds: i64,
    pub period: GoalPeriod,
    pub scope: GoalScope,
    /// Combined scope (project + task + tags). When present it is the source
    /// of truth and `scope` holds a fallback for older clients; absent for
    /// goals a single `scope` describes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<GoalFilter>,
    #[serde(default)]
    pub start_date: Option<NaiveDate>,
    #[serde(default)]
    pub end_date: Option<NaiveDate>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub deleted_at: Option<DateTime<Utc>>,
}

impl Goal {
    /// What counts toward the goal: `filter` when present, else `scope`.
    pub fn effective_filter(&self) -> GoalFilter {
        self.filter
            .clone()
            .unwrap_or_else(|| GoalFilter::from_scope(self.scope))
    }

    /// Keeps `scope` and `filter` in step (see [`GoalFilter::to_scope`]).
    pub fn normalize_scope(&mut self) {
        let (scope, filter) = self.effective_filter().to_scope();
        self.scope = scope;
        self.filter = filter;
    }

    pub fn matches_entry(&self, entry: &TimeEntry) -> bool {
        match &self.filter {
            Some(f) => f.matches(entry),
            None => self.scope.matches(entry),
        }
    }

    pub fn validate(&mut self) -> CoreResult<()> {
        if let Some(f) = &self.filter {
            validate_tag_ids("filter.tag_ids", &f.tag_ids)?;
        }
        self.normalize_scope();
        self.name = validate_name("name", &self.name)?;
        if self.target_seconds <= 0 || self.target_seconds > MAX_GOAL_TARGET_SECONDS {
            return Err(CoreError::validation(
                "target_seconds",
                "must be between 1 second and 366 days",
            ));
        }
        if self.period == GoalPeriod::Custom
            && (self.start_date.is_none() || self.end_date.is_none())
        {
            return Err(CoreError::validation(
                "end_date",
                "custom goals need start_date and end_date",
            ));
        }
        if let (Some(s), Some(e)) = (self.start_date, self.end_date)
            && e < s
        {
            return Err(CoreError::validation(
                "end_date",
                "must not be before start_date",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PacingStatus {
    Ahead,
    OnTrack,
    Behind,
    Met,
}

/// Progress of one goal in the period containing "today" (user timezone).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GoalProgress {
    pub goal_id: Uuid,
    /// First local date of the period (inclusive).
    pub period_start: NaiveDate,
    /// Last local date of the period (inclusive).
    pub period_end: NaiveDate,
    pub actual_seconds: i64,
    pub target_seconds: i64,
    pub progress_ratio: f64,
    pub remaining_seconds: i64,
    /// Seconds the user should have by now for a linear pace.
    pub expected_seconds: i64,
    pub pacing_status: PacingStatus,
    pub current_streak: u32,
    pub best_streak: u32,
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DefaultPage {
    #[default]
    Timer,
    Reports,
    Projects,
    Goals,
    Journal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DefaultView {
    Calendar,
    #[default]
    Split,
    List,
    Timesheet,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum TimeFormat {
    #[serde(rename = "12h")]
    H12,
    #[default]
    #[serde(rename = "24h")]
    H24,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum DateFormat {
    #[serde(rename = "MM/dd/yyyy")]
    MonthDayYear,
    #[serde(rename = "dd/MM/yyyy")]
    DayMonthYear,
    #[default]
    #[serde(rename = "yyyy-MM-dd")]
    Iso,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DurationFormat {
    #[default]
    Classic,
    Clock,
    Decimal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    #[default]
    System,
    Light,
    Dark,
}

/// Per-user preferences. Every field has a default so partial JSON is accepted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UserSettings {
    pub workspace_name: String,
    /// IANA timezone used for day boundaries, reports and goals.
    pub timezone: String,
    /// First day of the week: 0 = Sunday, 1 = Monday … 6 = Saturday.
    pub week_start: u8,
    pub default_page: DefaultPage,
    pub default_view: DefaultView,
    pub days_shown: u8,
    /// Calendar zoom (pixels per hour).
    pub zoom: u16,
    pub time_format: TimeFormat,
    pub date_format: DateFormat,
    pub duration_format: DurationFormat,
    pub theme_mode: ThemeMode,
    pub allow_multiple_timers: bool,
    pub planned_project_color: bool,
    pub keyboard_shortcuts: bool,
    /// Warn when a timer runs longer than this (0 disables the warning).
    pub long_timer_hours: u16,
    /// Accent palette: `copper_ember` (default when absent), `mineral_sage`,
    /// `warm_ochre`, `deep_baltic`, `espresso_clay` or `custom`. `None` means
    /// "not set" (older JSON): saving settings without it keeps the stored one.
    pub accent_preset: Option<String>,
    /// `#RRGGBB` seed used when `accent_preset == "custom"`.
    pub custom_accent_hex: Option<String>,
    /// `comfortable` (default when absent) or `compact`.
    pub density: Option<String>,
    /// Offer to review the interval after 10 idle minutes (off when absent).
    pub idle_reminder_enabled: Option<bool>,
}

impl Default for UserSettings {
    fn default() -> Self {
        Self {
            workspace_name: DEFAULT_WORKSPACE_NAME.into(),
            timezone: "UTC".into(),
            week_start: 1,
            default_page: DefaultPage::Timer,
            default_view: DefaultView::Split,
            days_shown: 5,
            zoom: 60,
            time_format: TimeFormat::H24,
            date_format: DateFormat::Iso,
            duration_format: DurationFormat::Classic,
            theme_mode: ThemeMode::System,
            allow_multiple_timers: true,
            planned_project_color: true,
            keyboard_shortcuts: true,
            long_timer_hours: 8,
            accent_preset: None,
            custom_accent_hex: None,
            density: None,
            idle_reminder_enabled: None,
        }
    }
}

impl UserSettings {
    pub fn validate(&mut self) -> CoreResult<()> {
        self.workspace_name = validate_name("workspace_name", &self.workspace_name)?;
        validate_timezone(&self.timezone)?;
        if self.week_start > 6 {
            return Err(CoreError::validation(
                "week_start",
                "must be 0 (Sunday) to 6 (Saturday)",
            ));
        }
        if !(1..=7).contains(&self.days_shown) {
            return Err(CoreError::validation(
                "days_shown",
                "must be between 1 and 7",
            ));
        }
        if !(15..=480).contains(&self.zoom) {
            return Err(CoreError::validation("zoom", "must be between 15 and 480"));
        }
        if self.long_timer_hours > 72 {
            return Err(CoreError::validation(
                "long_timer_hours",
                "must be between 0 and 72",
            ));
        }
        if let Some(p) = self.accent_preset.as_deref() {
            crate::appearance::validate_accent_preset(p)?;
        }
        self.custom_accent_hex = self
            .custom_accent_hex
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .map(|h| normalize_hex_color("custom_accent_hex", h))
            .transpose()?;
        if self.accent_preset.as_deref() == Some(crate::appearance::ACCENT_CUSTOM)
            && self.custom_accent_hex.is_none()
        {
            return Err(CoreError::validation(
                "custom_accent_hex",
                "required when accent_preset is custom",
            ));
        }
        if let Some(d) = self.density.as_deref() {
            crate::appearance::validate_density(d)?;
        }
        Ok(())
    }

    /// Effective accent preset (`copper_ember` when unset).
    pub fn accent_preset_or_default(&self) -> &str {
        self.accent_preset
            .as_deref()
            .unwrap_or(crate::appearance::ACCENT_COPPER_EMBER)
    }

    /// Effective density (`comfortable` when unset).
    pub fn density_or_default(&self) -> &str {
        self.density
            .as_deref()
            .unwrap_or(crate::appearance::DENSITY_COMFORTABLE)
    }

    /// Dark accent for Wear OS (≥ 5:1 on black, Copper Ember fallback).
    pub fn wear_accent_dark_hex(&self) -> String {
        crate::appearance::resolve_wear_accent_dark_hex(
            self.accent_preset.as_deref(),
            self.custom_accent_hex.as_deref(),
        )
    }

    /// Settings saved by a client that predates the appearance fields leave
    /// them out: keep the stored values instead of resetting the look.
    pub fn keep_unset_appearance_from(&mut self, stored: &UserSettings) {
        if self.accent_preset.is_none() {
            self.accent_preset = stored.accent_preset.clone();
            if self.custom_accent_hex.is_none() {
                self.custom_accent_hex = stored.custom_accent_hex.clone();
            }
        }
        if self.density.is_none() {
            self.density = stored.density.clone();
        }
        if self.idle_reminder_enabled.is_none() {
            self.idle_reminder_enabled = stored.idle_reminder_enabled;
        }
    }

    pub fn tz(&self) -> chrono_tz::Tz {
        self.timezone.parse().unwrap_or(chrono_tz::UTC)
    }
}

/// Settings plus sync metadata (one record per user; sync entity id = user id).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingsRecord {
    pub user_id: Uuid,
    #[serde(flatten)]
    pub settings: UserSettings,
    #[serde(default)]
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
}

/// Everything the UI needs to render pickers in one round trip.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Catalog {
    pub clients: Vec<Client>,
    pub projects: Vec<Project>,
    pub tasks: Vec<Task>,
    pub tags: Vec<Tag>,
    pub quick_activities: Vec<QuickActivity>,
}

// ---------------------------------------------------------------------------
// Pomodoro
// ---------------------------------------------------------------------------

/// Focus blocks per set before the long break.
pub const DEFAULT_POMODORO_CYCLES: u32 = 4;
pub const MAX_POMODORO_CYCLES: u32 = 12;
/// Upper bound for one focus block or break (one day).
pub const MAX_POMODORO_SECONDS: i64 = 86_400;
pub const MAX_POMODORO_BLOCK_ID_LEN: usize = 64;

/// Phase of the guided Pomodoro cycle. Breaks are never logged as time.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PomodoroPhase {
    #[default]
    Idle,
    Focus,
    ShortBreak,
    LongBreak,
}

impl PomodoroPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Focus => "focus",
            Self::ShortBreak => "short_break",
            Self::LongBreak => "long_break",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        [Self::Idle, Self::Focus, Self::ShortBreak, Self::LongBreak]
            .into_iter()
            .find(|p| p.as_str() == s)
    }

    pub fn is_break(self) -> bool {
        matches!(self, Self::ShortBreak | Self::LongBreak)
    }
}

/// One guided focus block (`block_id`) and the breaks that follow it. The
/// account's current session is its most recently started block.
///
/// State model (server is authoritative; clients mirror it in `timer.ts`):
/// * `focus` — the linked `entry_id` is a normal timer. `due_at` = start of
///   the open segment + (`focus_seconds` − closed segments); `null` and
///   `paused = true` while the entry is paused. `remaining_seconds` is a
///   snapshot; clients compute `max(0, focus − elapsed(entry))`.
/// * focus reaches `due_at` → the entry is stopped **at** `due_at`,
///   `cycle_index` advances once (wrapping `cycles_per_long_break` → 1) and
///   the phase becomes `idle` with `remaining_seconds = 0`: **break ready**.
///   The break that follows is long when `cycle_index == 1` (the set wrapped).
/// * stopping early or deleting the entry cancels the block: `idle`,
///   `remaining_seconds = focus_seconds`, cycle unchanged.
/// * `short_break` / `long_break` run for their seconds (`due_at`) and end in
///   `idle` with `remaining_seconds = focus_seconds` (ready for the next
///   focus, which always needs an explicit start).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PomodoroSession {
    pub id: Uuid,
    /// Owner (never serialised; storage sets it).
    #[serde(skip)]
    pub user_id: Uuid,
    /// Client idempotency key of the focus block.
    pub block_id: String,
    /// 1-based index of the current (or next) focus block in the set.
    pub cycle_index: u32,
    pub cycles_per_long_break: u32,
    pub phase: PomodoroPhase,
    pub entry_id: Option<Uuid>,
    pub focus_seconds: i64,
    pub short_seconds: i64,
    pub long_seconds: i64,
    /// When the running focus block or break completes.
    pub due_at: Option<DateTime<Utc>>,
    pub paused: bool,
    pub remaining_seconds: i64,
    pub version: i64,
    pub updated_at: DateTime<Utc>,
}

fn ceil_secs(ms: i64) -> i64 {
    (ms.max(0) + 999) / 1000
}

impl PomodoroSession {
    /// Validates durations, cycles and the block id.
    pub fn validate_config(
        block_id: &str,
        focus_seconds: i64,
        short_seconds: i64,
        long_seconds: i64,
        cycles: u32,
    ) -> CoreResult<()> {
        let id = block_id.trim();
        if id.is_empty()
            || id.len() > MAX_POMODORO_BLOCK_ID_LEN
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(CoreError::validation(
                "block_id",
                "must be 1-64 characters of [A-Za-z0-9_-]",
            ));
        }
        for (field, v) in [
            ("focus_seconds", focus_seconds),
            ("short_seconds", short_seconds),
            ("long_seconds", long_seconds),
        ] {
            if !(1..=MAX_POMODORO_SECONDS).contains(&v) {
                return Err(CoreError::validation(
                    field,
                    "must be a positive number of seconds up to one day",
                ));
            }
        }
        if !(1..=MAX_POMODORO_CYCLES).contains(&cycles) {
            return Err(CoreError::validation(
                "cycles_per_long_break",
                "must be between 1 and 12",
            ));
        }
        Ok(())
    }

    /// A focus block just completed and its break has not started or been skipped.
    pub fn break_ready(&self) -> bool {
        self.phase == PomodoroPhase::Idle && self.remaining_seconds == 0
    }

    /// The break offered after the block that just completed.
    pub fn break_phase(&self) -> PomodoroPhase {
        if self.cycle_index <= 1 {
            PomodoroPhase::LongBreak
        } else {
            PomodoroPhase::ShortBreak
        }
    }

    /// When a running focus entry reaches `focus_seconds` of worked time.
    pub fn focus_due_at(&self, entry: &TimeEntry) -> Option<DateTime<Utc>> {
        let since = entry.running_since()?;
        let left = self.focus_seconds * 1000 - entry.accumulated_ms();
        Some(since + chrono::Duration::milliseconds(left))
    }

    fn touch(&mut self, now: DateTime<Utc>) {
        self.version += 1;
        self.updated_at = now;
    }

    /// Focus reached its target: advance the cycle once, break ready.
    pub fn complete_focus(&mut self, now: DateTime<Utc>) {
        self.cycle_index = if self.cycle_index >= self.cycles_per_long_break {
            1
        } else {
            self.cycle_index + 1
        };
        self.phase = PomodoroPhase::Idle;
        self.due_at = None;
        self.paused = false;
        self.remaining_seconds = 0;
        self.touch(now);
    }

    /// Back to "ready for the next focus" without touching the cycle.
    fn settle_idle(&mut self, now: DateTime<Utc>) {
        self.phase = PomodoroPhase::Idle;
        self.due_at = None;
        self.paused = false;
        self.remaining_seconds = self.focus_seconds;
        self.touch(now);
    }

    /// Early stop or discard of the focus entry: no cycle is counted.
    pub fn cancel_focus(&mut self, now: DateTime<Utc>) {
        self.settle_idle(now);
    }

    /// Undoes [`Self::complete_focus`]: the user's real stop came before
    /// `due_at` (e.g. an offline stop synced after the sweeper closed the
    /// block). The cycle steps back once and no break is offered.
    pub fn revert_completion(&mut self, now: DateTime<Utc>) {
        self.cycle_index = if self.cycle_index <= 1 {
            self.cycles_per_long_break.max(1)
        } else {
            self.cycle_index - 1
        };
        self.settle_idle(now);
    }

    /// A break ended (or was superseded by a new focus block).
    pub fn finish_break(&mut self, now: DateTime<Utc>) {
        self.settle_idle(now);
    }

    /// Mirrors the linked focus entry after any change to it. Returns whether
    /// the session changed. Never edits the entry.
    pub fn sync_with_entry(&mut self, entry: &TimeEntry, now: DateTime<Utc>) -> bool {
        if self.phase != PomodoroPhase::Focus || self.entry_id != Some(entry.id) {
            return false;
        }
        if entry.deleted_at.is_some() {
            self.cancel_focus(now);
            return true;
        }
        let focus_ms = self.focus_seconds * 1000;
        let elapsed = entry.elapsed_ms(now);
        match entry.state {
            TimerState::Completed => {
                if elapsed >= focus_ms {
                    self.complete_focus(now);
                } else {
                    self.cancel_focus(now);
                }
                true
            }
            TimerState::Paused => {
                let remaining = ceil_secs(focus_ms - elapsed);
                let changed =
                    !self.paused || self.due_at.is_some() || self.remaining_seconds != remaining;
                if changed {
                    self.paused = true;
                    self.due_at = None;
                    self.remaining_seconds = remaining;
                    self.touch(now);
                }
                changed
            }
            TimerState::Running => {
                let due = self.focus_due_at(entry);
                let remaining = ceil_secs(focus_ms - elapsed);
                let changed = self.paused || self.due_at != due;
                if changed {
                    self.paused = false;
                    self.due_at = due;
                    self.remaining_seconds = remaining;
                    self.touch(now);
                }
                changed
            }
        }
    }

    /// Starts the break offered after a completed focus block.
    pub fn start_break(&mut self, now: DateTime<Utc>) -> CoreResult<()> {
        if self.phase.is_break() {
            return Ok(());
        }
        if !self.break_ready() {
            return Err(CoreError::InvalidState(
                "a break can only start after a completed focus block".into(),
            ));
        }
        let phase = self.break_phase();
        let secs = if phase == PomodoroPhase::LongBreak {
            self.long_seconds
        } else {
            self.short_seconds
        };
        self.phase = phase;
        self.paused = false;
        self.remaining_seconds = secs;
        self.due_at = Some(now + chrono::Duration::seconds(secs));
        self.touch(now);
        Ok(())
    }

    /// Skips the pending or running break. Returns whether anything changed.
    pub fn skip_break(&mut self, now: DateTime<Utc>) -> CoreResult<bool> {
        match self.phase {
            PomodoroPhase::Focus => Err(CoreError::InvalidState(
                "a focus block is running; stop it instead".into(),
            )),
            PomodoroPhase::ShortBreak | PomodoroPhase::LongBreak => {
                self.finish_break(now);
                Ok(true)
            }
            PomodoroPhase::Idle if self.break_ready() => {
                self.finish_break(now);
                Ok(true)
            }
            PomodoroPhase::Idle => Ok(false),
        }
    }

    /// Back to the first block of the set (the caller stops a running focus entry).
    pub fn reset(&mut self, now: DateTime<Utc>) {
        self.cycle_index = 1;
        self.settle_idle(now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn t(h: u32, m: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 3, 2, h, m, 0).unwrap()
    }

    fn running() -> TimeEntry {
        TimeEntry::start_running(
            Uuid::new_v4(),
            Uuid::new_v4(),
            EntryFields::default(),
            t(9, 0),
            t(9, 0),
        )
    }

    #[test]
    fn pause_resume_stop_accumulates_exactly() {
        let mut e = running();
        assert_eq!(e.elapsed_ms(t(9, 30)), 30 * 60_000);
        e.pause(t(9, 30)).unwrap();
        assert_eq!(e.state, TimerState::Paused);
        // Paused time does not count.
        assert_eq!(e.elapsed_ms(t(11, 0)), 30 * 60_000);
        e.resume(t(10, 0)).unwrap();
        assert_eq!(e.running_since(), Some(t(10, 0)));
        assert_eq!(e.accumulated_ms(), 30 * 60_000);
        assert_eq!(e.elapsed_ms(t(10, 15)), 45 * 60_000);
        assert_eq!(
            e.base_epoch_ms(t(10, 15)),
            t(10, 15).timestamp_millis() - 45 * 60_000
        );
        e.stop(t(10, 20)).unwrap();
        assert_eq!(e.state, TimerState::Completed);
        assert_eq!(e.end_time, Some(t(10, 20)));
        assert_eq!(e.elapsed_ms(t(23, 0)), 50 * 60_000);
        assert_eq!(e.segments.len(), 2);
        e.validate().unwrap();
    }

    #[test]
    fn invalid_transitions_are_rejected() {
        let mut e = running();
        assert!(e.resume(t(9, 5)).is_err());
        assert!(e.pause(t(8, 0)).is_err());
        e.pause(t(9, 10)).unwrap();
        assert!(e.pause(t(9, 11)).is_err());
        assert!(e.resume(t(9, 5)).is_err());
        e.stop(t(12, 0)).unwrap();
        // Stopping a paused timer ends it at the pause, not at "now".
        assert_eq!(e.end_time, Some(t(9, 10)));
        assert!(e.stop(t(12, 0)).is_err());
    }

    #[test]
    fn effective_end_depends_on_state() {
        let mut e = running();
        assert_eq!(e.effective_end(t(9, 40)), t(9, 40));
        e.pause(t(9, 20)).unwrap();
        assert_eq!(e.effective_end(t(9, 40)), t(9, 20));
        assert_eq!(e.effective_start(), t(9, 0));
    }

    #[test]
    fn validate_catches_broken_invariants() {
        let mut e = running();
        e.end_time = Some(t(10, 0));
        assert!(e.validate().is_err());
        let mut e = running();
        e.segments.push(TimerSegment::open(t(8, 0)));
        assert!(e.validate().is_err());
        let mut e = running();
        e.task_id = Some(Uuid::new_v4());
        assert!(e.validate().is_err());
        let e = TimeEntry::completed(
            Uuid::new_v4(),
            Uuid::new_v4(),
            EntryFields::default(),
            EntryKind::Planned,
            t(9, 0),
            t(10, 0),
            t(9, 0),
        )
        .unwrap();
        e.validate().unwrap();
        assert!(
            TimeEntry::completed(
                Uuid::new_v4(),
                Uuid::new_v4(),
                EntryFields::default(),
                EntryKind::Logged,
                t(9, 0),
                t(9, 0),
                t(9, 0)
            )
            .is_err()
        );
    }

    #[test]
    fn reopen_appends_a_segment_and_keeps_history() {
        let mut e = running();
        e.stop(t(9, 30)).unwrap();
        e.reopen(t(9, 40)).unwrap();
        assert_eq!(e.state, TimerState::Running);
        assert_eq!(e.segments.len(), 2);
        assert_eq!(e.end_time, None);
        assert_eq!(e.elapsed_ms(t(9, 50)), 40 * 60_000);
        e.validate().unwrap();
        assert!(e.reopen(t(9, 45)).is_err());
        e.stop(t(9, 50)).unwrap();
        assert!(e.reopen(t(9, 45)).is_err(), "cannot reopen before the end");
    }

    #[test]
    fn adjust_elapsed_moves_start_and_clamps_at_zero() {
        let mut e = running();
        e.adjust_elapsed(10 * 60_000, t(9, 30)).unwrap();
        assert_eq!(e.start_time, t(8, 50));
        assert_eq!(e.elapsed_ms(t(9, 30)), 40 * 60_000);
        e.adjust_elapsed(-15 * 60_000, t(9, 30)).unwrap();
        assert_eq!(e.elapsed_ms(t(9, 30)), 25 * 60_000);
        e.validate().unwrap();
        // Paused timer with two segments: removal consumes the oldest first.
        let mut e = running();
        e.pause(t(9, 10)).unwrap();
        e.resume(t(9, 20)).unwrap();
        e.pause(t(9, 40)).unwrap();
        e.adjust_elapsed(-15 * 60_000, t(10, 0)).unwrap();
        assert_eq!(e.segments.len(), 1);
        assert_eq!(e.elapsed_ms(t(10, 0)), 15 * 60_000);
        e.adjust_elapsed(-24 * 3_600_000, t(10, 0)).unwrap();
        assert_eq!(e.elapsed_ms(t(10, 0)), 0);
        e.validate().unwrap();
        assert!(e.adjust_elapsed(0, t(10, 0)).is_err());
        // Running timer clamps at "now".
        let mut e = running();
        e.adjust_elapsed(-3_600_000, t(9, 30)).unwrap();
        assert_eq!(e.elapsed_ms(t(9, 30)), 0);
        assert!(e.running_since().is_some());
        e.validate().unwrap();
    }

    #[test]
    fn entities_without_user_id_deserialize() {
        let c: Client = serde_json::from_str(
            r#"{"id":"6f0c2a52-6c0b-4d43-9a57-2f3c9b8e1d10","name":"A","updated_at":"2026-01-01T00:00:00Z"}"#,
        )
        .unwrap();
        assert!(c.user_id.is_nil());
        assert_eq!(UserSettings::default().workspace_name, "Mi espacio");
    }

    #[test]
    fn clamp_action_time_never_goes_backwards() {
        let mut e = running();
        assert_eq!(e.clamp_action_time(t(8, 0), t(9, 30)), t(9, 0));
        assert_eq!(e.clamp_action_time(t(11, 0), t(9, 30)), t(9, 30));
        e.pause(t(9, 15)).unwrap();
        assert_eq!(e.clamp_action_time(t(9, 10), t(9, 30)), t(9, 15));
    }

    #[test]
    fn colors_names_and_settings_validate() {
        assert_eq!(normalize_hex_color("c", "#a1b2c3").unwrap(), "#A1B2C3");
        assert!(normalize_hex_color("c", "red").is_err());
        assert!(normalize_hex_color("c", "#12345").is_err());
        assert!(validate_name("n", "   ").is_err());
        assert_eq!(validate_name("n", "  Deep work ").unwrap(), "Deep work");
        assert_eq!(
            normalize_email(" Me@Example.COM ").unwrap(),
            "me@example.com"
        );
        assert!(normalize_email("nope").is_err());
        let mut s = UserSettings {
            timezone: "Mars/Olympus".into(),
            ..Default::default()
        };
        assert!(s.validate().is_err());
        let mut s = UserSettings {
            timezone: "America/Santo_Domingo".into(),
            ..Default::default()
        };
        s.validate().unwrap();
        let parsed: UserSettings =
            serde_json::from_str(r#"{"theme_mode":"dark","time_format":"12h"}"#).unwrap();
        assert_eq!(parsed.theme_mode, ThemeMode::Dark);
        assert!(parsed.allow_multiple_timers);
    }

    fn goal(scope: GoalScope, filter: Option<GoalFilter>) -> Goal {
        Goal {
            id: Uuid::new_v4(),
            user_id: Uuid::nil(),
            name: "Meta".into(),
            target_seconds: 3600,
            period: GoalPeriod::Weekly,
            scope,
            filter,
            start_date: None,
            end_date: None,
            archived: false,
            revision: 0,
            updated_at: Utc::now(),
            deleted_at: None,
        }
    }

    #[test]
    fn goal_filter_normalizes_scope_both_ways() {
        let (p, t, a, b) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let f = |project_id, task_id, tag_ids: Vec<Uuid>, tag_match| GoalFilter {
            project_id,
            task_id,
            tag_ids,
            tag_match,
        };
        // (filter, expected scope, filter kept?)
        let table = [
            (f(None, None, vec![], TagMatch::All), GoalScope::All, false),
            (
                f(Some(p), None, vec![], TagMatch::Any),
                GoalScope::Project(p),
                false,
            ),
            (
                f(Some(p), Some(t), vec![], TagMatch::Any),
                GoalScope::Task(t),
                false,
            ),
            (
                f(None, Some(t), vec![], TagMatch::Any),
                GoalScope::Task(t),
                false,
            ),
            (
                f(None, None, vec![a], TagMatch::All),
                GoalScope::Tag(a),
                false,
            ),
            (
                f(None, None, vec![a, b], TagMatch::Any),
                GoalScope::Tag(a),
                true,
            ),
            (
                f(Some(p), None, vec![a], TagMatch::Any),
                GoalScope::Project(p),
                true,
            ),
            (
                f(Some(p), Some(t), vec![b], TagMatch::Any),
                GoalScope::Task(t),
                true,
            ),
            (
                f(None, Some(t), vec![a, b], TagMatch::All),
                GoalScope::Task(t),
                true,
            ),
        ];
        for (filter, scope, kept) in table {
            let mut g = goal(GoalScope::All, Some(filter.clone()));
            g.validate().unwrap();
            assert_eq!(g.scope, scope, "{filter:?}");
            assert_eq!(g.filter.is_some(), kept, "{filter:?}");
            if kept {
                assert_eq!(g.filter.as_ref(), Some(&filter));
            }
            // Idempotent.
            let before = g.clone();
            g.validate().unwrap();
            assert_eq!(g, before);
        }
        // Legacy single scopes never grow a filter.
        for scope in [
            GoalScope::All,
            GoalScope::Project(p),
            GoalScope::Task(t),
            GoalScope::Tag(a),
        ] {
            let mut g = goal(scope, None);
            g.validate().unwrap();
            assert_eq!((g.scope, g.filter.is_none()), (scope, true));
            assert_eq!(g.effective_filter(), GoalFilter::from_scope(scope));
        }
        // Single-tag `all` canonicalizes to the default match.
        let one = f(Some(p), None, vec![a, a], TagMatch::All).canonical();
        assert_eq!(one.tag_ids, vec![a]);
        assert_eq!(one.tag_match, TagMatch::Any);
        // Duplicate tags in a stored filter are rejected by validation.
        let mut dup = goal(
            GoalScope::All,
            Some(f(None, None, vec![a, a], TagMatch::Any)),
        );
        assert!(dup.validate().is_err());
    }

    #[test]
    fn goal_filter_json_is_additive() {
        let (p, a, b) = (Uuid::nil(), Uuid::from_u128(1), Uuid::from_u128(2));
        let mut g = goal(
            GoalScope::All,
            Some(GoalFilter {
                project_id: Some(p),
                tag_ids: vec![a, b],
                tag_match: TagMatch::All,
                task_id: None,
            }),
        );
        g.validate().unwrap();
        let v = serde_json::to_value(&g).unwrap();
        assert_eq!(v["scope"], serde_json::json!({"type": "project", "id": p}));
        assert_eq!(
            v["filter"],
            serde_json::json!({"project_id": p, "tag_ids": [a, b], "tag_match": "all"})
        );
        // Older documents (no filter) still parse; simple goals omit it.
        let mut legacy = v.clone();
        legacy.as_object_mut().unwrap().remove("filter");
        let parsed: Goal = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.filter, None);
        let mut simple = goal(GoalScope::Tag(a), None);
        simple.validate().unwrap();
        assert!(
            serde_json::to_value(&simple)
                .unwrap()
                .get("filter")
                .is_none()
        );
        let parsed: GoalFilter = serde_json::from_str("{}").unwrap();
        assert_eq!(parsed, GoalFilter::default());
        assert_eq!(serde_json::to_string(&parsed).unwrap(), "{}");
    }

    #[test]
    fn goal_matches_entry_by_filter() {
        let (p, t, a, b) = (
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
            Uuid::new_v4(),
        );
        let mut e = TimeEntry::start_running(
            Uuid::new_v4(),
            Uuid::nil(),
            EntryFields {
                project_id: Some(p),
                task_id: Some(t),
                tag_ids: vec![a],
                ..Default::default()
            },
            Utc::now(),
            Utc::now(),
        );
        let mut g = goal(
            GoalScope::All,
            Some(GoalFilter {
                project_id: Some(p),
                tag_ids: vec![a, b],
                tag_match: TagMatch::All,
                task_id: None,
            }),
        );
        g.validate().unwrap();
        assert!(!g.matches_entry(&e));
        e.tag_ids.push(b);
        assert!(g.matches_entry(&e));
        g.filter.as_mut().unwrap().tag_match = TagMatch::Any;
        e.tag_ids = vec![b];
        assert!(g.matches_entry(&e));
        e.project_id = None;
        assert!(!g.matches_entry(&e));
        let task = goal(GoalScope::Task(t), None);
        assert!(task.matches_entry(&e));
    }

    #[test]
    fn goal_scope_json_shape() {
        let id = Uuid::nil();
        assert_eq!(
            serde_json::to_string(&GoalScope::All).unwrap(),
            r#"{"type":"all"}"#
        );
        assert_eq!(
            serde_json::to_string(&GoalScope::Project(id)).unwrap(),
            format!(r#"{{"type":"project","id":"{id}"}}"#)
        );
    }
    fn pomodoro(entry: &TimeEntry) -> PomodoroSession {
        let mut s = PomodoroSession {
            id: Uuid::new_v4(),
            user_id: entry.user_id,
            block_id: "b1".into(),
            cycle_index: 1,
            cycles_per_long_break: 4,
            phase: PomodoroPhase::Focus,
            entry_id: Some(entry.id),
            focus_seconds: 25 * 60,
            short_seconds: 5 * 60,
            long_seconds: 20 * 60,
            due_at: None,
            paused: false,
            remaining_seconds: 25 * 60,
            version: 1,
            updated_at: t(9, 0),
        };
        s.sync_with_entry(entry, t(9, 0));
        s
    }

    #[test]
    fn pomodoro_due_follows_pauses_and_completion_advances_once() {
        let mut e = running();
        let mut s = pomodoro(&e);
        assert_eq!(s.due_at, Some(t(9, 25)));
        e.pause(t(9, 10)).unwrap();
        assert!(s.sync_with_entry(&e, t(9, 10)));
        assert!(s.paused && s.due_at.is_none());
        assert_eq!(s.remaining_seconds, 15 * 60);
        e.resume(t(9, 20)).unwrap();
        assert!(s.sync_with_entry(&e, t(9, 20)));
        assert_eq!(s.due_at, Some(t(9, 35)));
        // Unchanged entry: no version churn.
        let v = s.version;
        assert!(!s.sync_with_entry(&e, t(9, 21)));
        assert_eq!(s.version, v);
        e.stop(t(9, 35)).unwrap();
        assert!(s.sync_with_entry(&e, t(9, 35)));
        assert!(s.break_ready());
        assert_eq!(s.cycle_index, 2);
        assert_eq!(s.break_phase(), PomodoroPhase::ShortBreak);
        s.start_break(t(9, 36)).unwrap();
        assert_eq!(s.phase, PomodoroPhase::ShortBreak);
        assert_eq!(s.due_at, Some(t(9, 41)));
        s.finish_break(t(9, 41));
        assert_eq!(s.phase, PomodoroPhase::Idle);
        assert_eq!(s.cycle_index, 2);
        assert!(!s.break_ready());
    }

    #[test]
    fn pomodoro_early_stop_and_delete_cancel_without_counting() {
        let mut e = running();
        let mut s = pomodoro(&e);
        e.stop(t(9, 10)).unwrap();
        assert!(s.sync_with_entry(&e, t(9, 10)));
        assert_eq!(s.phase, PomodoroPhase::Idle);
        assert_eq!(s.cycle_index, 1);
        assert!(!s.break_ready());
        assert!(s.start_break(t(9, 11)).is_err());

        let mut e = running();
        let mut s = pomodoro(&e);
        e.deleted_at = Some(t(9, 5));
        assert!(s.sync_with_entry(&e, t(9, 5)));
        assert_eq!(s.cycle_index, 1);
        assert_eq!(s.remaining_seconds, 25 * 60);
    }

    #[test]
    fn pomodoro_fourth_block_wraps_to_a_long_break() {
        let mut e = running();
        let mut s = pomodoro(&e);
        s.cycle_index = 4;
        e.stop(t(9, 25)).unwrap();
        s.sync_with_entry(&e, t(9, 25));
        assert_eq!(s.cycle_index, 1);
        assert_eq!(s.break_phase(), PomodoroPhase::LongBreak);
        s.start_break(t(9, 25)).unwrap();
        assert_eq!(s.phase, PomodoroPhase::LongBreak);
        assert_eq!(s.due_at, Some(t(9, 45)));
        assert!(s.skip_break(t(9, 30)).unwrap());
        assert_eq!(s.phase, PomodoroPhase::Idle);
        assert!(
            PomodoroSession::validate_config("bad id!", 60, 60, 60, 4).is_err()
                && PomodoroSession::validate_config("ok-1", 0, 60, 60, 4).is_err()
                && PomodoroSession::validate_config("ok-1", 60, 60, 60, 4).is_ok()
        );
        let json = serde_json::to_value(&s).unwrap();
        assert!(json.get("user_id").is_none());
        assert_eq!(json["phase"], "idle");
    }
}

#[cfg(test)]
mod badge_and_split_tests {
    use super::*;
    use chrono::{Duration, TimeZone};

    #[test]
    fn synced_icons_are_strict_unless_unchanged() {
        // Unchanged legacy token: kept.
        assert_eq!(
            normalize_synced_icon("icon", Some("legacy-tok"), Some("legacy-tok"))
                .unwrap()
                .as_deref(),
            Some("legacy-tok")
        );
        // New or changed values must be a Material key or a single emoji.
        assert!(normalize_synced_icon("icon", Some("legacy-tok"), None).is_err());
        assert!(normalize_synced_icon("icon", Some("two words"), Some("bolt")).is_err());
        assert!(normalize_synced_icon("icon", Some("🎯🎯"), Some("bolt")).is_err());
        assert_eq!(
            normalize_synced_icon("icon", Some("bolt"), Some("legacy-tok"))
                .unwrap()
                .as_deref(),
            Some("bolt")
        );
        assert_eq!(
            normalize_synced_icon("icon", None, Some("bolt")).unwrap(),
            None
        );
        assert_eq!(
            normalize_synced_icon("icon", Some(" "), None).unwrap(),
            None
        );
    }

    #[test]
    fn pomodoro_revert_completion_steps_the_cycle_back() {
        let t = |h: u32, m: u32| Utc.with_ymd_and_hms(2026, 3, 2, h, m, 0).unwrap();
        let mut s = PomodoroSession {
            id: Uuid::new_v4(),
            user_id: Uuid::new_v4(),
            block_id: "b".into(),
            cycle_index: 1,
            cycles_per_long_break: 4,
            phase: PomodoroPhase::Focus,
            entry_id: None,
            focus_seconds: 1500,
            short_seconds: 300,
            long_seconds: 900,
            due_at: Some(t(9, 25)),
            paused: false,
            remaining_seconds: 1500,
            version: 1,
            updated_at: t(9, 0),
        };
        s.complete_focus(t(9, 25));
        assert_eq!(s.cycle_index, 2);
        assert!(s.break_ready());
        s.revert_completion(t(9, 40));
        assert_eq!(s.cycle_index, 1);
        assert_eq!(s.phase, PomodoroPhase::Idle);
        assert_eq!(s.remaining_seconds, 1500);
        assert!(!s.break_ready());
        // Wrapped after the last block of the set: back to the last block.
        s.cycle_index = 4;
        s.complete_focus(t(10, 0));
        assert_eq!(s.cycle_index, 1);
        s.revert_completion(t(10, 1));
        assert_eq!(s.cycle_index, 4);
    }

    #[test]
    fn normalize_icon_accepts_material_keys_and_single_emoji() {
        for ok in [
            "bolt",
            "code",
            "menu_book",
            "a1_b2",
            "🎯",
            "👩🏽‍💻",
            "🇩🇴",
            "❤️",
            "1️⃣",
            "🗣️",
            "👨‍👩‍👧‍👦",
            "☕",
        ] {
            assert_eq!(
                normalize_icon("icon", Some(ok)).unwrap().as_deref(),
                Some(ok),
                "{ok}"
            );
        }
        assert_eq!(normalize_icon("icon", Some("  ")).unwrap(), None);
        assert_eq!(normalize_icon("icon", None).unwrap(), None);
        assert_eq!(
            normalize_icon("icon", Some(" 🎯 ")).unwrap().as_deref(),
            Some("🎯")
        );
        for bad in [
            "🎯🎯",
            "🇩🇴🇺🇸",
            "deep work",
            "Bolt",
            "menu-book",
            "a",
            "é",
            "字",
            "\u{7}",
            "🎯\u{0}",
            "😀\u{200B}",
            "x😀",
            &"a".repeat(33),
        ] {
            let bad = if bad == "a" { "A" } else { bad };
            assert!(normalize_icon("icon", Some(bad)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn stored_icons_from_older_builds_survive_edits() {
        // Older builds accepted any short token without whitespace.
        let mut tag = Tag {
            id: Uuid::new_v4(),
            user_id: Uuid::new_v4(),
            name: "Legacy".into(),
            color: None,
            icon: Some("🎯🎯".into()),
            archived: false,
            revision: 1,
            updated_at: Utc::now(),
            deleted_at: None,
        };
        tag.validate().unwrap();
        assert_eq!(tag.icon.as_deref(), Some("🎯🎯"));
        let old: Tag = serde_json::from_str(&format!(
            r#"{{"id":"{}","name":"x","updated_at":"2026-01-01T00:00:00Z"}}"#,
            Uuid::new_v4()
        ))
        .unwrap();
        assert_eq!(old.icon, None);
    }

    fn at(h: u32, m: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 15, h, m, 0).unwrap()
    }

    fn paused_entry() -> TimeEntry {
        // 09:00–10:00, pause, 10:30–11:00, pause, 11:15–12:00.
        let mut e = TimeEntry::completed(
            Uuid::new_v4(),
            Uuid::new_v4(),
            EntryFields {
                description: "Write".into(),
                notes: "keep me".into(),
                project_id: Some(Uuid::new_v4()),
                tag_ids: vec![Uuid::new_v4()],
                ..Default::default()
            },
            EntryKind::Logged,
            at(9, 0),
            at(12, 0),
            at(12, 0),
        )
        .unwrap();
        e.segments = vec![
            TimerSegment::closed(at(9, 0), at(10, 0)),
            TimerSegment::closed(at(10, 30), at(11, 0)),
            TimerSegment::closed(at(11, 15), at(12, 0)),
        ];
        e.normalize();
        e.validate().unwrap();
        e
    }

    #[test]
    fn split_inside_a_segment_keeps_pauses_on_both_sides() {
        let e = paused_entry();
        let total = e.elapsed_ms(at(13, 0));
        let id2 = Uuid::new_v4();
        let (a, b) = e.split_at(at(10, 45), id2, at(13, 0)).unwrap();
        assert_eq!(a.id, e.id);
        assert_eq!(a.notes, "keep me");
        assert_eq!(
            a.segments,
            vec![
                TimerSegment::closed(at(9, 0), at(10, 0)),
                TimerSegment::closed(at(10, 30), at(10, 45)),
            ]
        );
        assert_eq!(a.end_time, Some(at(10, 45)));
        assert_eq!(b.id, id2);
        assert_eq!(b.notes, "");
        assert_eq!(b.description, "Write");
        assert_eq!(b.project_id, e.project_id);
        assert_eq!(b.tag_ids, e.tag_ids);
        assert_eq!(b.kind, EntryKind::Logged);
        assert_eq!(
            b.segments,
            vec![
                TimerSegment::closed(at(10, 45), at(11, 0)),
                TimerSegment::closed(at(11, 15), at(12, 0)),
            ]
        );
        assert_eq!(b.start_time, at(10, 45));
        assert_eq!(a.elapsed_ms(at(13, 0)) + b.elapsed_ms(at(13, 0)), total);
    }

    #[test]
    fn split_in_a_pause_moves_whole_segments() {
        let e = paused_entry();
        let (a, b) = e.split_at(at(10, 10), Uuid::new_v4(), at(13, 0)).unwrap();
        assert_eq!(a.segments.len(), 1);
        assert_eq!(a.end_time, Some(at(10, 0)));
        assert_eq!(b.segments.len(), 2);
        assert_eq!(b.start_time, at(10, 30));
    }

    #[test]
    fn split_rejects_edges_and_active_timers() {
        let e = paused_entry();
        assert!(e.split_at(at(9, 0), Uuid::new_v4(), at(13, 0)).is_err());
        assert!(e.split_at(at(12, 0), Uuid::new_v4(), at(13, 0)).is_err());
        assert!(e.split_at(at(8, 0), Uuid::new_v4(), at(13, 0)).is_err());
        let running = TimeEntry::start_running(
            Uuid::new_v4(),
            Uuid::new_v4(),
            EntryFields::default(),
            at(9, 0),
            at(9, 0),
        );
        assert!(
            running
                .split_at(at(9, 0) + Duration::minutes(1), Uuid::new_v4(), at(10, 0))
                .is_err()
        );
    }
}
