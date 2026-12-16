//! Background delta-sync worker.
//!
//! The local SQLite store keeps its own `sync_log` (every committed mutation,
//! exactly like the server). A sync round is:
//!
//! 1. **Push** – read local log records after `book.local_seq`, compact them to
//!    the latest state per entity and `POST /api/v1/sync/push` them with the
//!    server revision we last saw (`book.server_rev`) as `base_revision`.
//!    Change ids are deterministic (UUIDv5 of device + local seq), so a retried
//!    push after a crash or timeout is idempotent on the server.
//! 2. **Pull** – `POST /api/v1/sync/pull` from `last_seq` and apply every
//!    change that did not originate here to the local store. Remote changes are
//!    applied through the store's own sync engine under the reserved client id
//!    [`REMOTE_CLIENT_ID`], so they are never pushed back, and with the local
//!    revision as base so the server version wins unless a newer local edit is
//!    still waiting to be pushed (last-writer-wins, same rule as the server).
//!
//! Rounds run periodically, shortly after any local mutation, on server push
//! (SSE `GET /api/v1/events`) and on demand ("Sincronizar ahora"). Progress and
//! tokens are persisted in `sync.json` (mode 0600) in the app-data dir.
//!
//! The worker reports through [`SyncObserver`]; the Tauri layer turns that into
//! the `chronoweave://sync-state` / `chronoweave://data-changed` events and
//! desktop notifications.

use std::collections::{BTreeSet, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;
use tracker_core::api::{AuthTokens, LoginRequest, RefreshRequest, WearPairCode};
use tracker_core::models::User;
use tracker_core::sync::{
    ConflictResolution, SyncApplyStatus, SyncChange, SyncConflict, SyncEntityType, SyncPullRequest,
    SyncPullResponse, SyncPushRequest, SyncPushResponse, SyncRecord,
};
use uuid::Uuid;

use crate::error::{CommandError, CommandResult};
use crate::local_engine::LocalEngine;
use crate::secure_fs;

/// Client id under which pulled server changes are written to the local log.
pub const REMOTE_CLIENT_ID: &str = "chronoweave-remote";
pub const SYNC_FILE: &str = "sync.json";
pub const EVENT_SYNC_STATE: &str = "chronoweave://sync-state";
pub const EVENT_DATA_CHANGED: &str = "chronoweave://data-changed";
pub const DEFAULT_INTERVAL_SECS: u64 = 60;
pub const MIN_INTERVAL_SECS: u64 = 15;
const MAX_BACKOFF_SECS: u64 = 300;
const PUSH_BATCH: u32 = 500;
const PULL_BATCH: u32 = 500;
const ROUND_TIMEOUT: Duration = Duration::from_secs(180);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const SSE_IDLE_TIMEOUT: Duration = Duration::from_secs(75);
const UI_DEBOUNCE: Duration = Duration::from_millis(200);
const LOCAL_SYNC_DEBOUNCE: Duration = Duration::from_millis(1500);
/// Namespace for deterministic change ids.
const CHANGE_NS: Uuid = Uuid::from_u128(0x6c3f_0b8e_5d1a_4f6e_9a37_c4d2_8e11_7a05);

// ===================================================================== config

/// Sync bookkeeping (not secret, but kept in the same private file so tokens
/// and progress are always written together).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SyncBook {
    /// Local sync-log seq already pushed (or skipped).
    #[serde(default)]
    pub local_seq: i64,
    /// Local log records up to this seq are only scanned, never pushed (the
    /// pristine starter data when the device adopts the server catalog).
    #[serde(default)]
    pub skip_until_local_seq: i64,
    /// Latest server revision seen per entity (`base_revision` for pushes).
    #[serde(default)]
    pub server_rev: HashMap<String, i64>,
    /// Latest local revision seen per entity (base when applying remote changes).
    #[serde(default)]
    pub local_rev: HashMap<String, i64>,
    /// First round with this account completed.
    #[serde(default)]
    pub linked: bool,
}

/// Contents of `sync.json` (mode 0600).
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncConfig {
    /// Stable device identifier sent with every push.
    pub client_id: String,
    #[serde(default)]
    pub server_url: Option<String>,
    #[serde(default)]
    pub access_token: Option<String>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    /// Server sync seq pulled so far.
    #[serde(default)]
    pub last_seq: i64,
    #[serde(default)]
    pub server_user_id: Option<Uuid>,
    #[serde(default)]
    pub account_email: Option<String>,
    #[serde(default = "default_interval")]
    pub interval_secs: u64,
    #[serde(default)]
    pub last_synced_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub book: SyncBook,
}

fn default_interval() -> u64 {
    DEFAULT_INTERVAL_SECS
}

impl std::fmt::Debug for SyncConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncConfig")
            .field("client_id", &self.client_id)
            .field("server_url", &self.server_url)
            .field(
                "access_token",
                &self.access_token.as_ref().map(|_| "<redacted>"),
            )
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "<redacted>"),
            )
            .field("last_seq", &self.last_seq)
            .field("server_user_id", &self.server_user_id)
            .finish_non_exhaustive()
    }
}

impl SyncConfig {
    pub fn new_device() -> Self {
        let platform = if cfg!(target_os = "android") {
            "android"
        } else {
            std::env::consts::OS
        };
        Self {
            client_id: format!("chronoweave-{platform}-{}", Uuid::new_v4().simple()),
            server_url: None,
            access_token: None,
            refresh_token: None,
            last_seq: 0,
            server_user_id: None,
            account_email: None,
            interval_secs: DEFAULT_INTERVAL_SECS,
            last_synced_at: None,
            book: SyncBook::default(),
        }
    }

    pub fn path(data_dir: &Path) -> PathBuf {
        data_dir.join(SYNC_FILE)
    }

    pub fn load_or_create(data_dir: &Path) -> std::io::Result<Self> {
        let path = Self::path(data_dir);
        match secure_fs::read_json::<Self>(&path) {
            Ok(Some(cfg)) => {
                secure_fs::restrict(&path)?;
                Ok(cfg)
            }
            Ok(None) => {
                let cfg = Self::new_device();
                cfg.save(data_dir)?;
                Ok(cfg)
            }
            Err(e) => {
                // Never crash the app on a corrupt file: keep a copy, start fresh.
                tracing::warn!(error = %e, "sync.json unreadable; starting unlinked");
                let _ = std::fs::rename(&path, data_dir.join("sync.json.corrupt"));
                let cfg = Self::new_device();
                cfg.save(data_dir)?;
                Ok(cfg)
            }
        }
    }

    pub fn save(&self, data_dir: &Path) -> std::io::Result<()> {
        secure_fs::write_json(&Self::path(data_dir), self)
    }

    pub fn is_configured(&self) -> bool {
        self.server_url.is_some() && self.access_token.is_some() && self.server_user_id.is_some()
    }

    pub fn credentials(&self) -> Option<Credentials> {
        Some(Credentials {
            server_url: self.server_url.clone()?,
            access_token: self.access_token.clone()?,
            refresh_token: self.refresh_token.clone(),
        })
    }

    /// Forget progress (new account or server).
    pub fn reset_progress(&mut self) {
        self.last_seq = 0;
        self.last_synced_at = None;
        self.book = SyncBook::default();
    }
}

/// Validates and normalises a server base URL (`http(s)://host[:port][/prefix]`).
pub fn normalize_server_url(raw: &str) -> CommandResult<String> {
    let url = raw.trim().trim_end_matches('/');
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or_else(|| {
            CommandError::invalid("server_url", "must start with http:// or https://")
        })?;
    let host = rest.split('/').next().unwrap_or_default();
    if host.is_empty() || host.contains(['@', ' ', '?', '#']) {
        return Err(CommandError::invalid("server_url", "invalid host"));
    }
    let url = url.strip_suffix("/api/v1").unwrap_or(url);
    Ok(url.to_string())
}

// ================================================================== transport

