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

/// Validates a short emoji or icon key (e.g. `"🎯"` or `"code"`).
pub fn normalize_icon(field: &str, icon: Option<&str>) -> CoreResult<Option<String>> {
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
        self.icon = normalize_icon("icon", self.icon.as_deref())?;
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
        self.icon = normalize_icon("icon", self.icon.as_deref())?;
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
    pub fn validate(&mut self) -> CoreResult<()> {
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
        Ok(())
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
}
