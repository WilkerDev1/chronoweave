//! End-to-end: two offline-first devices syncing through a real
//! `tracker-server` over HTTP (login, push/pull, SSE push, token refresh,
//! wear pairing code, logout).

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chronoweave_desktop_lib::local_engine::LocalEngine;
use chronoweave_desktop_lib::sync_worker::{
    Credentials, DataChanged, SyncConfig, SyncHandle, SyncObserver, SyncState, SyncStatus,
};
use tracker_core::api::{ProjectInput, StartTimerRequest};
use tracker_core::models::TimerState;
use tracker_core::sync::SyncConflict;

#[derive(Default)]
struct Recorder {
    statuses: Mutex<Vec<SyncStatus>>,
    data: Mutex<Vec<DataChanged>>,
    creds: Mutex<Vec<Option<String>>>,
    conflicts: Mutex<usize>,
}

impl SyncObserver for Recorder {
    fn status_changed(&self, status: &SyncStatus) {
        self.statuses.lock().unwrap().push(status.clone());
    }
    fn conflicts(&self, c: &[SyncConflict]) {
        *self.conflicts.lock().unwrap() += c.len();
    }
    fn data_changed(&self, change: &DataChanged) {
        self.data.lock().unwrap().push(change.clone());
    }
    fn credentials_changed(&self, creds: Option<&Credentials>) {
        self.creds
            .lock()
            .unwrap()
            .push(creds.map(|c| c.access_token.clone()));
    }
}

struct Device {
    _dir: tempfile::TempDir,
    engine: Arc<LocalEngine>,
    sync: SyncHandle,
    rec: Arc<Recorder>,
}

async fn device() -> Device {
    let dir = tempfile::tempdir().unwrap();
    let engine = Arc::new(LocalEngine::open(dir.path()).await.unwrap());
    let rec = Arc::new(Recorder::default());
    let sync = SyncHandle::spawn(engine.clone(), rec.clone()).unwrap();
    Device {
        _dir: dir,
        engine,
        sync,
        rec,
    }
}

