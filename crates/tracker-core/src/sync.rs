//! Delta-sync protocol.
//!
//! * The server keeps a per-user, strictly monotonic `seq` log. `pull` returns
//!   every change with `seq > since_seq` (compacted to the latest state of each
//!   entity), so clients only need to remember one integer.
//! * Every entity carries a `revision`. A client pushes a change together with
//!   the `base_revision` it edited. If that equals the server revision the change
//!   applies and the server assigns `revision + 1`.
//! * Otherwise it is a conflict, resolved deterministically by last-writer-wins
//!   on `updated_at` (clamped to server time); ties keep the server version.
//!   Either way the conflict is reported back with the winning payload.
//! * Pushes are idempotent: each change has a client-generated `change_id` and
//!   replays return the original result without re-applying.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::CoreResult;
use crate::models::{Client, Goal, Project, QuickActivity, SettingsRecord, Tag, Task, TimeEntry};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncEntityType {
    Client,
    Project,
    Task,
    Tag,
    QuickActivity,
    TimeEntry,
    Goal,
    Settings,
    /// Live-only notice for Pomodoro transitions (SSE). Never written to the
    /// sync log nor accepted in a push, hence absent from [`Self::ALL`].
    PomodoroSession,
}

impl SyncEntityType {
    pub const ALL: [SyncEntityType; 8] = [
        Self::Client,
        Self::Project,
        Self::Task,
        Self::Tag,
        Self::QuickActivity,
        Self::TimeEntry,
        Self::Goal,
        Self::Settings,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Client => "client",
            Self::Project => "project",
            Self::Task => "task",
            Self::Tag => "tag",
            Self::QuickActivity => "quick_activity",
            Self::TimeEntry => "time_entry",
            Self::Goal => "goal",
            Self::Settings => "settings",
            Self::PomodoroSession => "pomodoro_session",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|t| t.as_str() == s)
    }

    /// Order in which pushed changes are applied so references resolve
    /// (clients before projects before tasks before entries …).
    pub fn apply_order(self) -> u8 {
        match self {
            Self::Settings => 0,
            Self::Client => 1,
            Self::Project => 2,
            Self::Task => 3,
            Self::Tag => 4,
            Self::QuickActivity => 5,
            Self::Goal => 6,
            Self::TimeEntry => 7,
            Self::PomodoroSession => 8,
        }
    }
}

/// Common accessors every synchronised entity provides.
pub trait SyncEntity {
    const ENTITY_TYPE: SyncEntityType;
    fn entity_id(&self) -> Uuid;
    fn owner_id(&self) -> Uuid;
    fn revision(&self) -> i64;
    fn set_revision(&mut self, revision: i64);
    fn updated_at(&self) -> DateTime<Utc>;
    fn set_updated_at(&mut self, at: DateTime<Utc>);
    fn deleted_at(&self) -> Option<DateTime<Utc>>;
    fn set_deleted_at(&mut self, at: Option<DateTime<Utc>>);
    /// Force ownership / identity (never trust a pushed payload for these).
    fn set_identity(&mut self, id: Uuid, owner: Uuid);
    /// Validate and normalise.
    fn check(&mut self) -> CoreResult<()>;
}

macro_rules! sync_entity {
    ($ty:ty, $kind:expr, $check:expr) => {
        impl SyncEntity for $ty {
            const ENTITY_TYPE: SyncEntityType = $kind;
            fn entity_id(&self) -> Uuid {
                self.id
            }
            fn owner_id(&self) -> Uuid {
                self.user_id
            }
            fn revision(&self) -> i64 {
                self.revision
            }
            fn set_revision(&mut self, revision: i64) {
                self.revision = revision;
            }
            fn updated_at(&self) -> DateTime<Utc> {
                self.updated_at
            }
            fn set_updated_at(&mut self, at: DateTime<Utc>) {
                self.updated_at = at;
            }
            fn deleted_at(&self) -> Option<DateTime<Utc>> {
                self.deleted_at
            }
            fn set_deleted_at(&mut self, at: Option<DateTime<Utc>>) {
                self.deleted_at = at;
            }
            fn set_identity(&mut self, id: Uuid, owner: Uuid) {
                self.id = id;
                self.user_id = owner;
            }
            #[allow(clippy::redundant_closure_call)]
            fn check(&mut self) -> CoreResult<()> {
                ($check)(self)
            }
        }
    };
}

