//! Android ↔ Wear OS bridge.
//!
//! On Android the `wear-bridge` Tauri plugin registers the Kotlin class
//! `dev.chronoweave.tracker.WearBridgePlugin` (source in
//! `apps/desktop/android-bridge/WearBridgePlugin.kt`, copied into the generated
//! Android project), which wraps `dev.chronoweave.wearbridge.WearBridgeManager`
//! from `apps/android-wear-bridge`. On desktop the same commands exist but
//! reject with `code: "unsupported_on_desktop"`, so the web UI can call them
//! unconditionally and hide the watch section on that error.
//!
//! The phone keeps the watch fresh on its own: after every data change the
//! local snapshot is pushed over the Data Layer, and whenever the sync tokens
//! change they are handed to the bridge so queued watch taps can be forwarded
//! to `tracker-server` even while the app is closed.

use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::plugin::TauriPlugin;
#[allow(unused_imports)]
use tauri::{AppHandle, Manager, Runtime, State};
use tracker_core::api::WearSnapshot;
use tracker_core::models::{Goal, GoalPeriod, GoalProgress, TimerState};

use crate::commands::AppState;
use crate::error::{CommandError, CommandResult};
use crate::local_engine::LocalEngine;
use crate::sync_worker::Credentials;

/// Plugin name (`plugin:wear-bridge|...`) and the Kotlin class it loads.
pub const PLUGIN_NAME: &str = "wear-bridge";
pub const ANDROID_PACKAGE: &str = "dev.chronoweave.tracker";
pub const ANDROID_CLASS: &str = "WearBridgePlugin";
/// Snapshot protocol version understood by `WearSyncProtocol.kt`.
pub const BRIDGE_SNAPSHOT_VERSION: u32 = 1;

// ------------------------------------------------------------- snapshot ----

/// Converts the server-shaped [`WearSnapshot`] (plus goals) into the bridge's
/// wire format (`WearSyncProtocol.kt` → `WearSnapshot.fromJson`).
pub fn bridge_snapshot(snap: &WearSnapshot, goals: &[(Goal, GoalProgress)]) -> Value {
    let active_timers: Vec<Value> = snap
        .active_timers
        .iter()
        .map(|t| {
            let running_ms = t
                .running_since_ms
                .filter(|_| t.state == TimerState::Running)
                .map_or(0, |since| (snap.server_time_ms - since).max(0));
            // Canonical Wear contract fields (see `tracker_core::api::WearTimer`).
            let mut v = json!({
                "entry_id": t.entry_id,
                "id": t.entry_id,
                "name": t.name,
                "title": t.name,
                "state": t.state.as_str(),
                "elapsed_ms": t.accumulated_ms + running_ms,
                "accumulated_ms": t.accumulated_ms,
                "color": t.color,
            });
            if let Some(since) = t.running_since_ms {
                v["running_since_ms"] = json!(since);
            }
            if let Some(qa) = t.quick_activity_id {
                v["quick_activity_id"] = json!(qa);
            }
            if let Some(r) = &t.client_ref {
                v["client_ref"] = json!(r);
            }
            // Optional badge (quick activity, else project); older watches ignore it.
            if let Some(icon) = &t.icon {
                v["icon"] = json!(icon);
            }
            v
        })
        .collect();
    let quick_activities: Vec<Value> = snap
        .quick_activities
        .iter()
        .map(|q| {
            let mut v = json!({ "id": q.id, "name": q.name, "color": q.color });
            if let Some(icon) = &q.icon {
                v["icon"] = json!(icon);
            }
            v
        })
        .collect();
    let goals_summary: Vec<Value> = goals
        .iter()
        .map(|(g, p)| {
            json!({
                "id": g.id,
                "name": g.name,
                "period": g.period,
                "actual_ms": p.actual_seconds.max(0) * 1000,
                // Older bridge builds read `progress_ms`.
                "progress_ms": p.actual_seconds.max(0) * 1000,
                "target_ms": p.target_seconds.max(0) * 1000,
                "pacing": p.pacing_status,
            })
        })
        .collect();
    let mut out = json!({
        "v": BRIDGE_SNAPSHOT_VERSION,
        "server_time_ms": snap.server_time_ms,
        "today_total_ms": snap.today_total_ms,
        "active_timers": active_timers,
        "quick_activities": quick_activities,
        "goals_summary": goals_summary,
        "acked_action_ids": snap.acked_action_ids,
    });
    if let Some((g, _)) = goals.iter().find(|(g, _)| g.period == GoalPeriod::Daily) {
        out["daily_goal_target_ms"] = json!(g.target_seconds * 1000);
    }
    // Optional, backward-compatible fields (`FlagshipFieldsTest.kt`).
    if let Some(hex) = &snap.accent_dark_hex {
        out["accent_dark_hex"] = json!(hex);
    }
    if let Some(p) = &snap.pomodoro
        && let Ok(v) = serde_json::to_value(p)
    {
        out["pomodoro"] = v;
    }
    // Quick Start catalogs (only when non-empty; the bridge trims them first
    // if a snapshot would exceed 4 KiB).
    if !snap.projects.is_empty()
        && let Ok(v) = serde_json::to_value(&snap.projects)
    {
        out["projects"] = v;
    }
    if !snap.tags.is_empty()
        && let Ok(v) = serde_json::to_value(&snap.tags)
    {
        out["tags"] = v;
    }
    out
}

