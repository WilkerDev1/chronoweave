//! ChronoWeave Tauri 2 host (Linux-first desktop + Android).
//!
//! * [`local_engine`] – offline-first SQLite store in the app-data dir.
//! * [`commands`] – IPC commands mirroring the REST API.
//! * [`sync_worker`] – background delta sync with `tracker-server`.
//! * [`notify`] – long-timer reminders and conflict notifications.
//! * `tray` – system tray (desktop only).
//! * [`haptics`] – native haptic feedback (Android; validated no-op elsewhere).
//! * [`timer_notif`] – live timer foreground notification (Android; no-op elsewhere).
//! * [`mobile`] – Wear OS bridge commands (Android; `unsupported_on_desktop` elsewhere).
//!
//! CLI: `chronoweave-desktop [--background]`. `--background` starts hidden in
//! the tray (used by `chronoweave-desktop.service` at login).

pub mod commands;
pub mod error;
pub mod haptics;
pub mod local_engine;
pub mod mobile;
pub mod notify;
pub mod oauth_loopback;
pub mod secure_fs;
pub mod sync_worker;
pub mod timer_notif;
#[cfg(desktop)]
pub mod tray;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow, WebviewWindowBuilder};
use tracker_core::sync::{SyncConflict, SyncEntityType};

use crate::commands::AppState;
use crate::local_engine::LocalEngine;
use crate::sync_worker::{
    Credentials, DataChanged, EVENT_DATA_CHANGED, EVENT_SYNC_STATE, SyncHandle, SyncObserver,
    SyncStatus,
};

pub const MAIN_WINDOW: &str = "main";
pub const BACKGROUND_FLAG: &str = "--background";

static STARTED_IN_BACKGROUND: AtomicBool = AtomicBool::new(false);

pub fn started_in_background() -> bool {
    STARTED_IN_BACKGROUND.load(Ordering::Relaxed)
}

/// `true` when the arguments ask for a hidden (tray-only) start.
pub fn wants_background<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|a| a.as_ref() == BACKGROUND_FLAG)
}

/// Shows (creating if needed), unminimises and focuses the main window.
pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let window = match app.get_webview_window(MAIN_WINDOW) {
        Some(w) => w,
        None => create_main_window(app)?,
    };
    window.show()?;
    #[cfg(desktop)]
    {
        let _ = window.unminimize();
    }
    window.set_focus()
}

fn create_main_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN_WINDOW)
        .cloned()
        .unwrap_or_default();
    WebviewWindowBuilder::from_config(app, &config)?.build()
}

/// Bridges worker notifications to Tauri events, the tray and notifications.
struct TauriObserver<R: Runtime> {
    app: AppHandle<R>,
    engine: Arc<LocalEngine>,
}

impl<R: Runtime> SyncObserver for TauriObserver<R> {
    fn status_changed(&self, status: &SyncStatus) {
        let _ = self.app.emit(EVENT_SYNC_STATE, status);
        #[cfg(desktop)]
        tray::update(&self.app, None, Some(status.state));
    }

    fn conflicts(&self, conflicts: &[SyncConflict]) {
        if let Some((title, body)) = notify::conflict_message(conflicts) {
            notify::show(&self.app, &title, &body);
        }
    }

    fn data_changed(&self, change: &DataChanged) {
        let _ = self.app.emit(EVENT_DATA_CHANGED, change);
        if change.entity_types.iter().any(|t| {
            matches!(
                t,
                SyncEntityType::TimeEntry | SyncEntityType::QuickActivity | SyncEntityType::Goal
            )
        }) {
            #[cfg(desktop)]
            {
                let app = self.app.clone();
                let engine = self.engine.clone();
                tauri::async_runtime::spawn(async move {
                    if let Ok(counts) = engine.timer_counts().await {
                        tray::update(&app, Some(counts), None);
                    }
                });
            }
            mobile::on_data_changed(&self.app, self.engine.clone());
        }
    }

    fn credentials_changed(&self, creds: Option<&Credentials>) {
        mobile::on_credentials_changed(&self.app, creds);
    }
}