sync_entity!(Client, SyncEntityType::Client, |s: &mut Client| s
    .validate());
sync_entity!(Project, SyncEntityType::Project, |s: &mut Project| s
    .validate());
sync_entity!(Task, SyncEntityType::Task, |s: &mut Task| s.validate());
sync_entity!(Tag, SyncEntityType::Tag, |s: &mut Tag| s.validate());
sync_entity!(
    QuickActivity,
    SyncEntityType::QuickActivity,
    |s: &mut QuickActivity| s.validate()
);
sync_entity!(Goal, SyncEntityType::Goal, |s: &mut Goal| s.validate());
sync_entity!(TimeEntry, SyncEntityType::TimeEntry, |s: &mut TimeEntry| {
    s.normalize();
    s.validate()
});

impl SyncEntity for SettingsRecord {
    const ENTITY_TYPE: SyncEntityType = SyncEntityType::Settings;
    fn entity_id(&self) -> Uuid {
        self.user_id
    }
    fn owner_id(&self) -> Uuid {
        self.user_id
    }
    fn revision(&self) -> i64 {
        self.revision
    }
    fn set_revision(&mut self, revision: i64) {
        self.revision = revision;
    }
    fn updated_at(&self) -> DateTime<Utc> {
        self.updated_at
    }
    fn set_updated_at(&mut self, at: DateTime<Utc>) {
        self.updated_at = at;
    }
    fn deleted_at(&self) -> Option<DateTime<Utc>> {
        None
    }
    fn set_deleted_at(&mut self, _at: Option<DateTime<Utc>>) {}
    fn set_identity(&mut self, _id: Uuid, owner: Uuid) {
        self.user_id = owner;
    }
    fn check(&mut self) -> CoreResult<()> {
        self.settings.validate()
    }
}

/// A client-side change to push.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncChange {
    /// Client-generated idempotency key.
    pub change_id: Uuid,
    pub entity_type: SyncEntityType,
    pub entity_id: Uuid,
    /// Server revision the client edited; `None` for a brand-new entity.
    #[serde(default)]
    pub base_revision: Option<i64>,
    #[serde(default)]
    pub deleted: bool,
    /// Full entity JSON (required unless `deleted`).
    #[serde(default)]
    pub payload: Option<serde_json::Value>,
    pub updated_at: DateTime<Utc>,
}