#[derive(Clone, PartialEq, Eq)]
pub struct Credentials {
    pub server_url: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("server_url", &self.server_url)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, thiserror::Error)]
pub enum SyncError {
    /// Network unreachable, timeout, 5xx, 429: retry later.
    #[error("offline: {0}")]
    Offline(String),
    /// Tokens rejected and refresh failed: the user must sign in again.
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("server error {status}: {message}")]
    Http { status: u16, message: String },
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("not configured")]
    NotConfigured,
    #[error("local store: {0}")]
    Local(#[from] CommandError),
}

impl From<tracker_storage::StorageError> for SyncError {
    fn from(e: tracker_storage::StorageError) -> Self {
        Self::Local(e.into())
    }
}

impl From<SyncError> for CommandError {
    fn from(e: SyncError) -> Self {
        match e {
            SyncError::Local(c) => c,
            SyncError::Offline(m) => CommandError::new("offline", m),
            SyncError::Unauthorized(m) => CommandError::new("unauthorized", m),
            SyncError::Http { message, .. } => CommandError::new("server_error", message),
            SyncError::Protocol(m) => CommandError::new("protocol", m),
            SyncError::NotConfigured => {
                CommandError::new("sync_not_configured", "sync is not configured")
            }
        }
    }
}

/// The two sync endpoints. Implemented over HTTP by [`HttpTransport`] (and
/// in-process in tests).
pub trait SyncTransport: Send + Sync {
    fn push(
        &self,
        req: SyncPushRequest,
    ) -> impl Future<Output = Result<SyncPushResponse, SyncError>> + Send;
    fn pull(
        &self,
        req: SyncPullRequest,
    ) -> impl Future<Output = Result<SyncPullResponse, SyncError>> + Send;
}

type RefreshHook = Arc<dyn Fn(&Credentials) + Send + Sync>;

/// HTTP client for `tracker-server` with transparent access-token refresh.
#[derive(Clone)]
pub struct HttpTransport {
    http: reqwest::Client,
    creds: Arc<RwLock<Option<Credentials>>>,
    refresh_lock: Arc<tokio::sync::Mutex<()>>,
    on_refresh: RefreshHook,
}

pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        // Never forward the bearer token to another origin.
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("ChronoWeave-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("reqwest client builds")
}

fn api(base: &str, path: &str) -> String {
    format!("{base}/api/v1{path}")
}

fn map_send_error(e: reqwest::Error) -> SyncError {
    SyncError::Offline(e.to_string())
}

/// Turns a non-2xx response into a [`SyncError`], extracting `{error:{message}}`.
async fn error_from(resp: reqwest::Response) -> SyncError {
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let message = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(str::to_string))
        .unwrap_or_else(|| text.chars().take(300).collect());
    match status {
        401 | 403 => SyncError::Unauthorized(message),
        408 | 425 | 429 | 500..=599 => SyncError::Offline(format!("HTTP {status}: {message}")),
        _ => SyncError::Http { status, message },
    }
}

async fn decode<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T, SyncError> {
    if !resp.status().is_success() {
        return Err(error_from(resp).await);
    }
    resp.json::<T>()
        .await
        .map_err(|e| SyncError::Protocol(e.to_string()))
}

impl HttpTransport {
    pub fn new(http: reqwest::Client, on_refresh: RefreshHook) -> Self {
        Self {
            http,
            creds: Arc::new(RwLock::new(None)),
            refresh_lock: Arc::new(tokio::sync::Mutex::new(())),
            on_refresh,
        }
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub fn credentials(&self) -> Option<Credentials> {
        self.creds.read().ok().and_then(|c| c.clone())
    }

    pub fn set_credentials(&self, creds: Option<Credentials>) {
        if let Ok(mut c) = self.creds.write() {
            *c = creds;
        }
    }

    fn current(&self) -> Result<Credentials, SyncError> {
        self.credentials().ok_or(SyncError::NotConfigured)
    }

    /// Exchanges the refresh token (serialised: rotating refresh tokens must
    /// never be presented twice, the server treats reuse as theft).
    async fn refresh(&self, stale_access: &str) -> Result<Credentials, SyncError> {
        let _guard = self.refresh_lock.lock().await;
        let current = self.current()?;
        if current.access_token != stale_access {
            return Ok(current); // another task already refreshed
        }
        let refresh_token = current
            .refresh_token
            .clone()
            .ok_or_else(|| SyncError::Unauthorized("session expired".into()))?;
        let resp = self
            .http
            .post(api(&current.server_url, "/auth/refresh"))
            .timeout(REQUEST_TIMEOUT)
            .json(&RefreshRequest { refresh_token })
            .send()
            .await
            .map_err(map_send_error)?;
        let tokens: AuthTokens = match decode(resp).await {
            Ok(t) => t,
            Err(SyncError::Http {
                status: 400,
                message,
            }) => {
                return Err(SyncError::Unauthorized(message));
            }
            Err(e) => return Err(e),
        };
        let fresh = Credentials {
            server_url: current.server_url,
            access_token: tokens.access_token,
            refresh_token: Some(tokens.refresh_token),
        };
        self.set_credentials(Some(fresh.clone()));
        (self.on_refresh)(&fresh);
        Ok(fresh)
    }

    async fn send_once<B: Serialize + ?Sized>(
        &self,
        creds: &Credentials,
        method: &reqwest::Method,
        path: &str,
        body: Option<&B>,
        timeout: Option<Duration>,
    ) -> Result<reqwest::Response, SyncError> {
        let mut rb = self
            .http
            .request(method.clone(), api(&creds.server_url, path))
            .bearer_auth(&creds.access_token);
        if let Some(t) = timeout {
            rb = rb.timeout(t);
        }
        if let Some(b) = body {
            rb = rb.json(b);
        }
        rb.send().await.map_err(map_send_error)
    }

    /// Sends an authenticated request, refreshing the access token once on 401.
    pub async fn send_authed<B: Serialize + ?Sized>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&B>,
        timeout: Option<Duration>,
    ) -> Result<reqwest::Response, SyncError> {
        let creds = self.current()?;
        let resp = self.send_once(&creds, &method, path, body, timeout).await?;
        if resp.status() != reqwest::StatusCode::UNAUTHORIZED {
            return Ok(resp);
        }
        let fresh = self.refresh(&creds.access_token).await?;
        self.send_once(&fresh, &method, path, body, timeout).await
    }

    pub async fn json<B: Serialize + ?Sized, T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&B>,
    ) -> Result<T, SyncError> {
        decode(
            self.send_authed(method, path, body, Some(REQUEST_TIMEOUT))
                .await?,
        )
        .await
    }

    /// Creates a six-digit Wear OS pairing code for the signed-in account.
    pub async fn create_wear_pair_code(&self) -> Result<WearPairCode, SyncError> {
        self.json::<(), _>(reqwest::Method::POST, "/auth/wear-pair/create", None)
            .await
    }
}

impl SyncTransport for HttpTransport {
    async fn push(&self, req: SyncPushRequest) -> Result<SyncPushResponse, SyncError> {
        self.json(reqwest::Method::POST, "/sync/push", Some(&req))
            .await
    }

    async fn pull(&self, req: SyncPullRequest) -> Result<SyncPullResponse, SyncError> {
        self.json(reqwest::Method::POST, "/sync/pull", Some(&req))
            .await
    }
}

/// `POST /auth/login` (no token needed).
pub async fn login(
    http: &reqwest::Client,
    server_url: &str,
    email: &str,
    password: &str,
    device_name: Option<String>,
) -> Result<AuthTokens, SyncError> {
    let resp = http
        .post(api(server_url, "/auth/login"))
        .timeout(REQUEST_TIMEOUT)
        .json(&LoginRequest {
            email: email.to_string(),
            password: password.to_string(),
            device_name,
            device_kind: Some(
                if cfg!(target_os = "android") {
                    "android"
                } else {
                    "desktop"
                }
                .into(),
            ),
        })
        .send()
        .await
        .map_err(map_send_error)?;
    decode(resp).await
}

