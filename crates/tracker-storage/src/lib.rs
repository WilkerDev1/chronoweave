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
    SignupPolicy,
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
const SCHEMA_VERSION: i64 = 4;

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
