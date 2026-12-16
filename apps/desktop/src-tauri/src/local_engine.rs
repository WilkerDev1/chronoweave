//! Offline-first local engine.
//!
//! The app owns a real SQLite database (`local.db`, WAL) inside the OS app-data
//! directory, opened through `tracker-storage` — the very same persistence layer
//! the sync server uses. Every feature (catalog, multi-timers, entries, journal
//! and attachments, goals, analytics, CSV, settings, backups) therefore works
//! with no network at all; the [`crate::sync_worker`] replicates the local sync
//! log to a `tracker-server` whenever one is configured and reachable.
//!
//! * Linux: `~/.local/share/dev.chronoweave.tracker/local.db`
//! * Android: `<app files dir>/local.db`
//!
//! The device has exactly one local account (`device.json` remembers its id).
//! Its id never leaves the device: the server re-owns pushed entities to the
//! signed-in server account, and pulled entities are re-owned locally.

use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tracker_core::analytics::BackupBundle;
use tracker_core::api::{EntryQuery, ReportQuery};
use tracker_core::models::{PomodoroSession, TimeEntry, TimerState};
use tracker_storage::{NewUser, Store};
use uuid::Uuid;

use crate::error::{CommandError, CommandResult};
use crate::secure_fs;

pub const DB_FILE: &str = "local.db";
pub const DEVICE_FILE: &str = "device.json";
pub const BACKUP_DIR: &str = "backups";
/// Synthetic e-mail of the single on-device account (never synced).
pub const LOCAL_ACCOUNT_EMAIL: &str = "device@local.chronoweave.dev";
/// Local backups kept by [`LocalEngine::create_local_backup`].
pub const KEEP_LOCAL_BACKUPS: usize = 14;

/// Persisted identity of the on-device account.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceIdentity {
    pub local_user_id: Uuid,
    /// Highest local sync-log seq right after the starter data was seeded.
    /// Lets the first sync adopt the server's catalog instead of duplicating
    /// the starter quick activities when nothing was edited locally yet.
    pub seed_seq: i64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LocalBackupInfo {
    pub file_name: String,
    pub path: String,
    pub size: u64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimerCounts {
    pub running: usize,
    pub paused: usize,
}

pub struct LocalEngine {
    store: Store,
    data_dir: PathBuf,
    identity: DeviceIdentity,
}

impl std::fmt::Debug for LocalEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalEngine")
            .field("data_dir", &self.data_dir)
            .field("local_user_id", &self.identity.local_user_id)
            .finish_non_exhaustive()
    }
}

/// Best-effort IANA zone of the host (`Europe/Madrid`, ...), validated by the core.
fn host_timezone() -> Option<String> {
    let tz = iana_time_zone::get_timezone().ok()?;
    tracker_core::models::validate_timezone(&tz).ok()?;
    Some(tz)
}