/// `GET /auth/me` with a bearer token (validates externally obtained tokens).
pub async fn fetch_me(
    http: &reqwest::Client,
    server_url: &str,
    access_token: &str,
) -> Result<User, SyncError> {
    let resp = http
        .get(api(server_url, "/auth/me"))
        .timeout(REQUEST_TIMEOUT)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(map_send_error)?;
    decode(resp).await
}

/// Best-effort `POST /auth/logout` (revokes the refresh-token family).
pub async fn revoke(http: &reqwest::Client, server_url: &str, refresh_token: &str) {
    let _ = http
        .post(api(server_url, "/auth/logout"))
        .timeout(Duration::from_secs(10))
        .json(&RefreshRequest {
            refresh_token: refresh_token.to_string(),
        })
        .send()
        .await;
}

// ====================================================================== round

/// What one round did.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct RoundReport {
    /// Local changes the server applied.
    pub pushed: u32,
    /// Remote changes applied to the local store.
    pub pulled: u32,
    /// Conflicts reported by the server (both resolutions).
    pub conflicts: Vec<SyncConflict>,
    /// Changes rejected by the server or the local store (`type id: reason`).
    pub rejected: Vec<String>,
    /// The device was pristine and adopted the server catalog.
    pub adopted_server_catalog: bool,
    pub server_seq: i64,
}

impl RoundReport {
    /// Conflicts where a local edit lost to a newer server version.
    pub fn lost_local_edits(&self) -> usize {
        self.conflicts
            .iter()
            .filter(|c| c.resolution == ConflictResolution::ServerWins)
            .count()
    }
}

/// Bookkeeping key; settings have different entity ids locally and remotely.
pub fn entity_key(t: SyncEntityType, id: Uuid) -> String {
    match t {
        SyncEntityType::Settings => "settings".to_string(),
        _ => format!("{}:{id}", t.as_str()),
    }
}

fn change_id(parts: &str) -> Uuid {
    Uuid::new_v5(&CHANGE_NS, parts.as_bytes())
}

/// Keeps only the newest record per entity, preserving first-seen order.
#[derive(Default)]
struct Compactor {
    order: Vec<String>,
    latest: HashMap<String, SyncRecord>,
}

impl Compactor {
    fn insert(&mut self, key: String, rec: SyncRecord) {
        if !self.latest.contains_key(&key) {
            self.order.push(key.clone());
        }
        self.latest.insert(key, rec);
    }

    fn remove(&mut self, key: &str) {
        self.latest.remove(key);
    }

    fn into_records(mut self) -> Vec<SyncRecord> {
        self.order
            .iter()
            .filter_map(|k| self.latest.remove(k))
            .collect()
    }
}

/// When a fresh device links to an account for the first time and nothing was
/// edited locally yet, its starter data is not pushed (the server account has
/// its own) and the local starter quick activities are retired, so the user
/// does not end up with every starter activity twice.
async fn adopt_if_pristine(engine: &LocalEngine, cfg: &mut SyncConfig) -> Result<bool, SyncError> {
    if cfg.last_seq != 0 || cfg.book.local_seq != 0 {
        return Ok(false);
    }
    let store = engine.store();
    let uid = engine.user_id();
    let current = store.current_seq(uid).await?;
    if current > engine.identity().seed_seq {
        return Ok(false);
    }
    cfg.book.skip_until_local_seq = current;
    let starters: BTreeSet<&str> = tracker_storage::STARTER_ACTIVITIES
        .iter()
        .map(|(name, ..)| *name)
        .collect();
    for qa in store.list_quick_activities(uid).await? {
        if qa.revision == 1 && starters.contains(qa.name.as_str()) {
            store.delete_quick_activity(uid, qa.id).await?;
        }
    }
    Ok(true)
}

/// Applies server-side records to the local store (never pushed back).
async fn apply_remote(
    engine: &LocalEngine,
    cfg: &mut SyncConfig,
    records: Vec<(String, SyncRecord)>,
    report: &mut RoundReport,
) -> Result<(), SyncError> {
    if records.is_empty() {
        return Ok(());
    }
    let uid = engine.user_id();
    let changes: Vec<SyncChange> = records
        .into_iter()
        .map(|(id_seed, rec)| {
            let key = entity_key(rec.entity_type, rec.entity_id);
            SyncChange {
                change_id: change_id(&format!("{uid}:{id_seed}")),
                entity_type: rec.entity_type,
                entity_id: if rec.entity_type == SyncEntityType::Settings {
                    uid
                } else {
                    rec.entity_id
                },
                base_revision: cfg.book.local_rev.get(&key).copied(),
                deleted: rec.deleted,
                payload: (!rec.payload.is_null()).then_some(rec.payload),
                updated_at: rec.updated_at,
            }
        })
        .collect();
    let resp = engine
        .store()
        .apply_server_changes(uid, REMOTE_CLIENT_ID, changes)
        .await?;
    for ack in resp.results {
        let key = entity_key(ack.entity_type, ack.entity_id);
        match ack.status {
            SyncApplyStatus::Applied => {
                report.pulled += 1;
                cfg.book.local_rev.insert(key, ack.revision);
            }
            SyncApplyStatus::Unchanged | SyncApplyStatus::Conflict => {
                // Conflict here means a newer local edit is still queued; it
                // will be pushed on top of the latest server revision.
                if ack.revision > 0 {
                    cfg.book.local_rev.insert(key, ack.revision);
                }
            }
            SyncApplyStatus::Rejected => {
                let reason = ack.error.unwrap_or_default();
                tracing::warn!(%key, %reason, "remote change rejected locally");
                report.rejected.push(format!("local {key}: {reason}"));
            }
        }
    }
    Ok(())
}

async fn push_phase<T: SyncTransport>(
    engine: &LocalEngine,
    cfg: &mut SyncConfig,
    t: &T,
    server_uid: Uuid,
    report: &mut RoundReport,
) -> Result<(), SyncError> {
    let store = engine.store();
    let uid = engine.user_id();
    loop {
        let page = store
            .pull_changes(uid, cfg.book.local_seq, Some(PUSH_BATCH))
            .await?;
        if page.changes.is_empty() {
            break;
        }
        let mut pending = Compactor::default();
        for rec in page.changes {
            let key = entity_key(rec.entity_type, rec.entity_id);
            cfg.book.local_rev.insert(key.clone(), rec.revision);
            if rec.seq <= cfg.book.skip_until_local_seq
                || rec.client_id.as_deref() == Some(REMOTE_CLIENT_ID)
            {
                // A remote version superseded any earlier queued local edit.
                pending.remove(&key);
                continue;
            }
            pending.insert(key, rec);
        }
        let changes: Vec<SyncChange> = pending
            .into_records()
            .into_iter()
            .map(|rec| {
                let key = entity_key(rec.entity_type, rec.entity_id);
                SyncChange {
                    change_id: change_id(&format!("{}:{uid}:{}", cfg.client_id, rec.seq)),
                    entity_type: rec.entity_type,
                    entity_id: if rec.entity_type == SyncEntityType::Settings {
                        server_uid
                    } else {
                        rec.entity_id
                    },
                    base_revision: cfg.book.server_rev.get(&key).copied(),
                    deleted: rec.deleted,
                    payload: (!rec.payload.is_null()).then_some(rec.payload),
                    updated_at: rec.updated_at,
                }
            })
            .collect();
        if !changes.is_empty() {
            let resp = t
                .push(SyncPushRequest {
                    client_id: cfg.client_id.clone(),
                    changes,
                })
                .await?;
            for ack in &resp.results {
                let key = entity_key(ack.entity_type, ack.entity_id);
                match ack.status {
                    SyncApplyStatus::Applied => {
                        report.pushed += 1;
                        cfg.book.server_rev.insert(key, ack.revision);
                    }
                    SyncApplyStatus::Unchanged if ack.revision > 0 => {
                        cfg.book.server_rev.insert(key, ack.revision);
                    }
                    SyncApplyStatus::Unchanged | SyncApplyStatus::Conflict => {}
                    SyncApplyStatus::Rejected => {
                        let reason = ack.error.clone().unwrap_or_default();
                        tracing::warn!(%key, %reason, "server rejected local change");
                        report.rejected.push(format!("server {key}: {reason}"));
                    }
                }
            }
            let mut server_wins = Vec::new();
            for c in resp.conflicts {
                let key = entity_key(c.entity_type, c.entity_id);
                cfg.book.server_rev.insert(key, c.server_revision);
                if c.resolution == ConflictResolution::ServerWins
                    && let Some(payload) = c.server_payload.clone()
                {
                    let deleted = !payload["deleted_at"].is_null();
                    let updated_at = payload["updated_at"]
                        .as_str()
                        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                        .map_or_else(Utc::now, |d| d.with_timezone(&Utc));
                    server_wins.push((
                        format!("conflict:{}", c.change_id),
                        SyncRecord {
                            seq: 0,
                            entity_type: c.entity_type,
                            entity_id: c.entity_id,
                            revision: c.server_revision,
                            deleted,
                            payload,
                            updated_at,
                            client_id: None,
                        },
                    ));
                }
                report.conflicts.push(c);
            }
            apply_remote(engine, cfg, server_wins, report).await?;
        }
        cfg.book.local_seq = page.next_seq;
        if !page.has_more {
            break;
        }
    }
    Ok(())
}

