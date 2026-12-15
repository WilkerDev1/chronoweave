//! Native notifications: long-running timer reminders and sync conflicts.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use tauri::{AppHandle, Runtime};
use tauri_plugin_notification::NotificationExt;
use tracker_core::models::{TimeEntry, TimerState};
use tracker_core::sync::{ConflictResolution, SyncConflict};
use uuid::Uuid;

use crate::local_engine::LocalEngine;

const CHECK_EVERY: Duration = Duration::from_secs(60);

/// Shows a native notification (best effort: failures are only logged).
pub fn show<R: Runtime>(app: &AppHandle<R>, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        tracing::warn!(error = %e, "notification failed");
    }
}

/// Running timers that crossed `hours` and were not announced yet.
pub fn long_running<'a>(
    timers: &'a [TimeEntry],
    hours: u16,
    now: DateTime<Utc>,
    announced: &HashSet<Uuid>,
) -> Vec<&'a TimeEntry> {
    if hours == 0 {
        return Vec::new();
    }
    let limit_ms = i64::from(hours) * 3_600_000;
    timers
        .iter()
        .filter(|t| t.state == TimerState::Running)
        .filter(|t| !announced.contains(&t.id))
        .filter(|t| t.elapsed_ms(now) >= limit_ms)
        .collect()
}

pub fn format_elapsed(ms: i64) -> String {
    let mins = ms.max(0) / 60_000;
    let (h, m) = (mins / 60, mins % 60);
    if h == 0 {
        format!("{m} min")
    } else {
        format!("{h} h {m:02} min")
    }
}

pub fn long_timer_message(t: &TimeEntry, now: DateTime<Utc>) -> (String, String) {
    let name = if t.description.trim().is_empty() {
        "Un temporizador".to_string()
    } else {
        format!("«{}»", t.description.trim())
    };
    (
        "Temporizador largo".to_string(),
        format!(
            "{name} lleva {} en marcha. ¿Sigues con ello?",
            format_elapsed(t.elapsed_ms(now))
        ),
    )
}

/// Message for conflicts where a local edit was replaced by the server version.
pub fn conflict_message(conflicts: &[SyncConflict]) -> Option<(String, String)> {
    let lost = conflicts
        .iter()
        .filter(|c| c.resolution == ConflictResolution::ServerWins)
        .count();
    (lost > 0).then(|| {
        (
            "Conflicto de sincronización".to_string(),
            if lost == 1 {
                "Un cambio hecho en este dispositivo fue reemplazado por una versión más reciente de otro dispositivo.".to_string()
            } else {
                format!(
                    "{lost} cambios hechos en este dispositivo fueron reemplazados por versiones más recientes de otros dispositivos."
                )
            },
        )
    })
}

/// Checks running timers every minute against `settings.long_timer_hours`.
pub fn spawn_long_timer_monitor<R: Runtime>(app: AppHandle<R>, engine: Arc<LocalEngine>) {
    tauri::async_runtime::spawn(async move {
        let mut announced: HashSet<Uuid> = HashSet::new();
        loop {
            tokio::time::sleep(CHECK_EVERY).await;
            let Ok(settings) = engine.store().get_settings(engine.user_id()).await else {
                continue;
            };
            let Ok(timers) = engine.active_timers().await else {
                continue;
            };
            let now = Utc::now();
            // Forget timers that stopped, so a restarted one can remind again.
            announced.retain(|id| timers.iter().any(|t| t.id == *id));
            for t in long_running(&timers, settings.settings.long_timer_hours, now, &announced) {
                let (title, body) = long_timer_message(t, now);
                show(&app, &title, &body);
                announced.insert(t.id);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracker_core::models::EntryFields;
    use tracker_core::sync::SyncEntityType;

    fn running(desc: &str, started_hours_ago: i64, now: DateTime<Utc>) -> TimeEntry {
        TimeEntry::start_running(
            Uuid::new_v4(),
            Uuid::new_v4(),
            EntryFields {
                description: desc.into(),
                ..EntryFields::default()
            },
            now - chrono::Duration::hours(started_hours_ago),
            now,
        )
    }

    #[test]
    fn long_timers_are_announced_once() {
        let now = Utc::now();
        let timers = vec![running("Tesis", 9, now), running("Leer", 1, now)];
        let mut seen = HashSet::new();
        let hits = long_running(&timers, 8, now, &seen);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].description, "Tesis");
        seen.insert(hits[0].id);
        assert!(long_running(&timers, 8, now, &seen).is_empty());
        assert!(
            long_running(&timers, 0, now, &HashSet::new()).is_empty(),
            "0 disables"
        );
        let (title, body) = long_timer_message(hits[0], now);
        assert_eq!(title, "Temporizador largo");
        assert!(
            body.contains("«Tesis»") && body.contains("9 h 00 min"),
            "{body}"
        );
    }

    #[test]
    fn elapsed_formatting() {
        assert_eq!(format_elapsed(59_000), "0 min");
        assert_eq!(format_elapsed(25 * 60_000), "25 min");
        assert_eq!(format_elapsed((2 * 60 + 5) * 60_000), "2 h 05 min");
    }

    #[test]
    fn only_lost_local_edits_raise_a_conflict_notification() {
        let c = |resolution| SyncConflict {
            change_id: Uuid::new_v4(),
            entity_type: SyncEntityType::Project,
            entity_id: Uuid::new_v4(),
            base_revision: Some(1),
            server_revision: 3,
            resolution,
            server_payload: None,
        };
        assert!(conflict_message(&[c(ConflictResolution::ClientWins)]).is_none());
        let (_, one) = conflict_message(&[c(ConflictResolution::ServerWins)]).unwrap();
        assert!(one.starts_with("Un cambio"));
        let (_, two) = conflict_message(&[
            c(ConflictResolution::ServerWins),
            c(ConflictResolution::ServerWins),
        ])
        .unwrap();
        assert!(two.starts_with("2 cambios"));
    }
}