/// Builds the bridge snapshot from the local (offline) store.
pub async fn local_bridge_snapshot(engine: &LocalEngine) -> CommandResult<Value> {
    let uid = engine.user_id();
    let now = Utc::now();
    let snap = engine.store().wear_snapshot(uid, now).await?;
    let goals = engine.store().list_goals(uid).await?;
    let progress = engine.store().goals_progress(uid, now).await?;
    let joined: Vec<(Goal, GoalProgress)> = progress
        .into_iter()
        .filter_map(|p| {
            goals
                .iter()
                .find(|g| g.id == p.goal_id && !g.archived)
                .map(|g| (g.clone(), p))
        })
        .collect();
    Ok(bridge_snapshot(&snap, &joined))
}

// ----------------------------------------------------------- plugin glue ----

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotArgs {
    snapshot_json: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PairConfigArgs {
    server_url: String,
    pairing_code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttl_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CredsArgs {
    server_url: String,
    access_token: String,
}

/// Result of `wear_push_pair_config`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairPushResult {
    pub reached: u32,
    pub expires_at_ms: Option<i64>,
}

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use tauri::plugin::PluginHandle;

    pub struct WearBridge<R: Runtime>(pub PluginHandle<R>);

    /// Runs a Kotlin command off the async runtime (the JNI call blocks).
    pub async fn call<R: Runtime, A: Serialize + Send + 'static>(
        app: &AppHandle<R>,
        command: &'static str,
        args: A,
    ) -> CommandResult<Value> {
        let handle = app
            .try_state::<WearBridge<R>>()
            .ok_or_else(|| {
                CommandError::new(
                    "wear_bridge_unavailable",
                    "Wear bridge plugin not registered",
                )
            })?
            .0
            .clone();
        tauri::async_runtime::spawn_blocking(move || {
            handle.run_mobile_plugin::<Value>(command, args)
        })
        .await
        .map_err(|e| CommandError::internal(e.to_string()))?
        .map_err(|e| CommandError::new("wear_bridge_error", e.to_string()))
    }
}

/// Registers the Kotlin plugin on Android; a no-op plugin elsewhere.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::<R, ()>::new(PLUGIN_NAME)
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin(ANDROID_PACKAGE, ANDROID_CLASS)?;
                _app.manage(android::WearBridge(handle));
            }
            Ok(())
        })
        .build()
}

#[allow(unused_variables)]
async fn bridge_call<R: Runtime, A: Serialize + Send + 'static>(
    app: &AppHandle<R>,
    command: &'static str,
    args: A,
    what: &str,
) -> CommandResult<Value> {
    #[cfg(target_os = "android")]
    {
        android::call(app, command, args).await
    }
    #[cfg(not(target_os = "android"))]
    {
        Err(CommandError::unsupported_on_desktop(what))
    }
}

/// Called by the sync observer when tokens change (Android only).
pub fn on_credentials_changed<R: Runtime>(app: &AppHandle<R>, creds: Option<&Credentials>) {
    let Some(c) = creds.cloned() else {
        return;
    };
    if !cfg!(target_os = "android") {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let args = CredsArgs {
            server_url: c.server_url,
            access_token: c.access_token,
        };
        if let Err(e) = bridge_call(&app, "saveSyncCreds", args, "wear_save_sync_creds").await {
            tracing::warn!(error = %e, "could not hand sync credentials to the wear bridge");
        }
    });
}