/// A change as recorded in the server's sync log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncRecord {
    pub seq: i64,
    pub entity_type: SyncEntityType,
    pub entity_id: Uuid,
    pub revision: i64,
    pub deleted: bool,
    pub payload: serde_json::Value,
    pub updated_at: DateTime<Utc>,
    /// Device that produced the change (None for REST edits).
    pub client_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SyncPullRequest {
    #[serde(default)]
    pub since_seq: i64,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncPullResponse {
    pub changes: Vec<SyncRecord>,
    /// Pass back as `since_seq` next time.
    pub next_seq: i64,
    pub has_more: bool,
    pub server_time: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncPushRequest {
    /// Stable device identifier.
    pub client_id: String,
    pub changes: Vec<SyncChange>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncApplyStatus {
    Applied,
    Unchanged,
    Conflict,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncAck {
    pub change_id: Uuid,
    pub entity_type: SyncEntityType,
    pub entity_id: Uuid,
    pub status: SyncApplyStatus,
    /// Revision now stored on the server (0 when the entity does not exist).
    pub revision: i64,
    pub seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictResolution {
    ClientWins,
    ServerWins,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncConflict {
    pub change_id: Uuid,
    pub entity_type: SyncEntityType,
    pub entity_id: Uuid,
    pub base_revision: Option<i64>,
    pub server_revision: i64,
    pub resolution: ConflictResolution,
    /// The winning (now current) server payload.
    pub server_payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SyncPushResponse {
    pub results: Vec<SyncAck>,
    pub conflicts: Vec<SyncConflict>,
    pub server_seq: i64,
    pub server_time: DateTime<Utc>,
}

/// Server-side version of an entity used to decide a push.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerVersion {
    pub revision: i64,
    pub updated_at: DateTime<Utc>,
    pub deleted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncDecision {
    /// Entity unknown to the server: create it.
    Create,
    /// Base revision matches: apply on top.
    Apply,
    /// Nothing to do (e.g. deleting something already deleted / unknown).
    Noop,
    /// Revisions diverged; resolution says who wins.
    Conflict(ConflictResolution),
}

/// Deterministic decision for one change. `change_updated_at` must already be
/// clamped to server time by the caller (see [`clamp_client_time`]).
pub fn decide(
    server: Option<ServerVersion>,
    change: &SyncChange,
    change_updated_at: DateTime<Utc>,
) -> SyncDecision {
    match server {
        None if change.deleted => SyncDecision::Noop,
        None => SyncDecision::Create,
        Some(s) if change.deleted && s.deleted => SyncDecision::Noop,
        Some(s) if change.base_revision == Some(s.revision) => SyncDecision::Apply,
        Some(s) if change_updated_at > s.updated_at => {
            SyncDecision::Conflict(ConflictResolution::ClientWins)
        }
        Some(_) => SyncDecision::Conflict(ConflictResolution::ServerWins),
    }
}

/// Client clocks may run ahead; never let a future timestamp win LWW.
pub fn clamp_client_time(client: DateTime<Utc>, server_now: DateTime<Utc>) -> DateTime<Utc> {
    client.min(server_now)
}

/// Sorts changes into dependency order, keeping the client order otherwise.
pub fn sort_for_apply(changes: &mut [SyncChange]) {
    changes.sort_by_key(|c| c.entity_type.apply_order());
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn change(base: Option<i64>, deleted: bool) -> SyncChange {
        SyncChange {
            change_id: Uuid::new_v4(),
            entity_type: SyncEntityType::Project,
            entity_id: Uuid::new_v4(),
            base_revision: base,
            deleted,
            payload: None,
            updated_at: Utc.with_ymd_and_hms(2026, 1, 1, 12, 0, 0).unwrap(),
        }
    }

    #[test]
    fn decisions_are_deterministic() {
        let t = |h| Utc.with_ymd_and_hms(2026, 1, 1, h, 0, 0).unwrap();
        let sv = |rev, h| {
            Some(ServerVersion {
                revision: rev,
                updated_at: t(h),
                deleted: false,
            })
        };
        assert_eq!(
            decide(None, &change(None, false), t(12)),
            SyncDecision::Create
        );
        assert_eq!(decide(None, &change(None, true), t(12)), SyncDecision::Noop);
        assert_eq!(
            decide(sv(3, 10), &change(Some(3), false), t(12)),
            SyncDecision::Apply
        );
        assert_eq!(
            decide(sv(4, 10), &change(Some(3), false), t(12)),
            SyncDecision::Conflict(ConflictResolution::ClientWins)
        );
        assert_eq!(
            decide(sv(4, 13), &change(Some(3), false), t(12)),
            SyncDecision::Conflict(ConflictResolution::ServerWins)
        );
        // Ties keep the server version.
        assert_eq!(
            decide(sv(4, 12), &change(Some(3), false), t(12)),
            SyncDecision::Conflict(ConflictResolution::ServerWins)
        );
        assert_eq!(clamp_client_time(t(15), t(12)), t(12));
    }

    #[test]
    fn apply_order_puts_references_first() {
        let mut v = vec![change(None, false), change(None, false)];
        v[0].entity_type = SyncEntityType::TimeEntry;
        v[1].entity_type = SyncEntityType::Client;
        sort_for_apply(&mut v);
        assert_eq!(v[0].entity_type, SyncEntityType::Client);
        assert_eq!(
            SyncEntityType::parse("quick_activity"),
            Some(SyncEntityType::QuickActivity)
        );
    }
}
