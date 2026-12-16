//! Native live timer notification (Android foreground service).
//!
//! On Android the `timer-notification` Tauri plugin registers the Kotlin class
//! `dev.chronoweave.tracker.TimerNotificationPlugin`, which drives
//! `ChronoTimerNotificationService`: an ongoing, silent notification whose
//! clock is the system chronometer (no per-second wakeups) with "Pausar /
//! Reanudar" and "Detener" buttons. The service only exists while a timer runs.
//!
//! Button taps come back through a Rust [`Channel`](tauri::ipc::Channel)
//! attached with the plugin's built-in `registerListener` command. They are
//! held in an [`ActionInbox`] until the WebView says it listens by invoking
//! [`drain_timer_notification_actions`] (which returns the queued taps); from
//! then on taps are re-emitted live as [`EVENT_TIMER_NOTIFICATION_ACTION`]
//! (`{ action: "pause" | "resume" | "stop", entry_id }`). Every page load
//! (reload, cold start) closes the inbox again, so a tap made before the new
//! page mounted its listener is never lost.
//!
//! `sync_timer_notification` calls go through one ordered worker
//! ([`SyncSequencer`]): JNI calls never overlap or reorder, and a burst of
//! updates collapses to the newest state (an optional client `seq` also
//! drops states that arrive out of order).
//!
//! On desktop the commands are validated no-ops.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::plugin::TauriPlugin;
#[allow(unused_imports)]
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// Plugin name and the Kotlin class it loads.
pub const PLUGIN_NAME: &str = "timer-notification";
pub const ANDROID_PACKAGE: &str = "dev.chronoweave.tracker";
pub const ANDROID_CLASS: &str = "TimerNotificationPlugin";

/// Tauri event emitted when a notification button is tapped.
pub const EVENT_TIMER_NOTIFICATION_ACTION: &str = "timer-notification-action";
/// Kotlin plugin event name the Rust channel listens to.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const PLUGIN_EVENT_ACTION: &str = "action";

/// Longest title shown in the notification (characters).
pub const MAX_TITLE_CHARS: usize = 80;
/// Title used when the timer has no description/activity name.
pub const FALLBACK_TITLE: &str = "Cronómetro activo";

/// Taps held until the WebView drains them (oldest dropped beyond this).
pub const MAX_PENDING_ACTIONS: usize = 16;
/// A held tap older than this is stale (the user moved on) and is dropped.
pub const PENDING_ACTION_TTL: Duration = Duration::from_secs(10 * 60);

/// State pushed by the web UI whenever the running timers change.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct TimerNotificationState {
    /// Optional monotonic counter of the page (e.g. an incrementing number):
    /// a state older than the last one applied is ignored. Without it, calls
    /// are applied in arrival order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    /// User setting: `false` removes the notification and stops the service.
    pub enabled: bool,
    /// Running + paused timers; `0` removes the notification.
    pub running_count: u32,
    /// Entry targeted by the notification buttons.
    pub primary_entry_id: Option<String>,
    /// e.g. `Deep Work S24 + Watch`.
    pub primary_title: Option<String>,
    /// `now - elapsed` of the primary timer, in Unix epoch ms (drives the chronometer).
    pub effective_start_epoch_ms: Option<i64>,
    /// The primary timer is paused: no ticking clock, "Reanudar" instead of "Pausar".
    pub paused: bool,
}

impl TimerNotificationState {
    /// Normalised wire args for the Kotlin `sync` command.
    fn to_wire(&self) -> SyncArgs {
        let entry_id = self
            .primary_entry_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let show = self.enabled && self.running_count > 0 && entry_id.is_some();
        let title = self
            .primary_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_chars(s, MAX_TITLE_CHARS))
            .unwrap_or_else(|| FALLBACK_TITLE.to_owned());
        SyncArgs {
            show,
            running_count: if show { self.running_count } else { 0 },
            entry_id: if show { entry_id } else { None },
            title,
            effective_start_epoch_ms: self.effective_start_epoch_ms.filter(|ms| *ms > 0),
            paused: self.paused,
        }
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((idx, _)) => format!("{}…", s[..idx].trim_end()),
        None => s.to_owned(),
    }
}