async fn start_server() -> (String, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let mut config = tracker_server::Config::new(
        dir.path().join("server.db"),
        b"e2e-secret-e2e-secret-e2e-secret-e2e!".to_vec(),
    );
    // tracker-server accepts 30 s of clock leeway after `exp`; issuing tokens
    // that "expired" 27 s ago leaves a ~3 s window, so the test exercises the
    // transparent refresh path (including concurrent SSE + round refreshes).
    config.access_ttl = chrono::Duration::seconds(-27);
    let store = tracker_storage::Store::open(&config.db_path).await.unwrap();
    let app =
        tracker_server::build_app(tracker_server::AppState::new(store, config).expect("app state"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    (format!("http://{addr}"), dir)
}

async fn wait_for<F, Fut>(what: &str, mut f: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_devices_sync_over_http_with_sse_and_refresh() {
    let (url, _server_dir) = start_server().await;
    let (email, password) = ("e2e@example.com", "correct-horse-battery-staple-42");
    let resp = reqwest::Client::new()
        .post(format!("{url}/api/v1/auth/register"))
        .json(&serde_json::json!({ "email": email, "password": password }))
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success(), "register: {}", resp.status());

    let a = device().await;
    let b = device().await;
    assert!(!a.sync.status().configured);

    // Wrong password is reported, nothing is linked.
    let bad = a.sync.login(&url, email, "wrong-password-123456").await;
    assert_eq!(bad.unwrap_err().code, "unauthorized");

    let sa = a
        .sync
        .login(&format!("{url}/"), email, password)
        .await
        .unwrap();
    assert!(sa.configured);
    assert_eq!(sa.state, SyncState::Synced, "{sa:?}");
    assert_eq!(sa.account_email.as_deref(), Some(email));
    let sb = b.sync.login(&url, email, password).await.unwrap();
    assert_eq!(sb.state, SyncState::Synced, "{sb:?}");
    // B only syncs when told to (SSE or kick), never by the timer, in this test.
    b.sync.set_interval(3600).await.unwrap();

    // sync.json is private and holds the session.
    let cfg = SyncConfig::load_or_create(a.engine.data_dir()).unwrap();
    assert!(cfg.is_configured());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(SyncConfig::path(a.engine.data_dir()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // A works locally; the change reaches B through push + SSE + pull.
    let project = a
        .engine
        .store()
        .create_project(
            a.engine.user_id(),
            ProjectInput {
                name: "Sincronizado por HTTP".into(),
                ..ProjectInput::default()
            },
        )
        .await
        .unwrap();
    let timer = a
        .engine
        .store()
        .start_timer(
            a.engine.user_id(),
            StartTimerRequest {
                description: Some("En vivo".into()),
                project_id: Some(project.id),
                ..StartTimerRequest::default()
            },
        )
        .await
        .unwrap()
        .started;
    {
        let b_engine = b.engine.clone();
        wait_for("B to receive A's running timer", || {
            let e = b_engine.clone();
            async move {
                e.store()
                    .list_active_timers(e.user_id())
                    .await
                    .map(|t| {
                        t.iter()
                            .any(|t| t.id == timer.id && t.state == TimerState::Running)
                    })
                    .unwrap_or(false)
            }
        })
        .await;
    }
    assert!(
        b.rec
            .data
            .lock()
            .unwrap()
            .iter()
            .any(|d| d.source == "sync"),
        "B's UI was told about remote data"
    );
    assert!(
        a.rec
            .data
            .lock()
            .unwrap()
            .iter()
            .any(|d| d.source == "local")
    );

    // B pauses everything; A gets it after a manual sync.
    b.engine.pause_all().await.unwrap();
    {
        let a_engine = a.engine.clone();
        let a_sync = a.sync.clone();
        wait_for("A to see the pause", || {
            let (e, s) = (a_engine.clone(), a_sync.clone());
            async move {
                let _ = s.sync_now().await;
                e.store()
                    .list_active_timers(e.user_id())
                    .await
                    .map(|t| {
                        t.iter()
                            .any(|t| t.id == timer.id && t.state == TimerState::Paused)
                    })
                    .unwrap_or(false)
            }
        })
        .await;
    }

    // Access tokens expire after ~3 s: the next round refreshes transparently.
    let before = a.sync.credentials().unwrap().access_token;
    tokio::time::sleep(Duration::from_secs(5)).await;
    let st = a.sync.sync_now().await.unwrap();
    assert_eq!(st.state, SyncState::Synced, "{st:?}");
    let after = a.sync.credentials().unwrap().access_token;
    assert_ne!(before, after, "access token was refreshed");
    assert!(
        a.rec
            .creds
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.as_deref() == Some(after.as_str()))
    );
    let persisted = SyncConfig::load_or_create(a.engine.data_dir()).unwrap();
    assert_eq!(persisted.access_token.as_deref(), Some(after.as_str()));

    // Wear pairing code for the signed-in account.
    let code = a.sync.transport().create_wear_pair_code().await.unwrap();
    assert_eq!(code.code.len(), 6);

    // Nothing pending, no conflicts, states were reported.
    assert_eq!(a.sync.status().pending_changes, 0);
    assert_eq!(*a.rec.conflicts.lock().unwrap(), 0);
    assert!(
        a.rec
            .statuses
            .lock()
            .unwrap()
            .iter()
            .any(|s| s.state == SyncState::Syncing)
    );

    // Logout: stops syncing, keeps local data.
    let out = a.sync.logout().await.unwrap();
    assert!(!out.configured);
    assert_eq!(out.state, SyncState::Offline);
    assert!(a.sync.credentials().is_none());
    assert!(
        a.engine
            .store()
            .get_project(a.engine.user_id(), project.id)
            .await
            .is_ok()
    );
    let st = a.sync.sync_now().await.unwrap();
    assert_eq!(st.error_code.as_deref(), Some("sync_not_configured"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unreachable_server_reports_offline_and_keeps_working_locally() {
    let a = device().await;
    // Nothing listens on this port.
    let err = a
        .sync
        .login("http://127.0.0.1:9", "x@example.com", "whatever-123456")
        .await
        .unwrap_err();
    assert_eq!(err.code, "offline");
    assert!(!a.sync.status().configured);
    // Local engine is fully usable offline.
    a.engine
        .store()
        .start_timer(a.engine.user_id(), StartTimerRequest::default())
        .await
        .unwrap();
    assert_eq!(a.engine.timer_counts().await.unwrap().running, 1);
}
