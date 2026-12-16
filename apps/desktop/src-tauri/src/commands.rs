//! Tauri IPC commands mirroring the `tracker-server` REST API, served from
//! the local SQLite store so the app works 100% offline.
//!
//! JS calls use snake_case argument names, matching the REST JSON bodies:
//!
//! ```js
//! await invoke("update_project", { id, patch: { name: "Tesis", expected_revision: 3 } })
//! await invoke("start_timer", { req: { quick_activity_id } })
//! ```
//!
//! Errors reject with `{ code, message, field?, current? }` (see [`CommandError`]).

use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::{DateTime, Utc};
use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tracker_core::analytics::{AnalyticsReport, BackupBundle, ImportSummary};
use tracker_core::api::{
    ClientInput, ClientPatch, DescriptionSuggestion, EntryInput, EntryPatch, EntryQuery, GoalInput,
    GoalPatch, JournalQuery, ProjectInput, ProjectJournal, ProjectPatch, QuickActivityInput,
    QuickActivityPatch, ReportAttachmentsPage, ReportAttachmentsQuery, ReportQuery, SettingsUpdate,
    SplitEntryResponse, StartTimerRequest, StartTimerResponse, TagInput, TagPatch, TaskInput,
    TaskPatch, WearActionRequest, WearSnapshot,
};
use tracker_core::attachments::AttachmentMeta;
use tracker_core::models::{
    Catalog, Client, Goal, GoalProgress, Project, QuickActivity, SettingsRecord, Tag, Task,
    TimeEntry,
};
use uuid::Uuid;

use crate::error::{CommandError, CommandResult};
use crate::local_engine::{LocalBackupInfo, LocalEngine, TimerCounts};
use crate::sync_worker::{SyncHandle, SyncStatus};

/// Shared state managed by Tauri.
pub struct AppState {
    pub engine: Arc<LocalEngine>,
    pub sync: SyncHandle,
}

type S<'a> = State<'a, AppState>;

fn uid(s: &AppState) -> Uuid {
    s.engine.user_id()
}

// ------------------------------------------------------------------- app ----

#[derive(Debug, Serialize)]
pub struct AppInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub identifier: String,
    pub platform: &'static str,
    pub is_mobile: bool,
    pub data_dir: String,
    pub db_path: String,
    pub local_user_id: Uuid,
    pub client_id: String,
    pub started_in_background: bool,
}

#[tauri::command(rename_all = "snake_case")]
pub fn app_info(app: AppHandle, s: S<'_>) -> AppInfo {
    AppInfo {
        name: "ChronoWeave",
        version: env!("CARGO_PKG_VERSION"),
        identifier: app.config().identifier.clone(),
        platform: if cfg!(target_os = "android") {
            "android"
        } else {
            std::env::consts::OS
        },
        is_mobile: cfg!(mobile),
        data_dir: s.engine.data_dir().display().to_string(),
        db_path: s.engine.db_path().display().to_string(),
        local_user_id: s.engine.user_id(),
        client_id: s.sync.client_id().to_string(),
        started_in_background: crate::started_in_background(),
    }
}

/// Brings the main window to the front (also used by notifications / tray).
#[tauri::command(rename_all = "snake_case")]
pub fn show_main_window(app: AppHandle) -> CommandResult<()> {
    crate::show_main_window(&app).map_err(Into::into)
}

// --------------------------------------------------------------- catalog ----