async fn pull_phase<T: SyncTransport>(
    engine: &LocalEngine,
    cfg: &mut SyncConfig,
    t: &T,
    report: &mut RoundReport,
) -> Result<(), SyncError> {
    let server_uid = cfg.server_user_id.ok_or(SyncError::NotConfigured)?;
    loop {
        let resp = t
            .pull(SyncPullRequest {
                since_seq: cfg.last_seq,
                limit: Some(PULL_BATCH),
            })
            .await?;
        let mut batch = Compactor::default();
        for rec in resp.changes {
            let key = entity_key(rec.entity_type, rec.entity_id);
            cfg.book.server_rev.insert(key.clone(), rec.revision);
            if rec.client_id.as_deref() == Some(cfg.client_id.as_str()) {
                // Echo of our own push: the local store already has it.
                batch.remove(&key);
                continue;
            }
            batch.insert(key, rec);
        }
        let records = batch
            .into_records()
            .into_iter()
            .map(|r| (format!("pull:{server_uid}:{}", r.seq), r))
            .collect();
        apply_remote(engine, cfg, records, report).await?;
        if resp.next_seq < cfg.last_seq {
            return Err(SyncError::Protocol(format!(
                "server seq went backwards ({} < {}); was the server database reset?",
                resp.next_seq, cfg.last_seq
            )));
        }
        cfg.last_seq = resp.next_seq;
        if !resp.has_more {
            break;
        }
    }
    Ok(())
}

/// One full push + pull round. `cfg` is updated in place after every
/// successful step, so persisting it even after an error is consistent.
pub async fn sync_round<T: SyncTransport>(
    engine: &LocalEngine,
    cfg: &mut SyncConfig,
    t: &T,
) -> Result<RoundReport, SyncError> {
    let server_uid = cfg.server_user_id.ok_or(SyncError::NotConfigured)?;
    let mut report = RoundReport::default();
    if !cfg.book.linked {
        report.adopted_server_catalog = adopt_if_pristine(engine, cfg).await?;
        cfg.book.linked = true;
    }
    push_phase(engine, cfg, t, server_uid, &mut report).await?;
    pull_phase(engine, cfg, t, &mut report).await?;
    cfg.last_synced_at = Some(Utc::now());
    report.server_seq = cfg.last_seq;
    Ok(report)
}

/// Local changes not yet pushed (approximate: capped at one page).
pub async fn pending_local_changes(engine: &LocalEngine, cfg: &SyncConfig) -> i64 {
    match engine
        .store()
        .pull_changes(engine.user_id(), cfg.book.local_seq, Some(1000))
        .await
    {
        Ok(page) => page
            .changes
            .iter()
            .filter(|r| {
                r.seq > cfg.book.skip_until_local_seq
                    && r.client_id.as_deref() != Some(REMOTE_CLIENT_ID)
            })
            .count() as i64,
        Err(_) => 0,
    }
}

// ======================================================================== SSE

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseEvent {
    pub event: String,
    pub data: String,
}

/// Incremental `text/event-stream` parser (handles chunks split anywhere).
#[derive(Debug, Default)]
pub struct SseParser {
    buf: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
}

impl SseParser {
    pub fn feed(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                if !self.data.is_empty() || self.event.is_some() {
                    out.push(SseEvent {
                        event: self.event.take().unwrap_or_else(|| "message".into()),
                        data: std::mem::take(&mut self.data).join("\n"),
                    });
                }
                continue;
            }
            if line.starts_with(':') {
                continue; // comment / keep-alive
            }
            let (field, value) = match line.split_once(':') {
                Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
                None => (line, ""),
            };
            match field {
                "event" => self.event = Some(value.to_string()),
                "data" => self.data.push(value.to_string()),
                _ => {}
            }
        }
        out
    }
}

/// Should this SSE event trigger a pull?
pub fn sse_wants_sync(ev: &SseEvent, own_client_id: &str) -> bool {
    match ev.event.as_str() {
        "ready" | "resync" => true,
        "change" => serde_json::from_str::<serde_json::Value>(&ev.data)
            .map(|v| v["client_id"].as_str() != Some(own_client_id))
            .unwrap_or(true),
        _ => false,
    }
}

// ===================================================================== worker

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncState {
    Synced,
    Syncing,
    Offline,
    Conflict,
}

/// Payload of `chronoweave://sync-state`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncStatus {
    pub state: SyncState,
    pub configured: bool,
    pub server_url: Option<String>,
    pub account_email: Option<String>,
    pub client_id: String,
    pub last_seq: i64,
    pub last_synced_at: Option<DateTime<Utc>>,
    pub last_error: Option<String>,
    /// `unauthorized` when the user must sign in again.
    pub error_code: Option<String>,
    pub pending_changes: i64,
    pub interval_secs: u64,
    pub last_round: Option<RoundReport>,
}

/// Payload of `chronoweave://data-changed`.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DataChanged {
    pub entity_types: Vec<SyncEntityType>,
    /// `local` (this device) or `sync` (applied from the server).
    pub source: &'static str,
}

/// Receives worker notifications (implemented by the Tauri layer).
pub trait SyncObserver: Send + Sync + 'static {
    fn status_changed(&self, status: &SyncStatus);
    fn conflicts(&self, _conflicts: &[SyncConflict]) {}
    fn data_changed(&self, _change: &DataChanged) {}
    /// Tokens were set, refreshed or cleared (Android forwards them to the
    /// Wear bridge so the watch keeps working while the app is closed).
    fn credentials_changed(&self, _creds: Option<&Credentials>) {}
}

/// What `sync_login` / `sync_set_tokens` hand to the worker.
#[derive(Debug, Clone)]
pub struct LinkRequest {
    pub credentials: Credentials,
    pub user: User,
}

enum Msg {
    Kick,
    SyncNow(oneshot::Sender<SyncStatus>),
    // Boxed: a `LinkRequest` (tokens + user) dwarfs the other variants.
    Link(Box<LinkRequest>, oneshot::Sender<CommandResult<SyncStatus>>),
    Unlink(oneshot::Sender<SyncStatus>),
    SetInterval(u64, oneshot::Sender<SyncStatus>),
}

/// Cheap, cloneable handle to the background worker.
#[derive(Clone)]
pub struct SyncHandle {
    tx: mpsc::Sender<Msg>,
    status: Arc<RwLock<SyncStatus>>,
    transport: HttpTransport,
    client_id: String,
}

