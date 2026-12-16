//! Guided Pomodoro: atomic idempotent start, one focus block per account,
//! linked-timer sync (REST, Wear OS, delete, sync push), expiration at the
//! exact due time and the break cycle.

mod common;

use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use common::TestApp;
use serde_json::{Value, json};
use uuid::Uuid;

fn ts(v: &Value) -> DateTime<Utc> {
    v.as_str()
        .unwrap_or_else(|| panic!("not a timestamp: {v}"))
        .parse()
        .unwrap()
}

fn start_body(block: &str, focus: i64) -> Value {
    json!({
        "block_id": block,
        "focus_seconds": focus,
        "short_seconds": 300,
        "long_seconds": 1200,
        "entry": { "description": "Escribir capítulo" }
    })
}

/// A focus block whose entry started `ago` in the past (already due when
/// `ago > focus`).
fn backdated(block: &str, focus: i64, ago: Duration) -> (Value, DateTime<Utc>) {
    let started = Utc::now() - ago;
    let body = json!({
        "block_id": block,
        "focus_seconds": focus,
        "short_seconds": 300,
        "long_seconds": 1200,
        "entry": { "description": "Bloque", "started_at": started }
    });
    (body, started)
}

async fn session(t: &TestApp, tok: &str) -> Value {
    let (s, body) = t.get("/api/v1/pomodoro", tok).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    body["session"].clone()
}

async fn entries(t: &TestApp, tok: &str) -> Vec<Value> {
    let (_, list) = t.get("/api/v1/entries", tok).await;
    list.as_array().unwrap().clone()
}

