//! # tracker-storage
//!
//! SQLite persistence shared by the offline-first Tauri app (desktop/Android)
//! and the lightweight sync server. No external database is needed: one file,
//! WAL journal, foreign keys on, `busy_timeout` set.
//!
//! Writes go through a dedicated single-connection pool so SQLite never has to
//! upgrade concurrent read locks (no `SQLITE_BUSY` storms); reads use a
//! separate pool and see every committed write thanks to WAL.
//!
//! Every mutation of a synchronised entity appends to `sync_log` in the same
//! transaction and, after commit, broadcasts a [`ChangeNotice`] (used for SSE).

mod account;
mod backup;
mod catalog;
mod entries;
mod error;
mod insights;
mod pomodoro;
mod record;
mod seed;
mod settings;
mod sync;
mod users;

use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use serde::Serialize;
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteConnection, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous,
};
use sqlx::{Sqlite, SqlitePool, Transaction};
use tokio::sync::broadcast;
use tracker_core::sync::SyncEntityType;
use uuid::Uuid;

pub use account::{AuthCheck, REGISTRATION_OPEN_KEY};
pub use error::{StorageError, StorageResult};
pub use seed::STARTER_ACTIVITIES;
pub use users::{
    GOOGLE_LINK_REQUIRED, GoogleSignIn, NewUser, OAuthState, PasswordUser, RefreshRotation,
    SUPABASE_EMAIL_UNVERIFIED, SignupPolicy, SupabaseSignIn,
};

/// Latest full schema (fresh databases).
const SCHEMA_LATEST: &str = include_str!("schema.sql");
/// v1 → v2: refresh-token TTL and Wear OS action receipts.
const MIGRATION_V2: &str = "
ALTER TABLE refresh_tokens ADD COLUMN ttl_seconds INTEGER;
CREATE TABLE IF NOT EXISTS wear_action_receipts (
    user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_action_id TEXT NOT NULL,
    action           TEXT NOT NULL,
    entry_id         TEXT,
    created_entry_id TEXT,
    created_at       INTEGER NOT NULL,
    PRIMARY KEY (user_id, client_action_id)
);
CREATE INDEX IF NOT EXISTS wear_action_receipts_recent_idx ON wear_action_receipts(user_id, created_at);
CREATE INDEX IF NOT EXISTS wear_pairing_user_idx ON wear_pairing_codes(user_id);
";
/// v2 → v3 (accounts & administration): columns added only when missing,
/// so the step is idempotent (also run on fresh databases, where it is a
/// no-op).
const MIGRATION_V3_COLUMNS: [(&str, &str, &str); 6] = [
    ("users", "is_admin", "INTEGER NOT NULL DEFAULT 0"),
    ("users", "disabled_at", "INTEGER"),
    ("users", "last_active_at", "INTEGER"),
    (
        "users",
        "must_change_password",
        "INTEGER NOT NULL DEFAULT 0",
    ),
    (
        "refresh_tokens",
        "device_kind",
        "TEXT NOT NULL DEFAULT 'unknown'",
    ),
    ("refresh_tokens", "last_used_at", "INTEGER"),
];
const MIGRATION_V3_TABLES: &str = "
CREATE TABLE IF NOT EXISTS server_config (
    key        TEXT PRIMARY KEY NOT NULL,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
";
/// v3 → v4: browser Google-link flow (idempotent, like v3).
const MIGRATION_V4_COLUMNS: [(&str, &str, &str); 1] = [("oauth_states", "link_user_id", "TEXT")];
/// v4 → v5: server-side Pomodoro sessions (additive, idempotent).
const MIGRATION_V5: &str = "
CREATE TABLE IF NOT EXISTS pomodoro_sessions (
    id                    TEXT PRIMARY KEY NOT NULL,
    user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    block_id              TEXT NOT NULL,
    cycle_index           INTEGER NOT NULL,
    cycles_per_long_break INTEGER NOT NULL DEFAULT 4,
    phase                 TEXT NOT NULL CHECK (phase IN ('idle', 'focus', 'short_break', 'long_break')),
    entry_id              TEXT,
    focus_seconds         INTEGER NOT NULL,
    short_seconds         INTEGER NOT NULL,
    long_seconds          INTEGER NOT NULL,
    due_at                INTEGER,
    paused                INTEGER NOT NULL DEFAULT 0,
    remaining_seconds     INTEGER NOT NULL,
    version               INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL,
    UNIQUE (user_id, block_id)
);
CREATE INDEX IF NOT EXISTS pomodoro_due_idx ON pomodoro_sessions(phase, paused, due_at);
CREATE INDEX IF NOT EXISTS pomodoro_user_idx ON pomodoro_sessions(user_id, updated_at);
CREATE INDEX IF NOT EXISTS pomodoro_entry_idx ON pomodoro_sessions(user_id, entry_id) WHERE entry_id IS NOT NULL;
";
/// v5 → v6: optional badge on tags (additive, idempotent). The value also
/// lives in the JSON `data`; the column keeps it queryable.
const MIGRATION_V6_COLUMNS: [(&str, &str, &str); 1] = [("tags", "icon", "TEXT")];
/// v6 → v7: Supabase Auth identities (additive, idempotent).
const MIGRATION_V7_COLUMNS: [(&str, &str, &str); 1] = [("users", "supabase_sub", "TEXT")];
const MIGRATION_V7_INDEX: &str = "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_supabase_sub ON users(supabase_sub) WHERE supabase_sub IS NOT NULL;";
/// v7 → v8: exact instant of Wear bookmarks on their receipt (additive,
/// idempotent; older receipts keep `NULL` and never reach `hilo.m`).
const MIGRATION_V8_COLUMNS: [(&str, &str, &str); 1] =
    [("wear_action_receipts", "marked_at_ms", "INTEGER")];
const MIGRATION_V8_INDEX: &str = "CREATE INDEX IF NOT EXISTS wear_action_receipts_marks_idx ON wear_action_receipts(user_id, marked_at_ms) WHERE marked_at_ms IS NOT NULL;";
const SCHEMA_VERSION: i64 = 8;

/// Broadcast after every committed change (one per sync-log row).
#[derive(Debug, Clone, Serialize)]
pub struct ChangeNotice {
    pub user_id: Uuid,
    pub seq: i64,
    pub entity_type: SyncEntityType,
    pub entity_id: Uuid,
    pub revision: i64,
    pub deleted: bool,
    pub client_id: Option<String>,
}

#[derive(Clone)]
pub struct Store {
    read: SqlitePool,
    write: SqlitePool,
    events: broadcast::Sender<ChangeNotice>,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store").finish_non_exhaustive()
    }
}