impl SyncHandle {
    /// Loads `sync.json` and starts the worker, the SSE listener and the
    /// local-change forwarder on Tauri's async runtime.
    pub fn spawn(
        engine: Arc<LocalEngine>,
        observer: Arc<dyn SyncObserver>,
    ) -> std::io::Result<Self> {
        let data_dir = engine.data_dir().to_path_buf();
        let cfg = SyncConfig::load_or_create(&data_dir)?;
        let client_id = cfg.client_id.clone();
        let refresh_observer = observer.clone();
        let transport = HttpTransport::new(
            http_client(),
            Arc::new(move |c: &Credentials| refresh_observer.credentials_changed(Some(c))),
        );
        if cfg.is_configured() {
            transport.set_credentials(cfg.credentials());
        }
        let status = Arc::new(RwLock::new(SyncStatus {
            state: SyncState::Offline,
            configured: cfg.is_configured(),
            server_url: cfg.server_url.clone(),
            account_email: cfg.account_email.clone(),
            client_id: cfg.client_id.clone(),
            last_seq: cfg.last_seq,
            last_synced_at: cfg.last_synced_at,
            last_error: None,
            error_code: None,
            pending_changes: 0,
            interval_secs: cfg.interval_secs,
            last_round: None,
        }));
        let (tx, rx) = mpsc::channel(64);
        let (gen_tx, gen_rx) = watch::channel(0u64);

        tauri::async_runtime::spawn(forward_changes(
            engine.clone(),
            observer.clone(),
            tx.clone(),
        ));
        tauri::async_runtime::spawn(sse_loop(
            transport.clone(),
            client_id.clone(),
            tx.clone(),
            gen_rx,
        ));
        let worker = Worker {
            engine,
            data_dir,
            cfg,
            transport: transport.clone(),
            observer,
            status: status.clone(),
            failures: 0,
            gen_tx,
        };
        tauri::async_runtime::spawn(worker.run(rx));
        Ok(Self {
            tx,
            status,
            transport,
            client_id,
        })
    }

    pub fn status(&self) -> SyncStatus {
        self.status
            .read()
            .map(|s| s.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    pub fn credentials(&self) -> Option<Credentials> {
        self.transport.credentials()
    }

    pub fn transport(&self) -> &HttpTransport {
        &self.transport
    }

    /// Schedules a round soon (coalesced).
    pub fn kick(&self) {
        let _ = self.tx.try_send(Msg::Kick);
    }

    async fn ask<T>(&self, make: impl FnOnce(oneshot::Sender<T>) -> Msg) -> CommandResult<T> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(make(reply))
            .await
            .map_err(|_| CommandError::internal("sync worker stopped"))?;
        rx.await
            .map_err(|_| CommandError::internal("sync worker stopped"))
    }

    /// Runs a round now and returns the resulting status.
    pub async fn sync_now(&self) -> CommandResult<SyncStatus> {
        self.ask(Msg::SyncNow).await
    }

    /// Signs in with e-mail + password and links this device.
    pub async fn login(
        &self,
        server_url: &str,
        email: &str,
        password: &str,
    ) -> CommandResult<SyncStatus> {
        let server_url = normalize_server_url(server_url)?;
        let device_name = Some(format!("ChronoWeave ({})", device_label()));
        let tokens = login(
            self.transport.http(),
            &server_url,
            email,
            password,
            device_name,
        )
        .await?;
        self.link(LinkRequest {
            credentials: Credentials {
                server_url,
                access_token: tokens.access_token,
                refresh_token: Some(tokens.refresh_token),
            },
            user: tokens.user,
        })
        .await
    }

    /// Links with tokens obtained elsewhere (e.g. Google sign-in in the web UI).
    pub async fn set_tokens(
        &self,
        server_url: &str,
        access_token: String,
        refresh_token: Option<String>,
    ) -> CommandResult<SyncStatus> {
        let server_url = normalize_server_url(server_url)?;
        let user = fetch_me(self.transport.http(), &server_url, &access_token).await?;
        self.link(LinkRequest {
            credentials: Credentials {
                server_url,
                access_token,
                refresh_token,
            },
            user,
        })
        .await
    }

    pub async fn link(&self, req: LinkRequest) -> CommandResult<SyncStatus> {
        self.ask(|reply| Msg::Link(Box::new(req), reply)).await?
    }

    /// Signs out (revokes the refresh token) and stops syncing. Local data stays.
    pub async fn logout(&self) -> CommandResult<SyncStatus> {
        if let Some(c) = self.transport.credentials()
            && let Some(rt) = &c.refresh_token
        {
            revoke(self.transport.http(), &c.server_url, rt).await;
        }
        self.ask(Msg::Unlink).await
    }

    pub async fn set_interval(&self, secs: u64) -> CommandResult<SyncStatus> {
        self.ask(|reply| Msg::SetInterval(secs, reply)).await
    }
}

fn device_label() -> String {
    let host = std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty() && h.len() <= 64);
    let os = if cfg!(target_os = "android") {
        "Android"
    } else {
        std::env::consts::OS
    };
    match host {
        Some(h) => format!("{os}, {h}"),
        None => os.to_string(),
    }
}

struct Worker {
    engine: Arc<LocalEngine>,
    data_dir: PathBuf,
    cfg: SyncConfig,
    transport: HttpTransport,
    observer: Arc<dyn SyncObserver>,
    status: Arc<RwLock<SyncStatus>>,
    failures: u32,
    gen_tx: watch::Sender<u64>,
}

impl Worker {
    async fn run(mut self, mut rx: mpsc::Receiver<Msg>) {
        self.refresh_status(None, None, None).await;
        let mut next_round = Instant::now() + Duration::from_secs(2);
        loop {
            let msg = tokio::select! {
                m = rx.recv() => match m {
                    Some(m) => Some(m),
                    None => break,
                },
                _ = tokio::time::sleep_until(next_round) => None,
            };
            match msg {
                None | Some(Msg::Kick) => {
                    // Coalesce queued kicks, keep other requests.
                    let mut deferred = Vec::new();
                    while let Ok(m) = rx.try_recv() {
                        if !matches!(m, Msg::Kick) {
                            deferred.push(m);
                        }
                    }
                    self.round().await;
                    for m in deferred {
                        self.handle(m).await;
                    }
                }
                Some(m) => self.handle(m).await,
            }
            next_round = Instant::now() + self.next_delay();
        }
    }