impl LocalEngine {
    /// Opens (creating on first run) the local database in `data_dir`.
    pub async fn open(data_dir: impl Into<PathBuf>) -> CommandResult<Self> {
        let data_dir = data_dir.into();
        secure_fs::private_dir(&data_dir)?;
        let db_path = data_dir.join(DB_FILE);
        let store = Store::open(&db_path).await?;
        for suffix in ["", "-wal", "-shm"] {
            let p = PathBuf::from(format!("{}{suffix}", db_path.display()));
            if p.exists() {
                let _ = secure_fs::restrict(&p);
            }
        }
        let device_path = data_dir.join(DEVICE_FILE);
        let identity = match secure_fs::read_json::<DeviceIdentity>(&device_path)? {
            Some(id) if store.get_user(id.local_user_id).await.is_ok() => id,
            _ => {
                // First run (or device.json lost): reuse the local account if the
                // database already has one, otherwise create and seed it.
                let user = match store.find_user_by_email(LOCAL_ACCOUNT_EMAIL).await? {
                    Some(existing) => existing.user,
                    None => {
                        store
                            .create_user(NewUser {
                                email: LOCAL_ACCOUNT_EMAIL.into(),
                                display_name: Some("ChronoWeave".into()),
                                timezone: host_timezone(),
                                ..NewUser::default()
                            })
                            .await?
                    }
                };
                let identity = DeviceIdentity {
                    local_user_id: user.id,
                    seed_seq: store.current_seq(user.id).await?,
                    created_at: Utc::now(),
                };
                secure_fs::write_json(&device_path, &identity)?;
                identity
            }
        };
        tracing::info!(db = %db_path.display(), user = %identity.local_user_id, "local engine ready");
        Ok(Self {
            store,
            data_dir,
            identity,
        })
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    pub fn user_id(&self) -> Uuid {
        self.identity.local_user_id
    }

    pub fn identity(&self) -> &DeviceIdentity {
        &self.identity
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn db_path(&self) -> PathBuf {
        self.data_dir.join(DB_FILE)
    }

    // ------------------------------------------------------------- timers

    /// Running and paused timers. Pomodoro blocks that came due while the
    /// app slept are closed first (at their due time), so a focus timer is
    /// never shown running past its end.
    pub async fn active_timers(&self) -> CommandResult<Vec<TimeEntry>> {
        self.resolve_due_pomodoros().await?;
        Ok(self.store.list_active_timers(self.user_id()).await?)
    }

    // ----------------------------------------------------------- pomodoro

    /// Closes due Pomodoro blocks and breaks. The on-device database has no
    /// per-second sweeper (no wake-ups on battery): due work is resolved
    /// lazily whenever timers or the session are read.
    pub async fn resolve_due_pomodoros(&self) -> CommandResult<usize> {
        Ok(self.store.resolve_due_pomodoros().await?)
    }

    /// The device account's current Pomodoro session (due work resolved).
    pub async fn pomodoro(&self) -> CommandResult<Option<PomodoroSession>> {
        Ok(self.store.get_pomodoro(self.user_id()).await?)
    }

    pub async fn timer_counts(&self) -> CommandResult<TimerCounts> {
        let mut counts = TimerCounts::default();
        for t in self.active_timers().await? {
            match t.state {
                TimerState::Running => counts.running += 1,
                TimerState::Paused => counts.paused += 1,
                _ => {}
            }
        }
        Ok(counts)
    }

    /// Pauses every running timer (tray "Pausar todos"). Returns the paused entries.
    pub async fn pause_all(&self) -> CommandResult<Vec<TimeEntry>> {
        let now = Utc::now();
        let mut paused = Vec::new();
        for t in self.active_timers().await? {
            if t.state == TimerState::Running {
                paused.push(
                    self.store
                        .pause_timer(self.user_id(), t.id, Some(now))
                        .await?,
                );
            }
        }
        Ok(paused)
    }

    /// Stops every active (running or paused) timer.
    pub async fn stop_all(&self) -> CommandResult<Vec<TimeEntry>> {
        let now = Utc::now();
        let mut stopped = Vec::new();
        for t in self.active_timers().await? {
            stopped.push(
                self.store
                    .stop_timer(self.user_id(), t.id, Some(now))
                    .await?,
            );
        }
        Ok(stopped)
    }

    // ------------------------------------------------------------ exports

    /// Writes the CSV export to `path` and returns the number of bytes written.
    pub async fn export_csv_to(&self, q: ReportQuery, path: &Path) -> CommandResult<usize> {
        let csv = self.store.export_csv(self.user_id(), q, Utc::now()).await?;
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        tokio::fs::write(path, csv.as_bytes()).await?;
        Ok(csv.len())
    }

    // ------------------------------------------------------------ backups

    pub fn backup_dir(&self) -> PathBuf {
        self.data_dir.join(BACKUP_DIR)
    }

    /// Full JSON backup (entities, settings, attachments) into `backups/`,
    /// pruning all but the newest [`KEEP_LOCAL_BACKUPS`].
    pub async fn create_local_backup(&self) -> CommandResult<LocalBackupInfo> {
        let bundle: BackupBundle = self.store.export_backup(self.user_id()).await?;
        let now = Utc::now();
        let file_name = format!(
            "chronoweave-backup-{}.json",
            now.format("%Y%m%d-%H%M%S%.3f")
        );
        secure_fs::private_dir(&self.backup_dir())?;
        let path = self.backup_dir().join(&file_name);
        let bytes = serde_json::to_vec(&bundle)?;
        let size = bytes.len() as u64;
        let write_path = path.clone();
        tokio::task::spawn_blocking(move || secure_fs::write_private(&write_path, &bytes))
            .await
            .map_err(|e| CommandError::internal(e.to_string()))??;
        self.prune_backups(KEEP_LOCAL_BACKUPS)?;
        Ok(LocalBackupInfo {
            file_name,
            path: path.display().to_string(),
            size,
            created_at: now,
        })
    }

    /// Local backups, newest first.
    pub fn list_local_backups(&self) -> CommandResult<Vec<LocalBackupInfo>> {
        let dir = self.backup_dir();
        let mut out = Vec::new();
        let rd = match std::fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
            Err(e) => return Err(e.into()),
        };
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !(name.starts_with("chronoweave-backup-") && name.ends_with(".json")) {
                continue;
            }
            let meta = entry.metadata()?;
            let created_at = meta
                .modified()
                .map(DateTime::<Utc>::from)
                .unwrap_or_else(|_| Utc::now());
            out.push(LocalBackupInfo {
                path: entry.path().display().to_string(),
                file_name: name,
                size: meta.len(),
                created_at,
            });
        }
        // File names embed a sortable timestamp.
        out.sort_by(|a, b| b.file_name.cmp(&a.file_name));
        Ok(out)
    }