/// Wire args of the Kotlin `sync` command (only built on Android).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncArgs {
    show: bool,
    running_count: u32,
    entry_id: Option<String>,
    title: String,
    effective_start_epoch_ms: Option<i64>,
    paused: bool,
}

/// Result of [`sync_timer_notification`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimerNotificationSyncResult {
    /// `true` when the notification is (or is about to be) visible.
    pub shown: bool,
}

/// Result of [`request_notification_permission`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationPermission {
    pub granted: bool,
}

/// What a notification button asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimerNotificationActionKind {
    Pause,
    Resume,
    Stop,
}

/// Payload of [`EVENT_TIMER_NOTIFICATION_ACTION`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimerNotificationAction {
    pub action: TimerNotificationActionKind,
    pub entry_id: String,
}

impl TimerNotificationAction {
    /// Parses a payload sent by the Kotlin plugin; rejects blank entry ids.
    pub fn from_json(value: serde_json::Value) -> Option<Self> {
        let action: Self = serde_json::from_value(value).ok()?;
        let entry_id = action.entry_id.trim();
        if entry_id.is_empty() {
            return None;
        }
        Some(Self {
            action: action.action,
            entry_id: entry_id.to_owned(),
        })
    }
}

// ------------------------------------------------------------ sync worker --

struct SeqSlot<A, T> {
    /// Highest sequence accepted so far (client `seq` or arrival order).
    newest: u64,
    /// State waiting to be applied (always the newest accepted one).
    pending: Option<A>,
    /// Result of the last applied state, returned to coalesced callers.
    last: Option<T>,
}

/// Ordered, coalescing executor for notification updates: one apply at a
/// time (FIFO gate) and always with the newest accepted state, so the system
/// notification can never end up showing an older state than the UI.
pub struct SyncSequencer<A, T> {
    arrivals: AtomicU64,
    slot: Mutex<SeqSlot<A, T>>,
    gate: tokio::sync::Mutex<()>,
}

impl<A, T> Default for SyncSequencer<A, T> {
    fn default() -> Self {
        Self {
            arrivals: AtomicU64::new(0),
            slot: Mutex::new(SeqSlot {
                newest: 0,
                pending: None,
                last: None,
            }),
            gate: tokio::sync::Mutex::new(()),
        }
    }
}

impl<A, T: Clone> SyncSequencer<A, T> {
    /// Submits `args` (with an optional client sequence) and waits for its
    /// turn. Returns the result of the state applied in this turn, or of the
    /// newer state that superseded it; `stale` when it was older than one
    /// already accepted and nothing ran.
    pub async fn submit<F, Fut>(&self, client_seq: Option<u64>, args: A, apply: F, stale: T) -> T
    where
        F: FnOnce(A) -> Fut,
        Fut: Future<Output = T>,
    {
        let seq = match client_seq {
            Some(s) => s,
            None => self.arrivals.fetch_add(1, Ordering::SeqCst) + 1,
        };
        {
            let mut slot = self.slot.lock().unwrap_or_else(|p| p.into_inner());
            if seq <= slot.newest && client_seq.is_some() {
                return stale;
            }
            slot.newest = slot.newest.max(seq);
            slot.pending = Some(args);
        }
        let _turn = self.gate.lock().await;
        let next = self
            .slot
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .pending
            .take();
        match next {
            Some(args) => {
                let result = apply(args).await;
                self.slot.lock().unwrap_or_else(|p| p.into_inner()).last = Some(result.clone());
                result
            }
            // A caller that queued before us already applied our (newer) state.
            None => self
                .slot
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .last
                .clone()
                .unwrap_or(stale),
        }
    }

    /// A new page starts its own `seq` counter from scratch.
    pub fn reset(&self) {
        let mut slot = self.slot.lock().unwrap_or_else(|p| p.into_inner());
        slot.newest = 0;
        self.arrivals.store(0, Ordering::SeqCst);
    }
}