    async fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Kick => self.round().await,
            Msg::SyncNow(reply) => {
                self.round().await;
                let _ = reply.send(self.snapshot());
            }
            Msg::Link(req, reply) => {
                let res = self.link(*req).await;
                if res.is_ok() {
                    self.round().await;
                }
                let _ = reply.send(res.map(|_| self.snapshot()));
            }
            Msg::Unlink(reply) => {
                self.cfg.access_token = None;
                self.cfg.refresh_token = None;
                self.transport.set_credentials(None);
                self.persist();
                self.gen_tx.send_modify(|g| *g += 1);
                self.observer.credentials_changed(None);
                self.refresh_status(Some(SyncState::Offline), None, None)
                    .await;
                let _ = reply.send(self.snapshot());
            }
            Msg::SetInterval(secs, reply) => {
                self.cfg.interval_secs = secs.clamp(MIN_INTERVAL_SECS, 24 * 3600);
                self.persist();
                self.refresh_status(None, None, None).await;
                let _ = reply.send(self.snapshot());
            }
        }
    }

    async fn link(&mut self, req: LinkRequest) -> CommandResult<()> {
        let same_account = self.cfg.server_user_id == Some(req.user.id)
            && self.cfg.server_url.as_deref() == Some(req.credentials.server_url.as_str());
        if !same_account {
            self.cfg.reset_progress();
        }
        self.cfg.server_url = Some(req.credentials.server_url.clone());
        self.cfg.access_token = Some(req.credentials.access_token.clone());
        self.cfg.refresh_token = req.credentials.refresh_token.clone();
        self.cfg.server_user_id = Some(req.user.id);
        self.cfg.account_email = Some(req.user.email.clone());
        self.cfg.save(&self.data_dir)?;
        self.transport
            .set_credentials(Some(req.credentials.clone()));
        self.failures = 0;
        self.gen_tx.send_modify(|g| *g += 1);
        self.observer.credentials_changed(Some(&req.credentials));
        Ok(())
    }

    fn next_delay(&self) -> Duration {
        let base = self.cfg.interval_secs.max(MIN_INTERVAL_SECS);
        if self.failures == 0 {
            return Duration::from_secs(base);
        }
        let backoff = 15u64.saturating_mul(1 << self.failures.min(5));
        Duration::from_secs(
            backoff
                .min(MAX_BACKOFF_SECS)
                .min(base.max(MAX_BACKOFF_SECS)),
        )
    }

    fn persist(&self) {
        if let Err(e) = self.cfg.save(&self.data_dir) {
            tracing::error!(error = %e, "could not save sync.json");
        }
    }

    fn snapshot(&self) -> SyncStatus {
        self.status
            .read()
            .map(|s| s.clone())
            .unwrap_or_else(|e| e.into_inner().clone())
    }

    async fn refresh_status(
        &self,
        state: Option<SyncState>,
        error: Option<&SyncError>,
        round: Option<RoundReport>,
    ) {
        let pending = pending_local_changes(&self.engine, &self.cfg).await;
        let status = {
            let mut s = self.status.write().unwrap_or_else(|e| e.into_inner());
            if let Some(st) = state {
                s.state = st;
            }
            s.configured = self.cfg.is_configured();
            s.server_url = self.cfg.server_url.clone();
            s.account_email = self.cfg.account_email.clone();
            s.client_id = self.cfg.client_id.clone();
            s.last_seq = self.cfg.last_seq;
            s.last_synced_at = self.cfg.last_synced_at;
            s.pending_changes = pending;
            s.interval_secs = self.cfg.interval_secs;
            if state.is_some() {
                s.last_error = error.map(ToString::to_string);
                s.error_code = error.map(|e| {
                    (match e {
                        SyncError::Unauthorized(_) => "unauthorized",
                        SyncError::Offline(_) => "offline",
                        SyncError::NotConfigured => "sync_not_configured",
                        SyncError::Http { .. } => "server_error",
                        SyncError::Protocol(_) => "protocol",
                        SyncError::Local(_) => "local",
                    })
                    .to_string()
                });
            }
            if round.is_some() {
                s.last_round = round;
            }
            if !s.configured && s.state != SyncState::Offline {
                s.state = SyncState::Offline;
            }
            s.clone()
        };
        self.observer.status_changed(&status);
    }

    async fn round(&mut self) {
        if !self.cfg.is_configured() {
            self.refresh_status(
                Some(SyncState::Offline),
                Some(&SyncError::NotConfigured),
                None,
            )
            .await;
            return;
        }
        self.refresh_status(Some(SyncState::Syncing), None, None)
            .await;
        let result = match tokio::time::timeout(
            ROUND_TIMEOUT,
            sync_round(&self.engine, &mut self.cfg, &self.transport),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => Err(SyncError::Offline("sync round timed out".into())),
        };
        // Tokens may have been refreshed during the round.
        if let Some(c) = self.transport.credentials() {
            self.cfg.access_token = Some(c.access_token);
            self.cfg.refresh_token = c.refresh_token;
        }
        self.persist();
        match result {
            Ok(report) => {
                self.failures = 0;
                let state = if report.lost_local_edits() > 0 {
                    SyncState::Conflict
                } else {
                    SyncState::Synced
                };
                if !report.conflicts.is_empty() {
                    self.observer.conflicts(&report.conflicts);
                }
                tracing::debug!(
                    pushed = report.pushed,
                    pulled = report.pulled,
                    conflicts = report.conflicts.len(),
                    "sync round done"
                );
                self.refresh_status(Some(state), None, Some(report)).await;
            }
            Err(e) => {
                self.failures = self.failures.saturating_add(1);
                tracing::info!(error = %e, "sync round failed");
                self.refresh_status(Some(SyncState::Offline), Some(&e), None)
                    .await;
            }
        }
    }
}

/// Debounces store notifications into `data-changed` events and sync kicks.
async fn forward_changes(
    engine: Arc<LocalEngine>,
    observer: Arc<dyn SyncObserver>,
    tx: mpsc::Sender<Msg>,
) {
    use tokio::sync::broadcast::error::RecvError;
    let uid = engine.user_id();
    let mut rx = engine.store().subscribe();
    let mut local_types = BTreeSet::new();
    let mut remote_types = BTreeSet::new();
    let mut ui_due: Option<Instant> = None;
    let mut sync_due: Option<Instant> = None;
    loop {
        let next = match (ui_due, sync_due) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        tokio::select! {
            r = rx.recv() => match r {
                Ok(n) if n.user_id == uid => {
                    let now = Instant::now();
                    ui_due.get_or_insert(now + UI_DEBOUNCE);
                    if n.client_id.as_deref() == Some(REMOTE_CLIENT_ID) {
                        remote_types.insert(n.entity_type);
                    } else {
                        local_types.insert(n.entity_type);
                        sync_due = Some(now + LOCAL_SYNC_DEBOUNCE);
                    }
                }
                Ok(_) => {}
                Err(RecvError::Lagged(_)) => {
                    let now = Instant::now();
                    local_types.extend(SyncEntityType::ALL);
                    ui_due = Some(now);
                    sync_due = Some(now);
                }
                Err(RecvError::Closed) => break,
            },
            _ = async { tokio::time::sleep_until(next.unwrap_or_else(Instant::now)).await }, if next.is_some() => {
                let now = Instant::now();
                if ui_due.is_some_and(|d| d <= now) {
                    ui_due = None;
                    for (types, source) in [(&mut local_types, "local"), (&mut remote_types, "sync")] {
                        if !types.is_empty() {
                            observer.data_changed(&DataChanged {
                                entity_types: std::mem::take(types).into_iter().collect(),
                                source,
                            });
                        }
                    }
                }
                if sync_due.is_some_and(|d| d <= now) {
                    sync_due = None;
                    let _ = tx.try_send(Msg::Kick);
                }
            }
        }
    }
}

/// One connection to the event stream; returns when it breaks.
async fn sse_session(
    transport: &HttpTransport,
    client_id: &str,
    tx: &mpsc::Sender<Msg>,
) -> Result<(), SyncError> {
    let mut resp = transport
        .send_authed::<()>(reqwest::Method::GET, "/events", None, None)
        .await?;
    if !resp.status().is_success() {
        return Err(error_from(resp).await);
    }
    let mut parser = SseParser::default();
    loop {
        let chunk = tokio::time::timeout(SSE_IDLE_TIMEOUT, resp.chunk())
            .await
            .map_err(|_| SyncError::Offline("event stream idle".into()))?
            .map_err(map_send_error)?;
        let Some(chunk) = chunk else {
            return Err(SyncError::Offline("event stream closed".into()));
        };
        for ev in parser.feed(&chunk) {
            if sse_wants_sync(&ev, client_id) {
                let _ = tx.try_send(Msg::Kick);
            }
        }
    }
}