#[tauri::command(rename_all = "snake_case")]
pub async fn get_catalog(s: S<'_>) -> CommandResult<Catalog> {
    Ok(s.engine.store().get_catalog(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_clients(s: S<'_>) -> CommandResult<Vec<Client>> {
    Ok(s.engine.store().list_clients(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_client(s: S<'_>, input: ClientInput) -> CommandResult<Client> {
    Ok(s.engine.store().create_client(uid(&s), input).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_client(s: S<'_>, id: Uuid, patch: ClientPatch) -> CommandResult<Client> {
    Ok(s.engine.store().update_client(uid(&s), id, patch).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_client(s: S<'_>, id: Uuid) -> CommandResult<Client> {
    Ok(s.engine.store().delete_client(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_projects(s: S<'_>) -> CommandResult<Vec<Project>> {
    Ok(s.engine.store().list_projects(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn get_project(s: S<'_>, id: Uuid) -> CommandResult<Project> {
    Ok(s.engine.store().get_project(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_project(s: S<'_>, input: ProjectInput) -> CommandResult<Project> {
    Ok(s.engine.store().create_project(uid(&s), input).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_project(s: S<'_>, id: Uuid, patch: ProjectPatch) -> CommandResult<Project> {
    Ok(s.engine.store().update_project(uid(&s), id, patch).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_project(s: S<'_>, id: Uuid) -> CommandResult<Project> {
    Ok(s.engine.store().delete_project(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_tasks(s: S<'_>) -> CommandResult<Vec<Task>> {
    Ok(s.engine.store().list_tasks(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_task(s: S<'_>, input: TaskInput) -> CommandResult<Task> {
    Ok(s.engine.store().create_task(uid(&s), input).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_task(s: S<'_>, id: Uuid, patch: TaskPatch) -> CommandResult<Task> {
    Ok(s.engine.store().update_task(uid(&s), id, patch).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_task(s: S<'_>, id: Uuid) -> CommandResult<Task> {
    Ok(s.engine.store().delete_task(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_tags(s: S<'_>) -> CommandResult<Vec<Tag>> {
    Ok(s.engine.store().list_tags(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_tag(s: S<'_>, input: TagInput) -> CommandResult<Tag> {
    Ok(s.engine.store().create_tag(uid(&s), input).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_tag(s: S<'_>, id: Uuid, patch: TagPatch) -> CommandResult<Tag> {
    Ok(s.engine.store().update_tag(uid(&s), id, patch).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_tag(s: S<'_>, id: Uuid) -> CommandResult<Tag> {
    Ok(s.engine.store().delete_tag(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_quick_activities(s: S<'_>) -> CommandResult<Vec<QuickActivity>> {
    Ok(s.engine.store().list_quick_activities(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_quick_activity(
    s: S<'_>,
    input: QuickActivityInput,
) -> CommandResult<QuickActivity> {
    Ok(s.engine
        .store()
        .create_quick_activity(uid(&s), input)
        .await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_quick_activity(
    s: S<'_>,
    id: Uuid,
    patch: QuickActivityPatch,
) -> CommandResult<QuickActivity> {
    Ok(s.engine
        .store()
        .update_quick_activity(uid(&s), id, patch)
        .await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_quick_activity(s: S<'_>, id: Uuid) -> CommandResult<QuickActivity> {
    Ok(s.engine.store().delete_quick_activity(uid(&s), id).await?)
}

// ---------------------------------------------------------------- timers ----

#[tauri::command(rename_all = "snake_case")]
pub async fn list_timers(s: S<'_>) -> CommandResult<Vec<TimeEntry>> {
    s.engine.active_timers().await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn timer_counts(s: S<'_>) -> CommandResult<TimerCounts> {
    s.engine.timer_counts().await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn start_timer(
    s: S<'_>,
    req: Option<StartTimerRequest>,
) -> CommandResult<StartTimerResponse> {
    Ok(s.engine
        .store()
        .start_timer(uid(&s), req.unwrap_or_default())
        .await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn pause_timer(
    s: S<'_>,
    id: Uuid,
    at: Option<DateTime<Utc>>,
) -> CommandResult<TimeEntry> {
    Ok(s.engine.store().pause_timer(uid(&s), id, at).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn resume_timer(
    s: S<'_>,
    id: Uuid,
    at: Option<DateTime<Utc>>,
) -> CommandResult<TimeEntry> {
    Ok(s.engine.store().resume_timer(uid(&s), id, at).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn stop_timer(s: S<'_>, id: Uuid, at: Option<DateTime<Utc>>) -> CommandResult<TimeEntry> {
    Ok(s.engine.store().stop_timer(uid(&s), id, at).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn pause_all_timers(s: S<'_>) -> CommandResult<Vec<TimeEntry>> {
    s.engine.pause_all().await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn stop_all_timers(s: S<'_>) -> CommandResult<Vec<TimeEntry>> {
    s.engine.stop_all().await
}

// --------------------------------------------------------------- entries ----

#[tauri::command(rename_all = "snake_case")]
pub async fn list_entries(s: S<'_>, query: Option<EntryQuery>) -> CommandResult<Vec<TimeEntry>> {
    Ok(s.engine
        .store()
        .list_entries(uid(&s), query.unwrap_or_default())
        .await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn get_entry(s: S<'_>, id: Uuid) -> CommandResult<TimeEntry> {
    Ok(s.engine.store().get_entry(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_entry(s: S<'_>, input: EntryInput) -> CommandResult<TimeEntry> {
    Ok(s.engine.store().create_entry(uid(&s), input).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_entry(s: S<'_>, id: Uuid, patch: EntryPatch) -> CommandResult<TimeEntry> {
    Ok(s.engine.store().update_entry(uid(&s), id, patch).await?)
}

/// «Dividir aquí»: `invoke("split_entry", { id, split_at })` (mirrors
/// `POST /entries/{id}/split`).
#[tauri::command(rename_all = "snake_case")]
pub async fn split_entry(
    s: S<'_>,
    id: Uuid,
    split_at: DateTime<Utc>,
) -> CommandResult<SplitEntryResponse> {
    Ok(s.engine.store().split_entry(uid(&s), id, split_at).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_entry(s: S<'_>, id: Uuid) -> CommandResult<TimeEntry> {
    Ok(s.engine.store().delete_entry(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn restore_entry(s: S<'_>, id: Uuid) -> CommandResult<TimeEntry> {
    Ok(s.engine.store().restore_entry(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_trash(s: S<'_>) -> CommandResult<Vec<TimeEntry>> {
    Ok(s.engine.store().list_trash(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn description_suggestions(
    s: S<'_>,
    q: Option<String>,
    limit: Option<u32>,
) -> CommandResult<Vec<DescriptionSuggestion>> {
    Ok(s.engine
        .store()
        .description_suggestions(uid(&s), q.as_deref(), limit.unwrap_or(10))
        .await?)
}

// ------------------------------------------------- journal & attachments ----

#[tauri::command(rename_all = "snake_case")]
pub async fn project_journal(
    s: S<'_>,
    project_id: Uuid,
    query: Option<JournalQuery>,
) -> CommandResult<ProjectJournal> {
    Ok(s.engine
        .store()
        .get_project_journal(uid(&s), project_id, query.unwrap_or_default())
        .await?)
}

/// Attachment bytes travel base64-encoded over IPC.
#[tauri::command(rename_all = "snake_case")]
pub async fn add_attachment(
    s: S<'_>,
    entry_id: Uuid,
    filename: String,
    data_base64: String,
) -> CommandResult<AttachmentMeta> {
    let data = B64
        .decode(data_base64.trim())
        .map_err(|e| CommandError::invalid("data_base64", e.to_string()))?;
    Ok(s.engine
        .store()
        .add_attachment(uid(&s), entry_id, &filename, data)
        .await?)
}

#[derive(Debug, Serialize)]
pub struct AttachmentContent {
    pub meta: AttachmentMeta,
    pub data_base64: String,
}

#[tauri::command(rename_all = "snake_case")]
pub async fn get_attachment(s: S<'_>, id: Uuid) -> CommandResult<AttachmentContent> {
    let (meta, data) = s.engine.store().get_attachment_content(uid(&s), id).await?;
    Ok(AttachmentContent {
        meta,
        data_base64: B64.encode(data),
    })
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_attachment(s: S<'_>, id: Uuid) -> CommandResult<AttachmentMeta> {
    Ok(s.engine.store().delete_attachment(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn restore_attachment(s: S<'_>, id: Uuid) -> CommandResult<AttachmentMeta> {
    Ok(s.engine.store().restore_attachment(uid(&s), id).await?)
}

// ----------------------------------------------------------------- goals ----

#[tauri::command(rename_all = "snake_case")]
pub async fn list_goals(s: S<'_>) -> CommandResult<Vec<Goal>> {
    Ok(s.engine.store().list_goals(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_goal(s: S<'_>, input: GoalInput) -> CommandResult<Goal> {
    Ok(s.engine.store().create_goal(uid(&s), input).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn update_goal(s: S<'_>, id: Uuid, patch: GoalPatch) -> CommandResult<Goal> {
    Ok(s.engine.store().update_goal(uid(&s), id, patch).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn delete_goal(s: S<'_>, id: Uuid) -> CommandResult<Goal> {
    Ok(s.engine.store().delete_goal(uid(&s), id).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn goals_progress(s: S<'_>) -> CommandResult<Vec<GoalProgress>> {
    Ok(s.engine.store().goals_progress(uid(&s), Utc::now()).await?)
}

// --------------------------------------------------------------- reports ----

#[tauri::command(rename_all = "snake_case")]
pub async fn analytics_report(
    s: S<'_>,
    query: Option<ReportQuery>,
) -> CommandResult<AnalyticsReport> {
    Ok(s.engine
        .store()
        .analytics(uid(&s), query.unwrap_or_default(), Utc::now())
        .await?)
}

/// «Evidencias / Multimedia» page (mirrors `GET /reports/attachments`).
#[tauri::command(rename_all = "snake_case")]
pub async fn report_attachments(
    s: S<'_>,
    query: Option<ReportAttachmentsQuery>,
) -> CommandResult<ReportAttachmentsPage> {
    Ok(s.engine
        .store()
        .report_attachments(uid(&s), query.unwrap_or_default(), Utc::now())
        .await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn export_csv(s: S<'_>, query: Option<ReportQuery>) -> CommandResult<String> {
    Ok(s.engine
        .store()
        .export_csv(uid(&s), query.unwrap_or_default(), Utc::now())
        .await?)
}

#[derive(Debug, Serialize)]
pub struct ExportedFile {
    pub path: String,
    pub bytes: usize,
}

/// Writes the CSV to `path`, or to `Downloads/chronoweave-<date>.csv`.
#[tauri::command(rename_all = "snake_case")]
pub async fn export_csv_file(
    app: AppHandle,
    s: S<'_>,
    query: Option<ReportQuery>,
    path: Option<String>,
) -> CommandResult<ExportedFile> {
    let path = match path.filter(|p| !p.trim().is_empty()) {
        Some(p) => std::path::PathBuf::from(p),
        None => {
            let dir = app
                .path()
                .download_dir()
                .unwrap_or_else(|_| s.engine.data_dir().join("exports"));
            dir.join(format!(
                "chronoweave-{}.csv",
                Utc::now().format("%Y%m%d-%H%M%S")
            ))
        }
    };
    let bytes = s
        .engine
        .export_csv_to(query.unwrap_or_default(), &path)
        .await?;
    Ok(ExportedFile {
        path: path.display().to_string(),
        bytes,
    })
}

// -------------------------------------------------------------- settings ----

#[tauri::command(rename_all = "snake_case")]
pub async fn get_settings(s: S<'_>) -> CommandResult<SettingsRecord> {
    Ok(s.engine.store().get_settings(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn put_settings(s: S<'_>, update: SettingsUpdate) -> CommandResult<SettingsRecord> {
    Ok(s.engine
        .store()
        .put_settings(uid(&s), update.settings, update.expected_revision)
        .await?)
}

// ---------------------------------------------------------------- backup ----

#[tauri::command(rename_all = "snake_case")]
pub async fn export_backup(s: S<'_>) -> CommandResult<BackupBundle> {
    Ok(s.engine.store().export_backup(uid(&s)).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn import_backup(s: S<'_>, bundle: BackupBundle) -> CommandResult<ImportSummary> {
    Ok(s.engine.store().import_backup(uid(&s), bundle).await?)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn create_local_backup(s: S<'_>) -> CommandResult<LocalBackupInfo> {
    s.engine.create_local_backup().await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn list_local_backups(s: S<'_>) -> CommandResult<Vec<LocalBackupInfo>> {
    s.engine.list_local_backups()
}

#[tauri::command(rename_all = "snake_case")]
pub async fn restore_local_backup(s: S<'_>, file_name: String) -> CommandResult<ImportSummary> {
    s.engine.restore_local_backup(&file_name).await
}

// ------------------------------------------------------------ wear (local) --

/// Server-shaped watch snapshot computed from the local store.
#[tauri::command(rename_all = "snake_case")]
pub async fn wear_snapshot(s: S<'_>) -> CommandResult<WearSnapshot> {
    Ok(s.engine.store().wear_snapshot(uid(&s), Utc::now()).await?)
}

/// Applies a watch action locally (used by the Android bridge when offline).
#[tauri::command(rename_all = "snake_case")]
pub async fn wear_action(s: S<'_>, req: WearActionRequest) -> CommandResult<WearSnapshot> {
    Ok(s.engine.store().wear_action(uid(&s), req).await?)
}

// ------------------------------------------------------------------ sync ----

/// Sync server used when the user has not chosen one: the public HTTPS
/// endpoint of the self-hosted `tracker-server`. Any other server the user
/// types (e.g. the Tailscale address `https://pve01.tail70ad2d.ts.net` or a
/// LAN `http://10.0.0.88:4311`) is still accepted. Override at build time
/// with `CHRONOWEAVE_DEFAULT_SERVER_URL=https://… cargo build`.
pub const DEFAULT_SERVER_URL: &str = match option_env!("CHRONOWEAVE_DEFAULT_SERVER_URL") {
    Some(url) => url,
    None => "https://chrono.ishiroart.com",
};

/// Server URL the web UI starts from (`detectTauriServer` in apps/web):
/// the signed-in server if there is one, else [`DEFAULT_SERVER_URL`]. The
/// user can still type another address, which the UI stores and prefers.
#[tauri::command(rename_all = "snake_case")]
pub fn get_server_url(s: S<'_>) -> String {
    s.sync
        .credentials()
        .map(|c| c.server_url)
        .unwrap_or_else(|| DEFAULT_SERVER_URL.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub fn sync_status(s: S<'_>) -> SyncStatus {
    s.sync.status()
}

#[tauri::command(rename_all = "snake_case")]
pub async fn sync_now(s: S<'_>) -> CommandResult<SyncStatus> {
    s.sync.sync_now().await
}

/// Signs in to a `tracker-server` (e.g. `http://10.0.0.88:4311`) and links
/// this device. Local data is kept and merged.
#[tauri::command(rename_all = "snake_case")]
pub async fn sync_login(
    s: S<'_>,
    server_url: String,
    email: String,
    password: String,
) -> CommandResult<SyncStatus> {
    s.sync.login(&server_url, &email, &password).await
}

/// Links with tokens obtained by the web UI (e.g. Google sign-in).
#[tauri::command(rename_all = "snake_case")]
pub async fn sync_set_tokens(
    s: S<'_>,
    server_url: String,
    access_token: String,
    refresh_token: Option<String>,
) -> CommandResult<SyncStatus> {
    s.sync
        .set_tokens(&server_url, access_token, refresh_token)
        .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn sync_logout(s: S<'_>) -> CommandResult<SyncStatus> {
    s.sync.logout().await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn sync_set_interval(s: S<'_>, seconds: u64) -> CommandResult<SyncStatus> {
    s.sync.set_interval(seconds).await
}