impl Store {
    /// Opens (creating if needed) the database at `path` and runs migrations.
    pub async fn open(path: impl AsRef<Path>) -> StorageResult<Self> {
        let path = path.as_ref();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            tokio::fs::create_dir_all(parent).await?;
        }
        let base = SqliteConnectOptions::from_str("sqlite://")
            .map_err(|e| StorageError::Migration(e.to_string()))?
            .filename(path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .foreign_keys(true)
            .busy_timeout(Duration::from_secs(10))
            .pragma("temp_store", "memory");
        let write = SqlitePoolOptions::new()
            .max_connections(1)
            .acquire_timeout(Duration::from_secs(30))
            .connect_with(base.clone())
            .await?;
        let store_events = broadcast::channel(1024).0;
        migrate(&write).await?;
        let read = SqlitePoolOptions::new()
            .max_connections(8)
            .acquire_timeout(Duration::from_secs(30))
            .connect_with(base)
            .await?;
        Ok(Self {
            read,
            write,
            events: store_events,
        })
    }

    /// Subscribe to committed changes (all users; filter by `user_id`).
    pub fn subscribe(&self) -> broadcast::Receiver<ChangeNotice> {
        self.events.subscribe()
    }

    pub async fn close(&self) {
        self.write.close().await;
        self.read.close().await;
    }

    /// Cheap liveness probe.
    pub async fn ping(&self) -> StorageResult<()> {
        sqlx::query("SELECT 1").execute(&self.read).await?;
        Ok(())
    }

    /// Starts a write transaction with `BEGIN IMMEDIATE`, taking the write
    /// lock up front so it never has to be upgraded mid-transaction (which
    /// can fail with `SQLITE_BUSY` while an online backup or another
    /// process holds the database).
    pub(crate) async fn begin(&self) -> StorageResult<WriteTx> {
        Ok(WriteTx {
            tx: self.write.begin_with("BEGIN IMMEDIATE").await?,
            notices: Vec::new(),
            events: self.events.clone(),
        })
    }

    pub(crate) async fn reader(&self) -> StorageResult<sqlx::pool::PoolConnection<Sqlite>> {
        Ok(self.read.acquire().await?)
    }
}