/// `true` while the user is signed in to a remote `tracker-server`: the
/// watch then gets its data from that server (through the bridge's own
/// credentials), never from the local SQLite mirror.
fn signed_in_remote<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<AppState>()
        .is_some_and(|s| s.sync.credentials().is_some())
}

/// Called after local data changed (Android only): refreshes the watch with
/// the local-engine snapshot, but only in local (signed-out) mode, so an
/// empty or partial local database never overwrites the server's data on the
/// watch.
pub fn on_data_changed<R: Runtime>(app: &AppHandle<R>, engine: Arc<LocalEngine>) {
    if !cfg!(target_os = "android") || signed_in_remote(app) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Credentials may have arrived while this task was queued.
        if signed_in_remote(&app) {
            return;
        }
        let result = async {
            let snapshot = local_bridge_snapshot(&engine).await?;
            let args = SnapshotArgs {
                snapshot_json: snapshot.to_string(),
            };
            bridge_call(&app, "pushSnapshot", args, "wear_push_snapshot").await
        }
        .await;
        if let Err(e) = result {
            tracing::debug!(error = %e, "watch snapshot not delivered");
        }
    });
}

// ------------------------------------------------------------- commands ----

/// Watches connected to this phone: `[{id, display_name, is_nearby, has_app}]`.
#[tauri::command(rename_all = "snake_case")]
pub async fn wear_list_watches(app: AppHandle) -> CommandResult<Value> {
    let v = bridge_call(&app, "listWatches", json!({}), "wear_list_watches").await?;
    Ok(v.get("watches").cloned().unwrap_or(v))
}

/// Pushes a snapshot to the watch (`snapshot_json` omitted = build it from
/// the local store). Resolves to `{ bytes }`.
#[tauri::command(rename_all = "snake_case")]
pub async fn wear_push_snapshot(
    app: AppHandle,
    s: State<'_, AppState>,
    snapshot_json: Option<String>,
) -> CommandResult<Value> {
    if !cfg!(target_os = "android") {
        return Err(CommandError::unsupported_on_desktop("wear_push_snapshot"));
    }
    let snapshot_json = match snapshot_json {
        Some(j) => {
            serde_json::from_str::<Value>(&j)?;
            j
        }
        None => local_bridge_snapshot(&s.engine).await?.to_string(),
    };
    bridge_call(
        &app,
        "pushSnapshot",
        SnapshotArgs { snapshot_json },
        "wear_push_snapshot",
    )
    .await
}

/// Sends server URL + pairing code to the watch. Without `pairing_code` a
/// fresh six-digit code is requested from the server for the signed-in account.
#[tauri::command(rename_all = "snake_case")]
pub async fn wear_push_pair_config(
    app: AppHandle,
    s: State<'_, AppState>,
    server_url: Option<String>,
    pairing_code: Option<String>,
    ttl_ms: Option<i64>,
) -> CommandResult<PairPushResult> {
    if !cfg!(target_os = "android") {
        return Err(CommandError::unsupported_on_desktop(
            "wear_push_pair_config",
        ));
    }
    let creds = s.sync.credentials();
    let server_url = match server_url.or_else(|| creds.as_ref().map(|c| c.server_url.clone())) {
        Some(u) => crate::sync_worker::normalize_server_url(&u)?,
        None => {
            return Err(CommandError::new(
                "sync_not_configured",
                "sign in to a ChronoWeave server first",
            ));
        }
    };
    let (code, expires_at_ms, ttl_ms) = match pairing_code {
        Some(code) => (code, None, ttl_ms),
        None => {
            let pc = s.sync.transport().create_wear_pair_code().await?;
            let ttl = ttl_ms.or(Some(pc.expires_in * 1000));
            (pc.code, Some(pc.expires_at.timestamp_millis()), ttl)
        }
    };
    let v = bridge_call(
        &app,
        "pushPairConfig",
        PairConfigArgs {
            server_url,
            pairing_code: code,
            ttl_ms,
        },
        "wear_push_pair_config",
    )
    .await?;
    Ok(PairPushResult {
        reached: v["reached"].as_u64().unwrap_or(0) as u32,
        expires_at_ms,
    })
}