    fn prune_backups(&self, keep: usize) -> CommandResult<()> {
        for old in self.list_local_backups()?.into_iter().skip(keep) {
            let _ = std::fs::remove_file(&old.path);
        }
        Ok(())
    }

    /// Restores (merges) a backup file previously created by this app.
    pub async fn restore_local_backup(
        &self,
        file_name: &str,
    ) -> CommandResult<tracker_core::analytics::ImportSummary> {
        if file_name.contains(['/', '\\']) || file_name.starts_with('.') {
            return Err(CommandError::invalid(
                "file_name",
                "must be a plain file name",
            ));
        }
        let bytes = tokio::fs::read(self.backup_dir().join(file_name)).await?;
        let bundle: BackupBundle = serde_json::from_slice(&bytes)?;
        Ok(self.store.import_backup(self.user_id(), bundle).await?)
    }

    /// Creates a backup when the newest one is older than `max_age` (daily safety net).
    pub async fn ensure_recent_backup(
        &self,
        max_age: chrono::Duration,
    ) -> CommandResult<Option<LocalBackupInfo>> {
        let fresh = self
            .list_local_backups()?
            .first()
            .is_some_and(|b| Utc::now() - b.created_at < max_age);
        if fresh {
            return Ok(None);
        }
        self.create_local_backup().await.map(Some)
    }