#[tokio::test]
async fn start_is_atomic_idempotent_and_one_per_account() {
    let t = TestApp::new().await;
    let sess = t.register("pomo@example.com", "UTC").await;
    let tok = sess.access.as_str();
    assert_eq!(session(&t, tok).await, Value::Null);

    let before = Utc::now();
    let (s, first) = t
        .post("/api/v1/pomodoro/start", tok, start_body("block-a", 1500))
        .await;
    assert_eq!(s, StatusCode::CREATED, "{first}");
    let sid = first["session"]["id"].as_str().unwrap().to_string();
    let eid = first["started"]["id"].as_str().unwrap().to_string();
    assert_eq!(first["session"]["phase"], "focus");
    assert_eq!(first["session"]["cycle_index"], 1);
    assert_eq!(first["session"]["cycles_per_long_break"], 4);
    assert_eq!(first["session"]["entry_id"], eid.as_str());
    assert_eq!(first["session"]["paused"], false);
    assert_eq!(first["session"]["remaining_seconds"], 1500);
    assert!(first["session"].get("user_id").is_none());
    assert_eq!(first["started"]["state"], "running");
    assert_eq!(first["started"]["description"], "Escribir capítulo");
    assert_eq!(first["stopped"], json!([]));
    let due = ts(&first["session"]["due_at"]);
    let start = ts(&first["started"]["start_time"]);
    assert_eq!(due, start + Duration::seconds(1500));
    assert!(start >= before - Duration::seconds(1));

    // Retry (lost response / offline replay): the original block, no new timer.
    let (s, retry) = t
        .post("/api/v1/pomodoro/start", tok, start_body("block-a", 1500))
        .await;
    assert_eq!(s, StatusCode::CREATED, "{retry}");
    assert_eq!(retry["session"]["id"], sid.as_str());
    assert_eq!(retry["started"]["id"], eid.as_str());
    assert_eq!(retry["stopped"], json!([]));
    let (_, timers) = t.get("/api/v1/timers", tok).await;
    assert_eq!(timers.as_array().unwrap().len(), 1);

    // A different block while one is running: 409 carrying the existing one.
    let (s, clash) = t
        .post("/api/v1/pomodoro/start", tok, start_body("block-b", 1500))
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{clash}");
    assert_eq!(clash["error"]["code"], "conflict");
    assert_eq!(clash["error"]["current"]["block_id"], "block-a");
    assert_eq!(clash["error"]["current"]["entry_id"], eid.as_str());
    let (_, timers) = t.get("/api/v1/timers", tok).await;
    assert_eq!(timers.as_array().unwrap().len(), 1, "nothing was started");

    // Free timers keep working alongside the guided block.
    let (s, _) = t
        .post(
            "/api/v1/timers/start",
            tok,
            json!({"description": "Correo", "exclusive": false}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    assert_eq!(session(&t, tok).await["phase"], "focus");

    // Another account is independent.
    let other = t.register("otra@example.com", "UTC").await;
    let (s, _) = t
        .post(
            "/api/v1/pomodoro/start",
            &other.access,
            start_body("block-a", 60),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
}

#[tokio::test]
async fn top_level_entry_fields_and_validation() {
    let t = TestApp::new().await;
    let sess = t.register("top@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (s, bad) = t
        .post(
            "/api/v1/pomodoro/start",
            tok,
            json!({"block_id": "x", "focus_seconds": 0, "short_seconds": 300, "long_seconds": 900}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{bad}");
    assert_eq!(bad["error"]["field"], "focus_seconds");
    let (s, bad) = t
        .post(
            "/api/v1/pomodoro/start",
            tok,
            json!({"block_id": "no spaces", "focus_seconds": 60, "short_seconds": 300, "long_seconds": 900}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{bad}");
    assert_eq!(bad["error"]["field"], "block_id");
    let (_, timers) = t.get("/api/v1/timers", tok).await;
    assert!(timers.as_array().unwrap().is_empty(), "rolled back");

    let (s, ok) = t
        .post(
            "/api/v1/pomodoro/start",
            tok,
            json!({"focus_seconds": 60, "short_seconds": 300, "long_seconds": 900,
                   "description": "Top level", "exclusive": true}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{ok}");
    assert_eq!(ok["started"]["description"], "Top level");
    assert!(!ok["session"]["block_id"].as_str().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_starts_produce_exactly_one_block() {
    let t = TestApp::new().await;
    let sess = t.register("race@example.com", "UTC").await;
    let tok = sess.access.clone();
    let app = std::sync::Arc::new(t);

    // Eight devices start different blocks at once: one wins, the rest 409.
    let mut handles = Vec::new();
    for i in 0..8 {
        let (app, tok) = (app.clone(), tok.clone());
        handles.push(tokio::spawn(async move {
            app.post(
                "/api/v1/pomodoro/start",
                &tok,
                start_body(&format!("dev-{i}"), 1500),
            )
            .await
            .0
        }));
    }
    let mut statuses = Vec::new();
    for h in handles {
        statuses.push(h.await.unwrap());
    }
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == StatusCode::CREATED)
            .count(),
        1,
        "{statuses:?}"
    );
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == StatusCode::CONFLICT)
            .count(),
        7
    );
    let (_, timers) = app.get("/api/v1/timers", &tok).await;
    assert_eq!(timers.as_array().unwrap().len(), 1);

    // The same block retried concurrently is one block too.
    let current = session(&app, &tok).await;
    let block = current["block_id"].as_str().unwrap().to_string();
    let mut handles = Vec::new();
    for _ in 0..6 {
        let (app, tok, block) = (app.clone(), tok.clone(), block.clone());
        handles.push(tokio::spawn(async move {
            app.post("/api/v1/pomodoro/start", &tok, start_body(&block, 1500))
                .await
        }));
    }
    for h in handles {
        let (s, body) = h.await.unwrap();
        assert_eq!(s, StatusCode::CREATED, "{body}");
        assert_eq!(body["session"]["id"], current["id"]);
    }
    let (_, timers) = app.get("/api/v1/timers", &tok).await;
    assert_eq!(timers.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn pause_resume_and_early_stop_follow_the_linked_timer() {
    let t = TestApp::new().await;
    let sess = t.register("pause@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, first) = t
        .post("/api/v1/pomodoro/start", tok, start_body("p-1", 1500))
        .await;
    let eid = first["started"]["id"].as_str().unwrap().to_string();

    let (s, _) = t
        .post(&format!("/api/v1/timers/{eid}/pause"), tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    let paused = session(&t, tok).await;
    assert_eq!(paused["paused"], true);
    assert_eq!(paused["due_at"], Value::Null);
    let left = paused["remaining_seconds"].as_i64().unwrap();
    assert!((1499..=1500).contains(&left), "{paused}");
    assert!(paused["version"].as_i64() > first["session"]["version"].as_i64());

    let (s, resumed_entry) = t
        .post(&format!("/api/v1/timers/{eid}/resume"), tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    let resumed = session(&t, tok).await;
    assert_eq!(resumed["paused"], false);
    // due = start of the open segment + (focus − time already worked).
    let segs = resumed_entry["segments"].as_array().unwrap();
    assert_eq!(segs.len(), 2);
    let worked = ts(&segs[0]["ended_at"]) - ts(&segs[0]["started_at"]);
    let expected = ts(&segs[1]["started_at"]) + Duration::seconds(1500) - worked;
    // Stored with millisecond precision.
    assert!((ts(&resumed["due_at"]) - expected).num_milliseconds().abs() <= 1);

    // Stopping before the end keeps the real time and counts no cycle.
    let (s, stopped) = t
        .post(&format!("/api/v1/timers/{eid}/stop"), tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(stopped["state"], "completed");
    let after = session(&t, tok).await;
    assert_eq!(after["phase"], "idle");
    assert_eq!(after["cycle_index"], 1);
    assert_eq!(after["remaining_seconds"], 1500);
    assert_eq!(after["due_at"], Value::Null);
    // No break after a cancelled block.
    let (s, err) = t.post("/api/v1/pomodoro/break", tok, json!({})).await;
    assert_eq!(s, StatusCode::CONFLICT, "{err}");
    assert_eq!(err["error"]["code"], "invalid_state");
    // A new block may start right away.
    let (s, _) = t
        .post("/api/v1/pomodoro/start", tok, start_body("p-2", 1500))
        .await;
    assert_eq!(s, StatusCode::CREATED);
}

#[tokio::test]
async fn wear_actions_delete_and_sync_push_follow_the_linked_timer() {
    let t = TestApp::new().await;
    let sess = t.register("wear-pomo@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, first) = t
        .post("/api/v1/pomodoro/start", tok, start_body("w-1", 1500))
        .await;
    let eid = first["started"]["id"].as_str().unwrap().to_string();

    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "pause", "entry_id": eid}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(session(&t, tok).await["paused"], true);
    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "resume", "entry_id": eid}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let running = session(&t, tok).await;
    assert_eq!(running["paused"], false);
    assert!(running["due_at"].is_string());

    // Discard: the block is cancelled, no cycle counted.
    let (s, _) = t
        .call("DELETE", &format!("/api/v1/entries/{eid}"), Some(tok), None)
        .await;
    assert_eq!(s, StatusCode::OK);
    let after = session(&t, tok).await;
    assert_eq!(after["phase"], "idle");
    assert_eq!(after["cycle_index"], 1);
    assert_eq!(after["remaining_seconds"], 1500);

    // A desktop pushes the focus entry stopped after its full block.
    let (_, second) = t
        .post("/api/v1/pomodoro/start", tok, start_body("w-2", 60))
        .await;
    let entry = second["started"].clone();
    let eid = entry["id"].as_str().unwrap();
    let start = ts(&entry["start_time"]);
    let end = start + Duration::seconds(60);
    let now = Utc::now();
    let mut payload = entry.clone();
    payload["state"] = json!("completed");
    payload["segments"] = json!([{ "started_at": start, "ended_at": end }]);
    payload["end_time"] = json!(end);
    let (s, r) = t
        .post(
            "/api/v1/sync/push",
            tok,
            json!({"client_id": "desktop-1", "changes": [{
                "change_id": Uuid::new_v4(), "entity_type": "time_entry", "entity_id": eid,
                "base_revision": entry["revision"], "updated_at": now, "payload": payload
            }]}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert_eq!(r["results"][0]["status"], "applied", "{r}");
    let done = session(&t, tok).await;
    assert_eq!(done["phase"], "idle");
    assert_eq!(done["remaining_seconds"], 0, "break ready");
    assert_eq!(done["cycle_index"], 2);

    // Pomodoro sessions themselves are never accepted through sync.
    let (_, r) = t
        .post(
            "/api/v1/sync/push",
            tok,
            json!({"client_id": "desktop-1", "changes": [{
                "change_id": Uuid::new_v4(), "entity_type": "pomodoro_session",
                "entity_id": Uuid::new_v4(), "updated_at": now, "payload": {}
            }]}),
        )
        .await;
    assert_ne!(r["results"][0]["status"], "applied", "{r}");
}

#[tokio::test]
async fn expiration_stops_the_same_entry_at_due_exactly_once() {
    let t = TestApp::new().await;
    let sess = t.register("due@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let mut events = t.state.store.subscribe();
    let (body, started) = backdated("d-1", 1500, Duration::minutes(26));
    let (s, first) = t.post("/api/v1/pomodoro/start", tok, body).await;
    assert_eq!(s, StatusCode::CREATED, "{first}");
    let eid = first["started"]["id"].as_str().unwrap().to_string();

    // The sweep (startup / every second) closes it at its due time.
    assert_eq!(t.state.store.resolve_due_pomodoros().await.unwrap(), 1);
    assert_eq!(t.state.store.resolve_due_pomodoros().await.unwrap(), 0);
    let s1 = session(&t, tok).await;
    assert_eq!(s1["phase"], "idle");
    assert_eq!(s1["remaining_seconds"], 0);
    assert_eq!(s1["cycle_index"], 2);
    assert_eq!(s1["entry_id"], eid.as_str());
    let list = entries(&t, tok).await;
    assert_eq!(list.len(), 1, "never a second entry");
    assert_eq!(list[0]["id"], eid.as_str());
    assert_eq!(list[0]["state"], "completed");
    let end = ts(&list[0]["end_time"]);
    let expected = started + Duration::seconds(1500);
    assert!(
        (end - expected).num_milliseconds().abs() <= 1,
        "{end} vs {expected}"
    );
    // SSE: the pomodoro transition is published live.
    let mut kinds = Vec::new();
    while let Ok(n) = events.try_recv() {
        kinds.push(serde_json::to_value(n.entity_type).unwrap());
    }
    assert!(kinds.contains(&json!("pomodoro_session")), "{kinds:?}");
    assert!(kinds.contains(&json!("time_entry")));
    // A repeated read never re-resolves.
    assert_eq!(session(&t, tok).await["version"], s1["version"]);

    // Short break (block 1 of 4 done): no time entry is created.
    let (s, brk) = t.post("/api/v1/pomodoro/break", tok, json!({})).await;
    assert_eq!(s, StatusCode::OK, "{brk}");
    assert_eq!(brk["session"]["phase"], "short_break");
    let due = ts(&brk["session"]["due_at"]);
    let left = (due - Utc::now()).num_seconds();
    assert!((298..=300).contains(&left), "{left}");
    assert_eq!(entries(&t, tok).await.len(), 1);
    // Break again is harmless; skip returns to idle, ready for focus.
    let (s, again) = t.post("/api/v1/pomodoro/break", tok, json!({})).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(again["session"]["version"], brk["session"]["version"]);
    let (_, skip) = t.post("/api/v1/pomodoro/skip", tok, json!({})).await;
    assert_eq!(skip["session"]["phase"], "idle");
    assert_eq!(skip["session"]["remaining_seconds"], 1500);
    assert_eq!(skip["session"]["cycle_index"], 2);
}

#[tokio::test]
async fn late_actions_resolve_the_due_block_first() {
    let t = TestApp::new().await;
    let sess = t.register("late@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (body, started) = backdated("l-1", 600, Duration::minutes(11));
    let (_, first) = t.post("/api/v1/pomodoro/start", tok, body).await;
    let eid = first["started"]["id"].as_str().unwrap().to_string();
    // No sweep ran: a late Stop still closes the block at its due time.
    let (s, stopped) = t
        .post(&format!("/api/v1/timers/{eid}/stop"), tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK, "{stopped}");
    assert_eq!(stopped["state"], "completed");
    let end = ts(&stopped["end_time"]);
    assert!(
        (end - (started + Duration::seconds(600)))
            .num_milliseconds()
            .abs()
            <= 1
    );
    let after = session(&t, tok).await;
    assert_eq!(after["cycle_index"], 2, "counted once");
    assert_eq!(after["remaining_seconds"], 0);

    // A GET alone also resolves due work (server restarted, no sweep yet).
    let (body, _) = backdated("l-2", 60, Duration::minutes(2));
    let (s, _) = t.post("/api/v1/pomodoro/start", tok, body).await;
    assert_eq!(s, StatusCode::CREATED);
    let resolved = session(&t, tok).await;
    assert_eq!(resolved["block_id"], "l-2");
    assert_eq!(resolved["cycle_index"], 3);
    let (_, timers) = t.get("/api/v1/timers", tok).await;
    assert!(timers.as_array().unwrap().is_empty());
}

#[tokio::test]
async fn fourth_block_offers_a_long_break_and_reset_keeps_entries() {
    let t = TestApp::new().await;
    let sess = t.register("cycle@example.com", "UTC").await;
    let tok = sess.access.as_str();
    for i in 1..=4 {
        let (body, _) = backdated(&format!("c-{i}"), 60, Duration::minutes(2));
        let (s, r) = t.post("/api/v1/pomodoro/start", tok, body).await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        assert_eq!(r["session"]["cycle_index"], i);
        t.state.store.resolve_due_pomodoros().await.unwrap();
        if i < 4 {
            // Starting the next focus during a break ends the break.
            let (_, brk) = t.post("/api/v1/pomodoro/break", tok, json!({})).await;
            assert_eq!(brk["session"]["phase"], "short_break");
        }
    }
    let done = session(&t, tok).await;
    assert_eq!(done["cycle_index"], 1, "wrapped after the 4th block");
    let (_, brk) = t.post("/api/v1/pomodoro/break", tok, json!({})).await;
    assert_eq!(brk["session"]["phase"], "long_break");
    let left = (ts(&brk["session"]["due_at"]) - Utc::now()).num_seconds();
    assert!((1198..=1200).contains(&left), "{left}");
    let list = entries(&t, tok).await;
    assert_eq!(list.len(), 4, "breaks are never logged");
    assert!(list.iter().all(|e| e["state"] == "completed"));

    // Reset during a running focus: the entry keeps its real time.
    let (_, run) = t
        .post("/api/v1/pomodoro/start", tok, start_body("c-5", 1500))
        .await;
    assert_eq!(run["session"]["cycle_index"], 1);
    let (s, reset) = t.post("/api/v1/pomodoro/reset", tok, json!({})).await;
    assert_eq!(s, StatusCode::OK, "{reset}");
    assert_eq!(reset["session"]["phase"], "idle");
    assert_eq!(reset["session"]["cycle_index"], 1);
    assert_eq!(reset["session"]["remaining_seconds"], 1500);
    let list = entries(&t, tok).await;
    assert_eq!(list.len(), 5);
    assert!(list.iter().all(|e| e["state"] == "completed"));
}

#[tokio::test]
async fn background_sweeper_closes_focus_and_breaks() {
    let t = TestApp::new().await;
    let sess = t.register("sweep@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let sweeper = t
        .state
        .store
        .spawn_pomodoro_sweeper(std::time::Duration::from_millis(100));
    let (_, first) = t
        .post(
            "/api/v1/pomodoro/start",
            tok,
            json!({"block_id": "s-1", "focus_seconds": 1, "short_seconds": 1, "long_seconds": 2}),
        )
        .await;
    let eid = first["started"]["id"].as_str().unwrap().to_string();
    tokio::time::sleep(std::time::Duration::from_millis(1_400)).await;
    let (_, entry) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(entry["state"], "completed");
    let worked = ts(&entry["end_time"]) - ts(&entry["start_time"]);
    assert_eq!(worked.num_milliseconds(), 1_000);
    let (_, brk) = t.post("/api/v1/pomodoro/break", tok, json!({})).await;
    assert_eq!(brk["session"]["phase"], "short_break");
    tokio::time::sleep(std::time::Duration::from_millis(1_400)).await;
    let after = session(&t, tok).await;
    assert_eq!(after["phase"], "idle");
    assert_eq!(after["remaining_seconds"], 1);
    sweeper.abort();
}

#[tokio::test]
async fn stop_with_an_explicit_time() {
    let t = TestApp::new().await;
    let sess = t.register("stopat@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let start = Utc::now() - Duration::minutes(40);
    let (_, r) = t
        .post(
            "/api/v1/timers/start",
            tok,
            json!({"description": "Redondear", "started_at": start}),
        )
        .await;
    let eid = r["started"]["id"].as_str().unwrap();
    let at = start + Duration::minutes(30);
    let (s, stopped) = t
        .post(
            &format!("/api/v1/timers/{eid}/stop"),
            tok,
            json!({ "at": at }),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{stopped}");
    assert_eq!(ts(&stopped["end_time"]), at);
}

/// H6: a 25-minute block stopped offline at minute 10 and synced at minute 40,
/// after the 1 s sweeper already closed it at minute 25: the real stop wins
/// (10 minutes saved) and the cycle is not counted.
#[tokio::test]
async fn offline_early_stop_synced_after_the_sweep_is_honoured() {
    let t = TestApp::new().await;
    let sess = t.register("h6@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (body, started) = backdated("h6-1", 1500, Duration::minutes(40));
    let (s, first) = t.post("/api/v1/pomodoro/start", tok, body).await;
    assert_eq!(s, StatusCode::CREATED, "{first}");
    let eid = first["started"]["id"].as_str().unwrap().to_string();

    // The sweeper ran first: closed at due (minute 25), cycle advanced.
    assert_eq!(t.state.store.resolve_due_pomodoros().await.unwrap(), 1);
    let swept = session(&t, tok).await;
    assert_eq!(swept["cycle_index"], 2);
    assert_eq!(swept["remaining_seconds"], 0, "break offered");

    // The offline stop (minute 10) arrives late.
    let at = started + Duration::minutes(10);
    let (s, stopped) = t
        .post(
            &format!("/api/v1/timers/{eid}/stop"),
            tok,
            json!({ "at": at }),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{stopped}");
    assert_eq!(stopped["state"], "completed");
    assert_eq!(ts(&stopped["end_time"]), at);
    let list = entries(&t, tok).await;
    assert_eq!(list.len(), 1, "never a second entry");
    let worked = ts(&list[0]["end_time"]) - ts(&list[0]["start_time"]);
    assert_eq!(worked, Duration::minutes(10), "saved as 10 minutes");

    let after = session(&t, tok).await;
    assert_eq!(after["phase"], "idle");
    assert_eq!(after["cycle_index"], 1, "cycle NOT incremented");
    assert_eq!(after["remaining_seconds"], 1500, "no break offered");
    let (s, brk) = t.post("/api/v1/pomodoro/break", tok, json!({})).await;
    assert_ne!(s, StatusCode::OK, "no break after an early stop: {brk}");

    // Replaying the same stop changes nothing (the entry is already stopped).
    let (s, again) = t
        .post(
            &format!("/api/v1/timers/{eid}/stop"),
            tok,
            json!({ "at": at }),
        )
        .await;
    assert_ne!(s, StatusCode::OK, "{again}");
    assert_eq!(session(&t, tok).await["cycle_index"], 1);
    let list = entries(&t, tok).await;
    assert_eq!(ts(&list[0]["end_time"]), at);
}

/// Same offline stop, but it arrives before any sweep ran (block already
/// past due): the block is cancelled at the real stop, never closed at due.
#[tokio::test]
async fn offline_early_stop_before_the_sweep_is_honoured() {
    let t = TestApp::new().await;
    let sess = t.register("h6b@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (body, started) = backdated("h6-2", 1500, Duration::minutes(40));
    let (_, first) = t.post("/api/v1/pomodoro/start", tok, body).await;
    let eid = first["started"]["id"].as_str().unwrap().to_string();
    let at = started + Duration::minutes(10);
    let (s, stopped) = t
        .post(
            &format!("/api/v1/timers/{eid}/stop"),
            tok,
            json!({ "at": at }),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{stopped}");
    assert_eq!(ts(&stopped["end_time"]), at);
    assert_eq!(t.state.store.resolve_due_pomodoros().await.unwrap(), 0);
    let after = session(&t, tok).await;
    assert_eq!(after["phase"], "idle");
    assert_eq!(after["cycle_index"], 1);
    assert_eq!(after["remaining_seconds"], 1500);

    // A stop at or after due still closes the block at due and counts it.
    let (body, started) = backdated("h6-3", 600, Duration::minutes(15));
    let (_, second) = t.post("/api/v1/pomodoro/start", tok, body).await;
    let eid = second["started"]["id"].as_str().unwrap().to_string();
    let (_, stopped) = t
        .post(
            &format!("/api/v1/timers/{eid}/stop"),
            tok,
            json!({ "at": started + Duration::minutes(12) }),
        )
        .await;
    assert_eq!(ts(&stopped["end_time"]), started + Duration::minutes(10));
    let done = session(&t, tok).await;
    assert_eq!(done["cycle_index"], 2);
    assert_eq!(done["remaining_seconds"], 0);
}

/// The watch variant: a queued Wear `stop` carrying `client_ts_ms` earlier
/// than `due_at` reopens the swept block's end and rolls the cycle back.
#[tokio::test]
async fn wear_offline_stop_after_the_sweep_is_honoured() {
    let t = TestApp::new().await;
    let sess = t.register("h6w@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (body, started) = backdated("h6-w", 600, Duration::minutes(14));
    let (_, first) = t.post("/api/v1/pomodoro/start", tok, body).await;
    let eid = first["started"]["id"].as_str().unwrap().to_string();
    assert_eq!(t.state.store.resolve_due_pomodoros().await.unwrap(), 1);
    assert_eq!(session(&t, tok).await["cycle_index"], 2);

    let at = DateTime::from_timestamp_millis((started + Duration::minutes(6)).timestamp_millis())
        .unwrap();
    let (s, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "stop", "entry_id": eid, "client_ts_ms": at.timestamp_millis()}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let (_, entry) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(ts(&entry["end_time"]), at);
    let after = session(&t, tok).await;
    assert_eq!(after["cycle_index"], 1);
    assert_eq!(after["remaining_seconds"], 600);
}