type NotifSequencer = SyncSequencer<SyncArgs, Result<TimerNotificationSyncResult, String>>;

// ----------------------------------------------------------- action inbox --

#[derive(Default)]
struct InboxState {
    /// The WebView drained the inbox since the last page load: taps go live.
    ready: bool,
    queue: VecDeque<(Instant, TimerNotificationAction)>,
}

/// Holds notification taps until the WebView is listening.
#[derive(Default)]
pub struct ActionInbox(Mutex<InboxState>);

impl ActionInbox {
    fn state(&self) -> std::sync::MutexGuard<'_, InboxState> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// A tap arrived: `Some` when it must be emitted live now (the WebView
    /// listens); otherwise it is held for [`Self::drain`].
    pub fn deliver(&self, action: TimerNotificationAction) -> Option<TimerNotificationAction> {
        let mut st = self.state();
        if st.ready {
            return Some(action);
        }
        st.queue.push_back((Instant::now(), action));
        while st.queue.len() > MAX_PENDING_ACTIONS {
            st.queue.pop_front();
        }
        None
    }

    /// The WebView mounted its listener: returns (and clears) the held taps,
    /// oldest first and without stale ones; later taps are emitted live.
    pub fn drain(&self) -> Vec<TimerNotificationAction> {
        let mut st = self.state();
        st.ready = true;
        st.queue
            .drain(..)
            .filter(|(at, _)| at.elapsed() <= PENDING_ACTION_TTL)
            .map(|(_, a)| a)
            .collect()
    }

    /// A page (re)load started: hold taps until the new page drains them.
    pub fn close(&self) {
        self.state().ready = false;
    }

    #[cfg(test)]
    fn backdate_all(&self, by: Duration) {
        for (at, _) in self.state().queue.iter_mut() {
            *at -= by;
        }
    }
}

/// Routes one tap through the inbox (emits it live when the WebView listens).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn route_action<R: Runtime>(app: &AppHandle<R>, action: TimerNotificationAction) {
    let live = match app.try_state::<ActionInbox>() {
        Some(inbox) => inbox.deliver(action),
        None => Some(action),
    };
    if let Some(action) = live {
        let _ = app.emit(EVENT_TIMER_NOTIFICATION_ACTION, &action);
    } else {
        tracing::debug!("timer notification action held until the WebView listens");
    }
}

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use tauri::ipc::{Channel, InvokeResponseBody};
    use tauri::plugin::PluginHandle;

    pub struct TimerNotif<R: Runtime>(pub PluginHandle<R>);

    #[derive(Serialize)]
    struct RegisterListenerArgs {
        event: &'static str,
        handler: Channel<serde_json::Value>,
    }

    /// Attaches the Rust channel that turns notification taps into Tauri events.
    pub fn attach_listener<R: Runtime>(app: &AppHandle<R>, handle: PluginHandle<R>) {
        let emitter = app.clone();
        let channel = Channel::<serde_json::Value>::new(move |body: InvokeResponseBody| {
            match body.deserialize::<serde_json::Value>() {
                Ok(value) => match TimerNotificationAction::from_json(value) {
                    Some(action) => {
                        tracing::info!(
                            action = ?action.action,
                            entry_id = %action.entry_id,
                            "timer notification action"
                        );
                        route_action(&emitter, action);
                    }
                    None => tracing::debug!("ignored malformed timer notification action"),
                },
                Err(e) => tracing::debug!(error = %e, "unreadable timer notification action"),
            }
            Ok(())
        });
        // The JNI call blocks: keep it off the setup thread.
        drop(tauri::async_runtime::spawn_blocking(move || {
            let args = RegisterListenerArgs {
                event: PLUGIN_EVENT_ACTION,
                handler: channel,
            };
            if let Err(e) = handle.run_mobile_plugin::<serde_json::Value>("registerListener", args)
            {
                tracing::warn!(error = %e, "timer notification listener not attached");
            }
        }));
    }

    pub async fn sync<R: Runtime>(
        app: &AppHandle<R>,
        seq: Option<u64>,
        args: SyncArgs,
    ) -> Result<TimerNotificationSyncResult, String> {
        let Some(state) = app.try_state::<TimerNotif<R>>() else {
            tracing::debug!("timer notification plugin not registered");
            return Ok(TimerNotificationSyncResult::default());
        };
        let handle = state.0.clone();
        let Some(sequencer) = app.try_state::<NotifSequencer>() else {
            return Ok(TimerNotificationSyncResult::default());
        };
        let shown = args.show;
        sequencer
            .submit(
                seq,
                args,
                |args| async move {
                    tauri::async_runtime::spawn_blocking(move || {
                        handle
                            .run_mobile_plugin::<TimerNotificationSyncResult>("sync", args)
                            .map_err(|e| e.to_string())
                    })
                    .await
                    .map_err(|e| e.to_string())?
                },
                Ok(TimerNotificationSyncResult { shown }),
            )
            .await
    }

    pub async fn request_permission<R: Runtime>(
        app: &AppHandle<R>,
    ) -> Result<NotificationPermission, String> {
        let Some(state) = app.try_state::<TimerNotif<R>>() else {
            return Ok(NotificationPermission { granted: false });
        };
        let handle = state.0.clone();
        // Blocks until the user answers the system dialog.
        tauri::async_runtime::spawn_blocking(move || {
            handle
                .run_mobile_plugin::<NotificationPermission>("requestPostNotifications", ())
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

/// Registers the Kotlin plugin on Android; a no-op plugin elsewhere.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::<R, ()>::new(PLUGIN_NAME)
        .setup(|app, _api| {
            app.manage(ActionInbox::default());
            app.manage(NotifSequencer::default());
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin(ANDROID_PACKAGE, ANDROID_CLASS)?;
                android::attach_listener(app, handle.clone());
                app.manage(android::TimerNotif(handle));
            }
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                let app = webview.app_handle();
                if let Some(inbox) = app.try_state::<ActionInbox>() {
                    inbox.close();
                }
                if let Some(seq) = app.try_state::<NotifSequencer>() {
                    seq.reset();
                }
            }
        })
        .build()
}