fn init_tracing() {
    use tracing_subscriber::EnvFilter;
    let filter = EnvFilter::try_from_env("CHRONOWEAVE_LOG")
        .unwrap_or_else(|_| EnvFilter::new("info,chronoweave_desktop_lib=info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}

fn setup<R: Runtime>(
    app: &mut tauri::App<R>,
    background: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let data_dir = app.path().app_data_dir()?;
    let engine = Arc::new(tauri::async_runtime::block_on(LocalEngine::open(
        &data_dir,
    ))?);
    let observer = Arc::new(TauriObserver {
        app: handle.clone(),
        engine: engine.clone(),
    });
    let sync = SyncHandle::spawn(engine.clone(), observer)?;
    app.manage(AppState {
        engine: engine.clone(),
        sync,
    });

    #[cfg(desktop)]
    {
        // A missing appindicator library must not take the app down.
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| tray::build(&handle))) {
            Ok(Ok(())) => {
                let (h, e) = (handle.clone(), engine.clone());
                tauri::async_runtime::spawn(async move {
                    if let Ok(counts) = e.timer_counts().await {
                        tray::update(&h, Some(counts), None);
                    }
                });
            }
            Ok(Err(e)) => tracing::warn!(error = %e, "system tray unavailable"),
            Err(_) => tracing::warn!("system tray unavailable (appindicator library missing?)"),
        }
    }

    let window = create_main_window(&handle)?;
    if background {
        tracing::info!("started in background (tray only)");
    } else {
        window.show()?;
        let _ = window.set_focus();
    }

    notify::spawn_long_timer_monitor(handle.clone(), engine.clone());
    // Daily local backup safety net.
    tauri::async_runtime::spawn(async move {
        loop {
            match engine
                .ensure_recent_backup(chrono::Duration::hours(24))
                .await
            {
                Ok(Some(b)) => tracing::info!(file = %b.file_name, "local backup created"),
                Ok(None) => {}
                Err(e) => tracing::warn!(error = %e, "local backup failed"),
            }
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        }
    });
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_tracing();
    let background = cfg!(desktop) && wants_background(std::env::args());
    STARTED_IN_BACKGROUND.store(background, Ordering::Relaxed);

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        // Must be the first plugin: a second launch focuses the running app.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if !wants_background(&argv) {
                let _ = show_main_window(app);
            }
        }));
    }
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(mobile::init())
        .plugin(haptics::init())
        .plugin(timer_notif::init())
        .setup(move |app| setup(app, background))
        .on_window_event(|window, event| {
            // Closing the window keeps timers, reminders and sync running in
            // the tray; "Salir" in the tray quits.
            #[cfg(desktop)]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && window.label() == MAIN_WINDOW
                && window
                    .app_handle()
                    .try_state::<tray::TrayHandles<tauri::Wry>>()
                    .is_some()
            {
                api.prevent_close();
                let _ = window.hide();
            }
            #[cfg(mobile)]
            let _ = (window, event);
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::show_main_window,
            // catalog
            commands::get_catalog,
            commands::list_clients,
            commands::create_client,
            commands::update_client,
            commands::delete_client,
            commands::list_projects,
            commands::get_project,
            commands::create_project,
            commands::update_project,
            commands::delete_project,
            commands::list_tasks,
            commands::create_task,
            commands::update_task,
            commands::delete_task,
            commands::list_tags,
            commands::create_tag,
            commands::update_tag,
            commands::delete_tag,
            commands::list_quick_activities,
            commands::create_quick_activity,
            commands::update_quick_activity,
            commands::delete_quick_activity,
            // timers
            commands::list_timers,
            commands::timer_counts,
            commands::start_timer,
            commands::pause_timer,
            commands::resume_timer,
            commands::stop_timer,
            commands::pause_all_timers,
            commands::stop_all_timers,
            // entries & journal
            commands::list_entries,
            commands::get_entry,
            commands::create_entry,
            commands::update_entry,
            commands::delete_entry,
            commands::restore_entry,
            commands::split_entry,
            commands::list_trash,
            commands::description_suggestions,
            commands::project_journal,
            commands::add_attachment,
            commands::get_attachment,
            commands::delete_attachment,
            commands::restore_attachment,
            // goals & reports
            commands::list_goals,
            commands::create_goal,
            commands::update_goal,
            commands::delete_goal,
            commands::goals_progress,
            commands::analytics_report,
            commands::report_attachments,
            commands::export_csv,
            commands::export_csv_file,
            // settings & backups
            commands::get_settings,
            commands::put_settings,
            commands::export_backup,
            commands::import_backup,
            commands::create_local_backup,
            commands::list_local_backups,
            commands::restore_local_backup,
            // watch (local engine)
            commands::wear_snapshot,
            commands::wear_action,
            // sync
            commands::get_server_url,
            commands::sync_status,
            commands::sync_now,
            commands::sync_login,
            commands::sync_set_tokens,
            commands::sync_logout,
            commands::sync_set_interval,
            // Wear OS bridge (Android)
            mobile::wear_list_watches,
            mobile::wear_push_snapshot,
            mobile::wear_push_pair_config,
            mobile::wear_save_sync_creds,
            mobile::wear_clear_sync_creds,
            // native haptics (Android; no-op on desktop)
            haptics::haptics_trigger,
            // live timer notification (Android; no-op on desktop)
            timer_notif::sync_timer_notification,
            timer_notif::drain_timer_notification_actions,
            timer_notif::request_notification_permission,
            // desktop OAuth loopback receiver
            oauth_loopback::start_oauth_loopback,
        ])
        .run(tauri::generate_context!())
        .expect("error while running ChronoWeave");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_flag_detection() {
        assert!(wants_background(["chronoweave-desktop", "--background"]));
        assert!(!wants_background(["chronoweave-desktop"]));
        assert!(!wants_background(["chronoweave-desktop", "--backgroundx"]));
    }
}