/// Listens to `GET /api/v1/events` and kicks a round when another device (or
/// the web UI) changed something. Reconnects with backoff; restarts when the
/// account changes.
async fn sse_loop(
    transport: HttpTransport,
    client_id: String,
    tx: mpsc::Sender<Msg>,
    mut gen_rx: watch::Receiver<u64>,
) {
    let mut backoff = Duration::from_secs(2);
    loop {
        gen_rx.borrow_and_update();
        if transport.credentials().is_none() {
            if gen_rx.changed().await.is_err() {
                return;
            }
            continue;
        }
        let session = sse_session(&transport, &client_id, &tx);
        let started = Instant::now();
        let outcome = tokio::select! {
            r = session => Some(r),
            changed = gen_rx.changed() => {
                if changed.is_err() {
                    return;
                }
                None
            }
        };
        if let Some(Err(e)) = outcome {
            tracing::debug!(error = %e, "event stream ended");
            if started.elapsed() > Duration::from_secs(60) {
                backoff = Duration::from_secs(2);
            }
            let wait = if matches!(e, SyncError::Unauthorized(_)) {
                Duration::from_secs(MAX_BACKOFF_SECS)
            } else {
                backoff
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                changed = gen_rx.changed() => if changed.is_err() { return; },
            }
            backoff = (backoff * 2).min(Duration::from_secs(60));
        }
    }
}

// ====================================================================== tests

#[cfg(test)]
mod tests {
    use super::*;
    use tracker_core::api::{EntryInput, ProjectInput, ProjectPatch, StartTimerRequest};
    use tracker_core::models::{EntryKind, TimerState};
    use tracker_storage::{NewUser, Store};

    /// In-process server: the real `tracker-storage` sync engine.
    struct LocalServer {
        store: Store,
        user: Uuid,
    }

    impl SyncTransport for LocalServer {
        async fn push(&self, req: SyncPushRequest) -> Result<SyncPushResponse, SyncError> {
            Ok(self
                .store
                .push_changes(self.user, &req.client_id, req.changes)
                .await?)
        }
        async fn pull(&self, req: SyncPullRequest) -> Result<SyncPullResponse, SyncError> {
            Ok(self
                .store
                .pull_changes(self.user, req.since_seq, req.limit)
                .await?)
        }
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        server: LocalServer,
    }

    impl Fixture {
        async fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let store = Store::open(dir.path().join("server.db")).await.unwrap();
            let user = store
                .create_user(NewUser {
                    email: "ana@example.com".into(),
                    timezone: Some("Europe/Madrid".into()),
                    ..NewUser::default()
                })
                .await
                .unwrap();
            Self {
                server: LocalServer {
                    store,
                    user: user.id,
                },
                _dir: dir,
            }
        }

