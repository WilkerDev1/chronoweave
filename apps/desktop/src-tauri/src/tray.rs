//! System tray (desktop only): live running-timer status plus
//! "Abrir ChronoWeave", "Pausar todos", "Sincronizar ahora" and "Salir".
//!
//! On Linux the tray uses libayatana-appindicator (StatusNotifierItem), where
//! hover tooltips are not shown by most shells, so the live status is also the
//! first (disabled) menu entry and the indicator label.

use std::sync::Mutex;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use crate::commands::AppState;
use crate::local_engine::TimerCounts;
use crate::sync_worker::SyncState;

pub const TRAY_ID: &str = "chronoweave-tray";
const MENU_OPEN: &str = "open";
const MENU_PAUSE_ALL: &str = "pause_all";
const MENU_SYNC: &str = "sync_now";
const MENU_QUIT: &str = "quit";

/// Handles kept to update the tray later.
pub struct TrayHandles<R: Runtime> {
    pub icon: TrayIcon<R>,
    pub status_item: MenuItem<R>,
    pub sync_item: MenuItem<R>,
    last: Mutex<(TimerCounts, Option<SyncState>)>,
}

/// "2 en marcha · 1 en pausa" style summary.
pub fn timers_label(c: TimerCounts) -> String {
    match (c.running, c.paused) {
        (0, 0) => "Sin temporizadores activos".to_string(),
        (r, 0) => format!(
            "{r} {} en marcha",
            plural(r, "temporizador", "temporizadores")
        ),
        (0, p) => format!(
            "{p} {} en pausa",
            plural(p, "temporizador", "temporizadores")
        ),
        (r, p) => format!("{r} en marcha · {p} en pausa"),
    }
}

fn plural<'a>(n: usize, one: &'a str, many: &'a str) -> &'a str {
    if n == 1 { one } else { many }
}

pub fn sync_label(state: Option<SyncState>) -> &'static str {
    match state {
        Some(SyncState::Synced) => "Sincronizar ahora (al día)",
        Some(SyncState::Syncing) => "Sincronizando…",
        Some(SyncState::Conflict) => "Sincronizar ahora (conflicto resuelto)",
        Some(SyncState::Offline) | None => "Sincronizar ahora (sin conexión)",
    }
}

pub fn tooltip(c: TimerCounts) -> String {
    format!("ChronoWeave — {}", timers_label(c))
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let status_item = MenuItem::with_id(
        app,
        "status",
        timers_label(TimerCounts::default()),
        false,
        None::<&str>,
    )?;
    let open = MenuItem::with_id(app, MENU_OPEN, "Abrir ChronoWeave", true, None::<&str>)?;
    let pause_all = MenuItem::with_id(app, MENU_PAUSE_ALL, "Pausar todos", true, None::<&str>)?;
    let sync_item = MenuItem::with_id(app, MENU_SYNC, "Sincronizar ahora", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, "Salir", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &status_item,
            &PredefinedMenuItem::separator(app)?,
            &open,
            &pause_all,
            &sync_item,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(tooltip(TimerCounts::default()))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_OPEN => {
                if let Err(e) = crate::show_main_window(app) {
                    tracing::warn!(error = %e, "could not show window");
                }
            }
            MENU_PAUSE_ALL => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let engine = app.state::<AppState>().engine.clone();
                    match engine.pause_all().await {
                        Ok(paused) => tracing::info!(count = paused.len(), "paused all timers"),
                        Err(e) => tracing::warn!(error = %e, "pause all failed"),
                    }
                });
            }
            MENU_SYNC => app.state::<AppState>().sync.kick(),
            MENU_QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let _ = crate::show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let icon = builder.build(app)?;
    app.manage(TrayHandles {
        icon,
        status_item,
        sync_item,
        last: Mutex::new((TimerCounts::default(), None)),
    });
    Ok(())
}

/// Updates the tray; cheap no-op when nothing changed.
pub fn update<R: Runtime>(
    app: &AppHandle<R>,
    counts: Option<TimerCounts>,
    sync: Option<SyncState>,
) {
    let Some(h) = app.try_state::<TrayHandles<R>>() else {
        return;
    };
    let Ok(mut last) = h.last.lock() else {
        return;
    };
    let counts = counts.unwrap_or(last.0);
    let sync = sync.or(last.1);
    if *last == (counts, sync) {
        return;
    }
    if last.0 != counts {
        let _ = h.status_item.set_text(timers_label(counts));
        let _ = h.icon.set_tooltip(Some(tooltip(counts)));
        // Indicator label next to the icon (Linux) / menu-bar title (macOS).
        let title = (counts.running > 0).then(|| format!("{}", counts.running));
        let _ = h.icon.set_title(title);
    }
    if last.1 != sync {
        let _ = h.sync_item.set_text(sync_label(sync));
        let _ = h.sync_item.set_enabled(sync != Some(SyncState::Syncing));
    }
    *last = (counts, sync);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_spanish_and_pluralised() {
        let c = |running, paused| TimerCounts { running, paused };
        assert_eq!(timers_label(c(0, 0)), "Sin temporizadores activos");
        assert_eq!(timers_label(c(1, 0)), "1 temporizador en marcha");
        assert_eq!(timers_label(c(3, 0)), "3 temporizadores en marcha");
        assert_eq!(timers_label(c(0, 2)), "2 temporizadores en pausa");
        assert_eq!(timers_label(c(2, 1)), "2 en marcha · 1 en pausa");
        assert_eq!(tooltip(c(1, 0)), "ChronoWeave — 1 temporizador en marcha");
        assert_eq!(sync_label(Some(SyncState::Syncing)), "Sincronizando…");
    }
}