/// Sign-out: the bridge forgets the token, its offline queue and the cached
/// snapshot, so the watch stops acting for the previous account.
#[tauri::command(rename_all = "snake_case")]
pub async fn wear_clear_sync_creds(app: AppHandle) -> CommandResult<Value> {
    if !cfg!(target_os = "android") {
        return Err(CommandError::unsupported_on_desktop(
            "wear_clear_sync_creds",
        ));
    }
    bridge_call(&app, "clearSyncCreds", json!({}), "wear_clear_sync_creds").await
}

/// Stores server URL + access token in the bridge (Android Keystore) so watch
/// taps reach the server while the app is closed. Defaults to the sync session.
#[tauri::command(rename_all = "snake_case")]
pub async fn wear_save_sync_creds(
    app: AppHandle,
    s: State<'_, AppState>,
    server_url: Option<String>,
    access_token: Option<String>,
) -> CommandResult<Value> {
    if !cfg!(target_os = "android") {
        return Err(CommandError::unsupported_on_desktop("wear_save_sync_creds"));
    }
    let creds = s.sync.credentials();
    let server_url = server_url
        .or_else(|| creds.as_ref().map(|c| c.server_url.clone()))
        .ok_or_else(|| CommandError::new("sync_not_configured", "no server configured"))?;
    let access_token = access_token
        .or_else(|| creds.as_ref().map(|c| c.access_token.clone()))
        .ok_or_else(|| CommandError::new("sync_not_configured", "not signed in"))?;
    bridge_call(
        &app,
        "saveSyncCreds",
        CredsArgs {
            server_url: crate::sync_worker::normalize_server_url(&server_url)?,
            access_token,
        },
        "wear_save_sync_creds",
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracker_core::api::{WearProject, WearQuickActivity, WearTag, WearTimer};
    use tracker_core::models::{GoalScope, PacingStatus};
    use uuid::Uuid;

    #[test]
    fn bridge_snapshot_matches_wear_protocol() {
        let running = Uuid::new_v4();
        let paused = Uuid::new_v4();
        let snap = WearSnapshot {
            v: 1,
            server_time_ms: 1_000_000,
            today_total_ms: 5_400_000,
            daily_goal_target_ms: Some(4 * 3_600_000),
            active_timers: vec![
                WearTimer {
                    entry_id: running,
                    id: running,
                    name: "Reading".into(),
                    title: "Reading".into(),
                    color: "#943B20".into(),
                    state: TimerState::Running,
                    elapsed_ms: 120_000,
                    accumulated_ms: 60_000,
                    running_since_ms: Some(940_000),
                    quick_activity_id: None,
                    client_ref: Some("watch-1".into()),
                    icon: Some("📚".into()),
                },
                WearTimer {
                    entry_id: paused,
                    id: paused,
                    name: "Coding".into(),
                    title: "Coding".into(),
                    color: "#165879".into(),
                    state: TimerState::Paused,
                    elapsed_ms: 120_000,
                    accumulated_ms: 120_000,
                    running_since_ms: None,
                    quick_activity_id: None,
                    client_ref: None,
                    icon: None,
                },
            ],
            quick_activities: vec![WearQuickActivity {
                id: Uuid::new_v4(),
                name: "Study".into(),
                color: "#315F4B".into(),
                icon: Some("📚".into()),
            }],
            goals_summary: Vec::new(),
            acked_action_ids: vec!["watch-1".into()],
            accent_dark_hex: Some("#A7D0B3".into()),
            pomodoro: Some(tracker_core::api::WearPomodoro {
                phase: tracker_core::models::PomodoroPhase::Focus,
                cycle_index: 2,
                cycles_per_long_break: 4,
                focus_seconds: 1500,
                short_seconds: 300,
                long_seconds: 1200,
                entry_id: Some(running),
                block_id: "blk-1".into(),
                due_at_ms: Some(1_440_000),
                paused: false,
                remaining_seconds: 1440,
            }),
            projects: vec![WearProject {
                id: Uuid::nil(),
                name: "Tesis".into(),
                color: "#165879".into(),
                icon: Some("🎓".into()),
            }],
            tags: vec![WearTag {
                id: Uuid::nil(),
                name: "foco".into(),
                color: "#943B20".into(),
                icon: None,
            }],
        };
        let now = Utc::now();
        let goal = Goal {
            id: Uuid::new_v4(),
            user_id: Uuid::new_v4(),
            name: "Deep work".into(),
            target_seconds: 4 * 3600,
            period: GoalPeriod::Daily,
            scope: GoalScope::All,
            start_date: None,
            end_date: None,
            archived: false,
            revision: 1,
            updated_at: now,
            deleted_at: None,
        };
        let progress = GoalProgress {
            goal_id: goal.id,
            period_start: now.date_naive(),
            period_end: now.date_naive(),
            actual_seconds: 3600,
            target_seconds: 4 * 3600,
            progress_ratio: 0.25,
            remaining_seconds: 3 * 3600,
            expected_seconds: 3600,
            pacing_status: PacingStatus::OnTrack,
            current_streak: 0,
            best_streak: 0,
        };
        let v = bridge_snapshot(&snap, &[(goal, progress)]);
        assert_eq!(v["v"], 1);
        assert_eq!(v["server_time_ms"], 1_000_000);
        assert_eq!(v["active_timers"][0]["entry_id"], json!(running));
        assert_eq!(v["active_timers"][0]["state"], "running");
        assert_eq!(v["active_timers"][0]["elapsed_ms"], 120_000);
        assert_eq!(v["active_timers"][1]["state"], "paused");
        assert_eq!(v["active_timers"][1]["elapsed_ms"], 120_000);
        assert_eq!(v["quick_activities"][0]["icon"], "📚");
        assert_eq!(v["goals_summary"][0]["period"], "daily");
        assert_eq!(v["goals_summary"][0]["progress_ms"], 3_600_000);
        assert_eq!(v["goals_summary"][0]["actual_ms"], 3_600_000);
        assert_eq!(v["goals_summary"][0]["pacing"], "on_track");
        assert_eq!(v["active_timers"][0]["id"], json!(running));
        assert_eq!(v["active_timers"][0]["title"], "Reading");
        assert_eq!(v["active_timers"][0]["client_ref"], "watch-1");
        assert_eq!(v["acked_action_ids"], json!(["watch-1"]));
        assert_eq!(v["daily_goal_target_ms"], 4 * 3_600_000);
        assert_eq!(v["active_timers"][0]["icon"], "📚");
        assert!(v["active_timers"][1].get("icon").is_none());
        assert_eq!(v["accent_dark_hex"], "#A7D0B3");
        assert_eq!(v["pomodoro"]["phase"], "focus");
        assert_eq!(v["pomodoro"]["cycle_index"], 2);
        assert_eq!(v["pomodoro"]["focus_seconds"], 1500);
        assert_eq!(v["pomodoro"]["entry_id"], json!(running));
        assert_eq!(v["pomodoro"]["due_at_ms"], 1_440_000);
        assert_eq!(v["pomodoro"]["remaining_seconds"], 1440);
        assert!(v["pomodoro"].get("paused").is_none());
        assert_eq!(v["projects"][0]["name"], "Tesis");
        assert_eq!(v["projects"][0]["icon"], "🎓");
        assert_eq!(v["tags"][0]["color"], "#943B20");
        assert!(v["tags"][0].get("icon").is_none());
        assert!(v.to_string().len() < 4096);
    }

    #[test]
    fn bridge_snapshot_omits_optional_fields_for_older_watches() {
        let snap = WearSnapshot {
            v: 1,
            server_time_ms: 1,
            today_total_ms: 0,
            daily_goal_target_ms: None,
            active_timers: Vec::new(),
            quick_activities: Vec::new(),
            goals_summary: Vec::new(),
            acked_action_ids: Vec::new(),
            accent_dark_hex: None,
            pomodoro: None,
            projects: Vec::new(),
            tags: Vec::new(),
        };
        let v = bridge_snapshot(&snap, &[]);
        assert!(v.get("accent_dark_hex").is_none());
        assert!(v.get("pomodoro").is_none());
        assert!(v.get("projects").is_none());
        assert!(v.get("tags").is_none());
    }

    #[tokio::test]
    async fn local_snapshot_builds_offline() {
        let dir = tempfile::tempdir().unwrap();
        let engine = LocalEngine::open(dir.path()).await.unwrap();
        let v = local_bridge_snapshot(&engine).await.unwrap();
        assert!(!v["quick_activities"].as_array().unwrap().is_empty());
        assert!(v["active_timers"].as_array().unwrap().is_empty());
        assert!(v["server_time_ms"].as_i64().unwrap() > 0);
        assert_eq!(v["accent_dark_hex"], "#FFAF91");
    }
}