        async fn device(&self) -> (tempfile::TempDir, LocalEngine, SyncConfig) {
            let dir = tempfile::tempdir().unwrap();
            let engine = LocalEngine::open(dir.path()).await.unwrap();
            let mut cfg = SyncConfig::load_or_create(dir.path()).unwrap();
            cfg.server_url = Some("http://test.invalid".into());
            cfg.access_token = Some("t".into());
            cfg.server_user_id = Some(self.server.user);
            (dir, engine, cfg)
        }
    }

    async fn qa_names(engine: &LocalEngine) -> Vec<String> {
        let mut v: Vec<String> = engine
            .store()
            .list_quick_activities(engine.user_id())
            .await
            .unwrap()
            .into_iter()
            .map(|q| q.name)
            .collect();
        v.sort();
        v
    }

    #[tokio::test]
    async fn pristine_device_adopts_server_catalog_without_duplicates() {
        let fx = Fixture::new().await;
        let (_d, a, mut cfg) = fx.device().await;
        let report = sync_round(&a, &mut cfg, &fx.server).await.unwrap();
        assert!(report.adopted_server_catalog);
        assert!(report.rejected.is_empty(), "{:?}", report.rejected);
        // Exactly one copy of each starter activity, and it is the server's.
        let server_qas = fx
            .server
            .store
            .list_quick_activities(fx.server.user)
            .await
            .unwrap();
        assert_eq!(server_qas.len(), tracker_storage::STARTER_ACTIVITIES.len());
        let local_qas = a.store().list_quick_activities(a.user_id()).await.unwrap();
        assert_eq!(local_qas.len(), server_qas.len());
        for qa in &server_qas {
            assert!(local_qas.iter().any(|l| l.id == qa.id));
        }
        // Server settings (timezone) were adopted locally.
        let s = a.store().get_settings(a.user_id()).await.unwrap();
        assert_eq!(s.settings.timezone, "Europe/Madrid");
        // A second round is a no-op.
        let again = sync_round(&a, &mut cfg, &fx.server).await.unwrap();
        assert_eq!((again.pushed, again.pulled), (0, 0), "{again:?}");
        assert_eq!(pending_local_changes(&a, &cfg).await, 0);
    }

    #[tokio::test]
    async fn offline_edits_converge_across_two_devices() {
        let fx = Fixture::new().await;
        let (_da, a, mut ca) = fx.device().await;
        let (_db, b, mut cb) = fx.device().await;
        sync_round(&a, &mut ca, &fx.server).await.unwrap();
        sync_round(&b, &mut cb, &fx.server).await.unwrap();

        // Device A works offline: project, logged entry, running timer, settings.
        let project = a
            .store()
            .create_project(
                a.user_id(),
                ProjectInput {
                    name: "Tesis".into(),
                    color: Some("#336699".into()),
                    ..ProjectInput::default()
                },
            )
            .await
            .unwrap();
        let end = Utc::now() - chrono::Duration::minutes(1);
        let entry = a
            .store()
            .create_entry(
                a.user_id(),
                EntryInput {
                    id: None,
                    description: "Capítulo 2".into(),
                    notes: String::new(),
                    project_id: Some(project.id),
                    task_id: None,
                    tag_ids: vec![],
                    quick_activity_id: None,
                    kind: EntryKind::default(),
                    start_time: end - chrono::Duration::hours(2),
                    end_time: end,
                },
            )
            .await
            .unwrap();
        let timer = a
            .store()
            .start_timer(
                a.user_id(),
                StartTimerRequest {
                    description: Some("Revisión".into()),
                    project_id: Some(project.id),
                    ..StartTimerRequest::default()
                },
            )
            .await
            .unwrap()
            .started;
        let mut settings = a.store().get_settings(a.user_id()).await.unwrap();
        settings.settings.long_timer_hours = 3;
        a.store()
            .put_settings(a.user_id(), settings.settings, None)
            .await
            .unwrap();
        assert!(pending_local_changes(&a, &ca).await >= 4);

        let ra = sync_round(&a, &mut ca, &fx.server).await.unwrap();
        assert!(ra.pushed >= 4, "{ra:?}");
        assert!(ra.rejected.is_empty(), "{:?}", ra.rejected);
        assert_eq!(pending_local_changes(&a, &ca).await, 0);

        let rb = sync_round(&b, &mut cb, &fx.server).await.unwrap();
        assert!(rb.pulled >= 4, "{rb:?}");
        let got = b.store().get_entry(b.user_id(), entry.id).await.unwrap();
        assert_eq!(got.description, "Capítulo 2");
        assert_eq!(got.user_id, b.user_id(), "re-owned by the local account");
        let active = b.store().list_active_timers(b.user_id()).await.unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, timer.id);
        assert_eq!(active[0].state, TimerState::Running);
        assert_eq!(
            b.store()
                .get_settings(b.user_id())
                .await
                .unwrap()
                .settings
                .long_timer_hours,
            3
        );

        // B stops the timer and deletes the entry; A sees both.
        b.store()
            .stop_timer(b.user_id(), timer.id, None)
            .await
            .unwrap();
        b.store().delete_entry(b.user_id(), entry.id).await.unwrap();
        sync_round(&b, &mut cb, &fx.server).await.unwrap();
        sync_round(&a, &mut ca, &fx.server).await.unwrap();
        assert!(
            a.store()
                .list_active_timers(a.user_id())
                .await
                .unwrap()
                .is_empty()
        );
        let trashed = a.store().get_entry(a.user_id(), entry.id).await.unwrap();
        assert!(trashed.deleted_at.is_some(), "deletion propagated to A");
        assert!(
            a.store()
                .list_trash(a.user_id())
                .await
                .unwrap()
                .iter()
                .any(|e| e.id == entry.id)
        );
        // Nothing bounces back.
        let quiet_a = sync_round(&a, &mut ca, &fx.server).await.unwrap();
        let quiet_b = sync_round(&b, &mut cb, &fx.server).await.unwrap();
        assert_eq!((quiet_a.pushed, quiet_a.pulled), (0, 0), "{quiet_a:?}");
        assert_eq!((quiet_b.pushed, quiet_b.pulled), (0, 0), "{quiet_b:?}");
    }

    #[tokio::test]
    async fn concurrent_edits_resolve_last_writer_wins_both_ways() {
        let fx = Fixture::new().await;
        let (_da, a, mut ca) = fx.device().await;
        let (_db, b, mut cb) = fx.device().await;
        sync_round(&a, &mut ca, &fx.server).await.unwrap();
        let p = a
            .store()
            .create_project(
                a.user_id(),
                ProjectInput {
                    name: "Original".into(),
                    ..ProjectInput::default()
                },
            )
            .await
            .unwrap();
        sync_round(&a, &mut ca, &fx.server).await.unwrap();
        sync_round(&b, &mut cb, &fx.server).await.unwrap();

        let rename = |name: &str| ProjectPatch {
            name: Some(name.into()),
            ..ProjectPatch::default()
        };
        // B edits first (older), A edits later (newer); A syncs first.
        b.store()
            .update_project(b.user_id(), p.id, rename("B-older"))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        a.store()
            .update_project(a.user_id(), p.id, rename("A-newer"))
            .await
            .unwrap();
        sync_round(&a, &mut ca, &fx.server).await.unwrap();
        let rb = sync_round(&b, &mut cb, &fx.server).await.unwrap();
        assert_eq!(rb.lost_local_edits(), 1, "{rb:?}");
        assert_eq!(
            b.store().get_project(b.user_id(), p.id).await.unwrap().name,
            "A-newer",
            "server version replaced the older local edit"
        );

        // Now B makes the newest edit while A has an older unsynced one.
        a.store()
            .update_project(a.user_id(), p.id, rename("A-older"))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        b.store()
            .update_project(b.user_id(), p.id, rename("B-newest"))
            .await
            .unwrap();
        let rb = sync_round(&b, &mut cb, &fx.server).await.unwrap();
        assert!(rb.conflicts.is_empty(), "B was up to date: {rb:?}");
        let ra = sync_round(&a, &mut ca, &fx.server).await.unwrap();
        assert_eq!(ra.lost_local_edits(), 1, "{ra:?}");
        sync_round(&b, &mut cb, &fx.server).await.unwrap();
        for (e, who) in [(&a, "A"), (&b, "B")] {
            assert_eq!(
                e.store().get_project(e.user_id(), p.id).await.unwrap().name,
                "B-newest",
                "{who} converged"
            );
        }
        assert_eq!(
            fx.server
                .store
                .get_project(fx.server.user, p.id)
                .await
                .unwrap()
                .name,
            "B-newest"
        );
    }

    #[tokio::test]
    async fn device_with_local_history_keeps_and_pushes_it() {
        let fx = Fixture::new().await;
        let (_d, a, mut cfg) = fx.device().await;
        a.store()
            .create_project(
                a.user_id(),
                ProjectInput {
                    name: "Antes de enlazar".into(),
                    ..ProjectInput::default()
                },
            )
            .await
            .unwrap();
        let r = sync_round(&a, &mut cfg, &fx.server).await.unwrap();
        assert!(!r.adopted_server_catalog);
        assert!(r.rejected.is_empty(), "{:?}", r.rejected);
        let projects = fx.server.store.list_projects(fx.server.user).await.unwrap();
        assert!(projects.iter().any(|p| p.name == "Antes de enlazar"));
        // Nothing lost locally either.
        assert!(qa_names(&a).await.len() >= tracker_storage::STARTER_ACTIVITIES.len());
    }

    #[tokio::test]
    async fn replayed_push_after_crash_is_idempotent() {
        let fx = Fixture::new().await;
        let (_d, a, mut cfg) = fx.device().await;
        sync_round(&a, &mut cfg, &fx.server).await.unwrap();
        let before_crash = cfg.clone();
        a.store()
            .create_project(
                a.user_id(),
                ProjectInput {
                    name: "Una vez".into(),
                    ..ProjectInput::default()
                },
            )
            .await
            .unwrap();
        sync_round(&a, &mut cfg, &fx.server).await.unwrap();
        // Simulate losing sync.json progress: the same changes are pushed again.
        let mut replay = before_crash;
        let r = sync_round(&a, &mut replay, &fx.server).await.unwrap();
        assert!(r.rejected.is_empty(), "{:?}", r.rejected);
        let n = fx
            .server
            .store
            .list_projects(fx.server.user)
            .await
            .unwrap()
            .iter()
            .filter(|p| p.name == "Una vez")
            .count();
        assert_eq!(n, 1);
    }

    #[test]
    fn config_round_trips_privately_and_redacts_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = SyncConfig::load_or_create(dir.path()).unwrap();
        assert!(cfg.client_id.starts_with("chronoweave-"));
        assert!(!cfg.is_configured());
        cfg.server_url = Some("http://10.0.0.88:4311".into());
        cfg.access_token = Some("secret-access".into());
        cfg.refresh_token = Some("secret-refresh".into());
        cfg.server_user_id = Some(Uuid::new_v4());
        cfg.last_seq = 42;
        cfg.save(dir.path()).unwrap();
        let back = SyncConfig::load_or_create(dir.path()).unwrap();
        assert_eq!(back, cfg);
        assert!(back.is_configured());
        let dbg = format!("{back:?}");
        assert!(!dbg.contains("secret-"), "{dbg}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(SyncConfig::path(dir.path()))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // Corrupt file: start unlinked instead of failing.
        std::fs::write(SyncConfig::path(dir.path()), b"{not json").unwrap();
        let fresh = SyncConfig::load_or_create(dir.path()).unwrap();
        assert!(!fresh.is_configured());
        assert!(dir.path().join("sync.json.corrupt").exists());
    }

    #[test]
    fn server_urls_are_normalised() {
        assert_eq!(
            normalize_server_url(" http://10.0.0.88:4311/ ").unwrap(),
            "http://10.0.0.88:4311"
        );
        assert_eq!(
            normalize_server_url("https://track.example.com/api/v1").unwrap(),
            "https://track.example.com"
        );
        assert!(normalize_server_url("ftp://x").is_err());
        assert!(normalize_server_url("http://").is_err());
        assert!(normalize_server_url("http://user@host").is_err());
    }

    #[test]
    fn sse_parser_handles_split_chunks_and_comments() {
        let mut p = SseParser::default();
        assert!(p.feed(b"event: ready\ndata: {\"seq\"").is_empty());
        let evs = p.feed(
            b":1}\n\n: ping\n\nevent: change\r\nid: 7\r\ndata: {\"client_id\":\"me\"}\r\n\r\n",
        );
        assert_eq!(
            evs,
            vec![
                SseEvent {
                    event: "ready".into(),
                    data: "{\"seq\":1}".into()
                },
                SseEvent {
                    event: "change".into(),
                    data: "{\"client_id\":\"me\"}".into()
                },
            ]
        );
        assert!(sse_wants_sync(&evs[0], "me"));
        assert!(!sse_wants_sync(&evs[1], "me"), "own echo is ignored");
        assert!(sse_wants_sync(&evs[1], "other"));
        let multi = p.feed(b"data: a\ndata: b\n\n");
        assert_eq!(multi[0].event, "message");
        assert_eq!(multi[0].data, "a\nb");
    }

    #[test]
    fn deterministic_change_ids_and_keys() {
        let id = Uuid::new_v4();
        assert_eq!(change_id("x:1"), change_id("x:1"));
        assert_ne!(change_id("x:1"), change_id("x:2"));
        assert_eq!(entity_key(SyncEntityType::Settings, id), "settings");
        assert_eq!(
            entity_key(SyncEntityType::Project, id),
            format!("project:{id}")
        );
    }
}