/// Shows, updates or removes the live timer notification.
///
/// JS: `invoke("sync_timer_notification", { state: { enabled, running_count,
/// primary_entry_id, primary_title, effective_start_epoch_ms, paused } })`
/// → `{ shown }`. Desktop: always `{ shown: false }`.
#[tauri::command(rename_all = "snake_case")]
pub async fn sync_timer_notification(
    app: AppHandle,
    state: TimerNotificationState,
) -> Result<TimerNotificationSyncResult, String> {
    let args = state.to_wire();
    #[cfg(target_os = "android")]
    {
        android::sync(&app, state.seq, args).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, args);
        Ok(TimerNotificationSyncResult::default())
    }
}

/// The WebView mounted its `timer-notification-action` listener: returns the
/// taps made while nobody listened (oldest first, at most
/// [`MAX_PENDING_ACTIONS`], none older than [`PENDING_ACTION_TTL`]) and
/// clears them; later taps arrive as live events. Call it once after every
/// page load, right after `listen(...)` resolves.
///
/// JS: `invoke("drain_timer_notification_actions")` → `[{ action, entry_id }]`.
#[tauri::command(rename_all = "snake_case")]
pub fn drain_timer_notification_actions(app: AppHandle) -> Vec<TimerNotificationAction> {
    app.try_state::<ActionInbox>()
        .map(|inbox| inbox.drain())
        .unwrap_or_default()
}