    /// Plain entry listing helper used by the tray / reminders.
    pub async fn running_entries(&self) -> CommandResult<Vec<TimeEntry>> {
        self.resolve_due_pomodoros().await?;
        Ok(self
            .store
            .list_entries(
                self.user_id(),
                EntryQuery {
                    state: Some(TimerState::Running),
                    limit: Some(100),
                    ..EntryQuery::default()
                },
            )
            .await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracker_core::api::{EntryInput, ProjectInput, StartTimerRequest};
    use tracker_core::models::EntryKind;

    #[tokio::test]
    async fn first_run_creates_and_reopens_the_same_local_account() {
        let dir = tempfile::tempdir().unwrap();
        let a = LocalEngine::open(dir.path()).await.unwrap();
        let uid = a.user_id();
        assert!(a.identity().seed_seq > 0, "starter data is seeded");
        // Starter quick activities exist offline.
        let catalog = a.store().get_catalog(uid).await.unwrap();
        assert!(!catalog.quick_activities.is_empty());
        a.store().close().await;
        drop(a);

        let b = LocalEngine::open(dir.path()).await.unwrap();
        assert_eq!(b.user_id(), uid);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(DEVICE_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[tokio::test]
    async fn recovers_identity_when_device_file_is_lost() {
        let dir = tempfile::tempdir().unwrap();
        let a = LocalEngine::open(dir.path()).await.unwrap();
        let uid = a.user_id();
        a.store().close().await;
        drop(a);
        std::fs::remove_file(dir.path().join(DEVICE_FILE)).unwrap();
        let b = LocalEngine::open(dir.path()).await.unwrap();
        assert_eq!(b.user_id(), uid);
    }

    #[tokio::test]
    async fn due_pomodoro_closes_at_its_due_time_when_timers_are_read() {
        use tracker_core::api::StartPomodoroRequest;
        use tracker_core::models::PomodoroPhase;
        let dir = tempfile::tempdir().unwrap();
        let e = LocalEngine::open(dir.path()).await.unwrap();
        let started = e
            .store()
            .start_pomodoro(
                e.user_id(),
                StartPomodoroRequest {
                    block_id: Some("local-1".into()),
                    focus_seconds: 1,
                    short_seconds: 60,
                    long_seconds: 120,
                    description: Some("Enfoque".into()),
                    ..StartPomodoroRequest::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(e.timer_counts().await.unwrap().running, 1);
        tokio::time::sleep(std::time::Duration::from_millis(1_150)).await;
        // Reading timers resolves the expired block (no background sweeper).
        assert_eq!(e.timer_counts().await.unwrap(), TimerCounts::default());
        let session = e.pomodoro().await.unwrap().unwrap();
        assert_eq!(session.phase, PomodoroPhase::Idle);
        assert!(session.break_ready());
        assert_eq!(session.cycle_index, 2);
        let entry = e
            .store()
            .get_entry(e.user_id(), started.started.id)
            .await
            .unwrap();
        assert_eq!(entry.state, TimerState::Completed);
        assert_eq!(entry.elapsed_ms(Utc::now()), 1_000);
    }

    #[tokio::test]
    async fn multi_timers_pause_all_and_stop_all_offline() {
        let dir = tempfile::tempdir().unwrap();
        let e = LocalEngine::open(dir.path()).await.unwrap();
        let uid = e.user_id();
        let project = e
            .store()
            .create_project(
                uid,
                ProjectInput {
                    name: "Tesis".into(),
                    ..ProjectInput::default()
                },
            )
            .await
            .unwrap();
        for desc in ["Escribir", "Leer"] {
            e.store()
                .start_timer(
                    uid,
                    StartTimerRequest {
                        description: Some(desc.into()),
                        project_id: Some(project.id),
                        ..StartTimerRequest::default()
                    },
                )
                .await
                .unwrap();
        }
        assert_eq!(
            e.timer_counts().await.unwrap(),
            TimerCounts {
                running: 2,
                paused: 0
            }
        );
        assert_eq!(e.running_entries().await.unwrap().len(), 2);
        assert_eq!(e.pause_all().await.unwrap().len(), 2);
        assert_eq!(
            e.timer_counts().await.unwrap(),
            TimerCounts {
                running: 0,
                paused: 2
            }
        );
        assert_eq!(e.stop_all().await.unwrap().len(), 2);
        assert_eq!(e.timer_counts().await.unwrap(), TimerCounts::default());
    }

    #[tokio::test]
    async fn backups_csv_and_restore_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let e = LocalEngine::open(dir.path()).await.unwrap();
        let uid = e.user_id();
        let end = Utc::now() - chrono::Duration::minutes(5);
        e.store()
            .create_entry(
                uid,
                EntryInput {
                    id: None,
                    description: "Revisión".into(),
                    notes: "notas".into(),
                    project_id: None,
                    task_id: None,
                    tag_ids: vec![],
                    quick_activity_id: None,
                    kind: EntryKind::default(),
                    start_time: end - chrono::Duration::hours(1),
                    end_time: end,
                },
            )
            .await
            .unwrap();

        let first = e.create_local_backup().await.unwrap();
        assert!(first.size > 0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for p in [dir.path().to_path_buf(), e.backup_dir()] {
                let mode = std::fs::metadata(&p).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o700, "{}", p.display());
            }
        }
        assert!(
            e.ensure_recent_backup(chrono::Duration::hours(24))
                .await
                .unwrap()
                .is_none()
        );
        let listed = e.list_local_backups().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].file_name, first.file_name);
        let summary = e.restore_local_backup(&first.file_name).await.unwrap();
        let _ = summary;
        assert!(e.restore_local_backup("../evil.json").await.is_err());

        for _ in 0..(KEEP_LOCAL_BACKUPS + 2) {
            e.create_local_backup().await.unwrap();
        }
        assert_eq!(e.list_local_backups().unwrap().len(), KEEP_LOCAL_BACKUPS);

        let csv_path = dir.path().join("exports/report.csv");
        let bytes = e
            .export_csv_to(
                ReportQuery {
                    from: Some((end - chrono::Duration::days(1)).date_naive()),
                    to: Some(Utc::now().date_naive() + chrono::Duration::days(1)),
                    ..ReportQuery::default()
                },
                &csv_path,
            )
            .await
            .unwrap();
        assert!(bytes > 0);
        let csv = std::fs::read_to_string(csv_path).unwrap();
        assert!(csv.contains("Revisión"), "csv: {csv}");
    }
}