async fn migrate(pool: &SqlitePool) -> StorageResult<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *tx)
        .await?;
    let step = |sql: &'static str| sqlx::raw_sql(sql);
    if version < 1 {
        step(SCHEMA_LATEST)
            .execute(&mut *tx)
            .await
            .map_err(|e| StorageError::Migration(e.to_string()))?;
    } else if version < 2 {
        step(MIGRATION_V2)
            .execute(&mut *tx)
            .await
            .map_err(|e| StorageError::Migration(e.to_string()))?;
    }
    if version < 3 {
        migrate_v3(&mut tx).await?;
    }
    if version < 4 {
        add_missing_columns(&mut tx, &MIGRATION_V4_COLUMNS).await?;
    }
    if version < 5 {
        step(MIGRATION_V5)
            .execute(&mut *tx)
            .await
            .map_err(|e| StorageError::Migration(e.to_string()))?;
    }
    if version < 6 {
        add_missing_columns(&mut tx, &MIGRATION_V6_COLUMNS).await?;
        // Backfill from the JSON payload (tags restored from newer backups).
        sqlx::raw_sql(
            "UPDATE tags SET icon = json_extract(data, '$.icon')
             WHERE icon IS NULL AND json_valid(data) AND json_type(data, '$.icon') = 'text'",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| StorageError::Migration(e.to_string()))?;
    }
    if version < 7 {
        add_missing_columns(&mut tx, &MIGRATION_V7_COLUMNS).await?;
        step(MIGRATION_V7_INDEX)
            .execute(&mut *tx)
            .await
            .map_err(|e| StorageError::Migration(e.to_string()))?;
    }
    if version < 8 {
        add_missing_columns(&mut tx, &MIGRATION_V8_COLUMNS).await?;
        step(MIGRATION_V8_INDEX)
            .execute(&mut *tx)
            .await
            .map_err(|e| StorageError::Migration(e.to_string()))?;
    }
    if version > SCHEMA_VERSION {
        return Err(StorageError::Migration(format!(
            "database schema v{version} is newer than this build (v{SCHEMA_VERSION})"
        )));
    }
    sqlx::raw_sql(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn migrate_v3(conn: &mut SqliteConnection) -> StorageResult<()> {
    let fail = |e: sqlx::Error| StorageError::Migration(e.to_string());
    add_missing_columns(conn, &MIGRATION_V3_COLUMNS).await?;
    sqlx::raw_sql(MIGRATION_V3_TABLES)
        .execute(&mut *conn)
        .await
        .map_err(fail)?;
    Ok(())
}

/// Adds each `(table, column, declaration)` that is not present yet.
async fn add_missing_columns(
    conn: &mut SqliteConnection,
    columns: &[(&str, &str, &str)],
) -> StorageResult<()> {
    let fail = |e: sqlx::Error| StorageError::Migration(e.to_string());
    for &(table, column, decl) in columns {
        let present: i64 = sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?"
        ))
        .bind(column)
        .fetch_one(&mut *conn)
        .await
        .map_err(fail)?;
        if present == 0 {
            sqlx::raw_sql(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"))
                .execute(&mut *conn)
                .await
                .map_err(fail)?;
        }
    }
    Ok(())
}

/// A write transaction that broadcasts its change notices only after commit.
pub(crate) struct WriteTx {
    tx: Transaction<'static, Sqlite>,
    notices: Vec<ChangeNotice>,
    events: broadcast::Sender<ChangeNotice>,
}

impl WriteTx {
    pub(crate) fn conn(&mut self) -> &mut SqliteConnection {
        &mut self.tx
    }

    pub(crate) fn notify(&mut self, notice: ChangeNotice) {
        self.notices.push(notice);
    }

    pub(crate) async fn commit(self) -> StorageResult<()> {
        self.tx.commit().await?;
        for n in self.notices {
            // No subscribers is fine.
            let _ = self.events.send(n);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn user_version(store: &Store) -> i64 {
        sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&store.read)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn v4_database_gains_pomodoro_sessions_idempotently() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        // Simulate a v4 database (before Pomodoro).
        sqlx::raw_sql("DROP TABLE pomodoro_sessions; PRAGMA user_version = 4;")
            .execute(&store.write)
            .await
            .unwrap();
        store.close().await;

        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        let indexes: Vec<(String,)> = sqlx::query_as(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pomodoro_sessions' ORDER BY name",
        )
        .fetch_all(&store.read)
        .await
        .unwrap();
        let names: Vec<&str> = indexes.iter().map(|(n,)| n.as_str()).collect();
        assert!(names.contains(&"pomodoro_due_idx"), "{names:?}");
        store.close().await;
        // Re-running the migration on an up-to-date database is a no-op.
        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        store.close().await;
    }

    async fn has_column(store: &Store, table: &str, column: &str) -> bool {
        let n: i64 = sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?"
        ))
        .bind(column)
        .fetch_one(&store.read)
        .await
        .unwrap();
        n == 1
    }

    #[tokio::test]
    async fn v5_database_gains_tag_icons_idempotently() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        assert!(has_column(&store, "tags", "icon").await);
        let user = store
            .create_user(crate::NewUser {
                email: "v6@example.com".into(),
                password_hash: Some("x".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        // Simulate a v5 database: no `icon` column, but a tag whose JSON
        // carries one (restored from a newer backup) and an older plain tag.
        let tag = store
            .create_tag(
                user.id,
                tracker_core::api::TagInput {
                    name: "Focus".into(),
                    icon: Some("🎯".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let plain = store
            .create_tag(
                user.id,
                tracker_core::api::TagInput {
                    name: "Plain".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        sqlx::raw_sql("ALTER TABLE tags DROP COLUMN icon; PRAGMA user_version = 5;")
            .execute(&store.write)
            .await
            .unwrap();
        store.close().await;

        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        assert!(has_column(&store, "tags", "icon").await);
        let icon: Option<String> = sqlx::query_scalar("SELECT icon FROM tags WHERE id = ?")
            .bind(tag.id.to_string())
            .fetch_one(&store.read)
            .await
            .unwrap();
        assert_eq!(icon.as_deref(), Some("🎯"));
        let none: Option<String> = sqlx::query_scalar("SELECT icon FROM tags WHERE id = ?")
            .bind(plain.id.to_string())
            .fetch_one(&store.read)
            .await
            .unwrap();
        assert_eq!(none, None);
        let tags = store.list_tags(user.id).await.unwrap();
        assert_eq!(tags.len(), 2);
        store.close().await;
        // Idempotent on an up-to-date database.
        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        store.close().await;
    }
    #[tokio::test]
    async fn v6_database_gains_supabase_sub_idempotently() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let store = Store::open(&path).await.unwrap();
        assert!(has_column(&store, "users", "supabase_sub").await);
        store
            .create_user(crate::NewUser {
                email: "v7@example.com".into(),
                password_hash: Some("x".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        // Simulate a v6 database (before Supabase identities).
        sqlx::raw_sql(
            "DROP INDEX idx_users_supabase_sub; ALTER TABLE users DROP COLUMN supabase_sub; PRAGMA user_version = 6;",
        )
        .execute(&store.write)
        .await
        .unwrap();
        store.close().await;

        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        assert!(has_column(&store, "users", "supabase_sub").await);
        let index: Option<String> = sqlx::query_scalar(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_users_supabase_sub'",
        )
        .fetch_optional(&store.read)
        .await
        .unwrap();
        assert!(index.is_some());
        let user = store
            .find_user_by_email("v7@example.com")
            .await
            .unwrap()
            .unwrap()
            .user;
        let linked = store
            .sign_in_supabase(crate::SupabaseSignIn {
                sub: "sb-1".into(),
                email: "V7@example.com".into(),
                email_verified: true,
                display_name: None,
                avatar_url: None,
                timezone: None,
                auth_provider: tracker_core::models::AuthProvider::Google,
                policy: crate::SignupPolicy::default(),
                promote_if_verified_admin: false,
            })
            .await
            .unwrap();
        assert_eq!(linked.id, user.id);
        // The partial unique index refuses a second account with the same
        // subject (accounts without one are unaffected).
        let other = store
            .create_user(crate::NewUser {
                email: "other@example.com".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        let dup = sqlx::query("UPDATE users SET supabase_sub = 'sb-1' WHERE id = ?")
            .bind(other.id.to_string())
            .execute(&store.write)
            .await;
        assert!(dup.is_err());
        store.close().await;
        // Idempotent on an up-to-date database.
        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        store.close().await;
    }

    #[tokio::test]
    async fn v7_database_gains_bookmark_instants_idempotently() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        assert!(has_column(&store, "wear_action_receipts", "marked_at_ms").await);
        let user = store
            .create_user(crate::NewUser {
                email: "v8@example.com".into(),
                password_hash: Some("x".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        // Simulate a v7 database holding an older bookmark receipt.
        sqlx::raw_sql(
            "DROP INDEX wear_action_receipts_marks_idx; ALTER TABLE wear_action_receipts DROP COLUMN marked_at_ms; PRAGMA user_version = 7;",
        )
        .execute(&store.write)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO wear_action_receipts (user_id, client_action_id, action, created_at) VALUES (?, 'old-mark', 'bookmark', 1)",
        )
        .bind(user.id.to_string())
        .execute(&store.write)
        .await
        .unwrap();
        store.close().await;

        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        assert!(has_column(&store, "wear_action_receipts", "marked_at_ms").await);
        let kept: Option<i64> = sqlx::query_scalar(
            "SELECT marked_at_ms FROM wear_action_receipts WHERE client_action_id = 'old-mark'",
        )
        .fetch_one(&store.read)
        .await
        .unwrap();
        assert_eq!(kept, None);
        // Older receipts stay valid and the snapshot still builds.
        let snap = store
            .wear_snapshot(user.id, chrono::Utc::now())
            .await
            .unwrap();
        assert_eq!(snap.acked_action_ids, vec!["old-mark".to_string()]);
        assert!(snap.hilo.unwrap().m.is_empty());
        store.close().await;
        let store = Store::open(&path).await.unwrap();
        assert_eq!(user_version(&store).await, SCHEMA_VERSION);
        store.close().await;
    }
}