/// Android 13+: asks for `POST_NOTIFICATIONS` (only while the system still
/// allows a prompt) → `{ granted }`. Older Android reports whether
/// notifications are enabled; desktop always `{ granted: true }`.
#[tauri::command(rename_all = "snake_case")]
pub async fn request_notification_permission(
    app: AppHandle,
) -> Result<NotificationPermission, String> {
    #[cfg(target_os = "android")]
    {
        android::request_permission(&app).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(NotificationPermission { granted: true })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn running() -> TimerNotificationState {
        TimerNotificationState {
            seq: None,
            enabled: true,
            running_count: 2,
            primary_entry_id: Some("e-1".into()),
            primary_title: Some("Deep Work S24 + Watch".into()),
            effective_start_epoch_ms: Some(1_765_800_000_000),
            paused: false,
        }
    }

    #[test]
    fn state_deserializes_from_snake_case() {
        let v = json!({
            "enabled": true,
            "running_count": 2,
            "primary_entry_id": "e-1",
            "primary_title": "Deep Work S24 + Watch",
            "effective_start_epoch_ms": 1_765_800_000_000_i64,
            "paused": false
        });
        let s: TimerNotificationState = serde_json::from_value(v).unwrap();
        assert_eq!(s, running());
    }

    #[test]
    fn wire_args_are_camel_case() {
        let v = serde_json::to_value(running().to_wire()).unwrap();
        assert_eq!(
            v,
            json!({
                "show": true,
                "runningCount": 2,
                "entryId": "e-1",
                "title": "Deep Work S24 + Watch",
                "effectiveStartEpochMs": 1_765_800_000_000_i64,
                "paused": false
            })
        );
    }

    #[test]
    fn hidden_when_disabled_idle_or_without_entry() {
        let disabled = TimerNotificationState {
            enabled: false,
            ..running()
        };
        let idle = TimerNotificationState {
            running_count: 0,
            ..running()
        };
        let no_entry = TimerNotificationState {
            primary_entry_id: Some("   ".into()),
            ..running()
        };
        for s in [disabled, idle, no_entry, TimerNotificationState::default()] {
            let w = s.to_wire();
            assert!(!w.show, "{s:?}");
            assert_eq!(w.running_count, 0);
            assert_eq!(w.entry_id, None);
        }
    }

    #[test]
    fn title_is_trimmed_truncated_and_has_fallback() {
        let blank = TimerNotificationState {
            primary_title: Some("  ".into()),
            ..running()
        };
        assert_eq!(blank.to_wire().title, FALLBACK_TITLE);
        let none = TimerNotificationState {
            primary_title: None,
            ..running()
        };
        assert_eq!(none.to_wire().title, FALLBACK_TITLE);
        let long = TimerNotificationState {
            primary_title: Some("ñ".repeat(200)),
            ..running()
        };
        let t = long.to_wire().title;
        assert_eq!(t.chars().count(), MAX_TITLE_CHARS + 1);
        assert!(t.ends_with('…'));
    }

    #[test]
    fn non_positive_start_is_dropped() {
        let s = TimerNotificationState {
            effective_start_epoch_ms: Some(0),
            ..running()
        };
        assert_eq!(s.to_wire().effective_start_epoch_ms, None);
    }

    #[test]
    fn action_payload_round_trip() {
        for (wire, kind) in [
            ("pause", TimerNotificationActionKind::Pause),
            ("resume", TimerNotificationActionKind::Resume),
            ("stop", TimerNotificationActionKind::Stop),
        ] {
            let a =
                TimerNotificationAction::from_json(json!({ "action": wire, "entry_id": " e-9 " }))
                    .unwrap();
            assert_eq!(a.action, kind);
            assert_eq!(a.entry_id, "e-9");
            assert_eq!(
                serde_json::to_value(&a).unwrap(),
                json!({ "action": wire, "entry_id": "e-9" })
            );
        }
        assert!(
            TimerNotificationAction::from_json(json!({ "action": "skip", "entry_id": "e" }))
                .is_none()
        );
        assert!(
            TimerNotificationAction::from_json(json!({ "action": "stop", "entry_id": "" }))
                .is_none()
        );
        assert!(TimerNotificationAction::from_json(json!({ "action": "stop" })).is_none());
    }

    #[test]
    fn optional_seq_is_accepted() {
        let s: TimerNotificationState = serde_json::from_value(
            json!({"enabled": true, "running_count": 1, "paused": false, "seq": 7}),
        )
        .unwrap();
        assert_eq!(s.seq, Some(7));
    }

    fn tap(entry: &str) -> TimerNotificationAction {
        TimerNotificationAction {
            action: TimerNotificationActionKind::Stop,
            entry_id: entry.into(),
        }
    }

    #[test]
    fn inbox_holds_taps_until_the_webview_drains_them() {
        let inbox = ActionInbox::default();
        assert_eq!(
            inbox.deliver(tap("a")),
            None,
            "held before the WebView listens"
        );
        assert_eq!(inbox.deliver(tap("b")), None);
        assert_eq!(inbox.drain(), vec![tap("a"), tap("b")]);
        assert!(inbox.drain().is_empty(), "consumed once");
        // Listening: live.
        assert_eq!(inbox.deliver(tap("c")), Some(tap("c")));
        // Reload: held again until the new page drains.
        inbox.close();
        assert_eq!(inbox.deliver(tap("d")), None);
        assert_eq!(inbox.drain(), vec![tap("d")]);
    }

    #[test]
    fn inbox_is_bounded_and_drops_stale_taps() {
        let inbox = ActionInbox::default();
        for i in 0..(MAX_PENDING_ACTIONS + 4) {
            inbox.deliver(tap(&i.to_string()));
        }
        let all = inbox.drain();
        assert_eq!(all.len(), MAX_PENDING_ACTIONS);
        assert_eq!(all[0], tap("4"), "oldest dropped first");
        inbox.close();
        inbox.deliver(tap("old"));
        inbox.backdate_all(PENDING_ACTION_TTL + Duration::from_secs(1));
        inbox.deliver(tap("new"));
        assert_eq!(inbox.drain(), vec![tap("new")]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn sequencer_applies_in_order_and_coalesces_to_the_newest() {
        use std::sync::Arc;
        let seq: Arc<SyncSequencer<u32, u32>> = Arc::default();
        let applied = Arc::new(Mutex::new(Vec::new()));
        let in_flight = Arc::new(AtomicU64::new(0));
        let mut tasks = Vec::new();
        for i in 1..=20u32 {
            let (seq, applied, in_flight) = (seq.clone(), applied.clone(), in_flight.clone());
            tasks.push(tokio::spawn(async move {
                seq.submit(
                    None,
                    i,
                    |v| async move {
                        assert_eq!(
                            in_flight.fetch_add(1, Ordering::SeqCst),
                            0,
                            "never overlaps"
                        );
                        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                        applied.lock().unwrap().push(v);
                        in_flight.fetch_sub(1, Ordering::SeqCst);
                        v
                    },
                    0,
                )
                .await
            }));
            tokio::task::yield_now().await;
        }
        for t in tasks {
            t.await.unwrap();
        }
        let applied = applied.lock().unwrap().clone();
        assert!(!applied.is_empty());
        assert!(applied.windows(2).all(|w| w[0] < w[1]), "{applied:?}");
        assert_eq!(*applied.last().unwrap(), 20, "the newest state wins");
    }

    #[tokio::test]
    async fn sequencer_drops_out_of_order_client_states() {
        let seq: SyncSequencer<&str, &str> = SyncSequencer::default();
        assert_eq!(
            seq.submit(Some(5), "five", |v| async move { v }, "stale")
                .await,
            "five"
        );
        assert_eq!(
            seq.submit(Some(3), "three", |v| async move { v }, "stale")
                .await,
            "stale"
        );
        assert_eq!(
            seq.submit(Some(6), "six", |v| async move { v }, "stale")
                .await,
            "six"
        );
        seq.reset();
        assert_eq!(
            seq.submit(Some(1), "reloaded", |v| async move { v }, "stale")
                .await,
            "reloaded"
        );
    }

    #[test]
    fn results_wire_shape() {
        assert_eq!(
            serde_json::to_value(TimerNotificationSyncResult { shown: true }).unwrap(),
            json!({ "shown": true })
        );
        assert_eq!(
            serde_json::to_value(NotificationPermission { granted: true }).unwrap(),
            json!({ "granted": true })
        );
    }
}
