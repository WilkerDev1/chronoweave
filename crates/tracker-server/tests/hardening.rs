//! Milestone 1 hardening: canonical Wear OS contract, idempotency, pairing,
//! resume/undo, trash semantics, backup parity, settings sync, limits.

mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use chrono::{Duration, Utc};
use common::TestApp;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use uuid::Uuid;

async fn wear(t: &TestApp, tok: &str, key: Option<&str>, body: Value) -> (StatusCode, Value) {
    let mut b = Request::builder()
        .method("POST")
        .uri("/api/v1/wear/action")
        .header(header::AUTHORIZATION, format!("Bearer {tok}"))
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(k) = key {
        b = b.header("Idempotency-Key", k);
    }
    let res = t.raw(b.body(Body::from(body.to_string())).unwrap()).await;
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn wear_contract_idempotency_refs_adjust_and_goals() {
    let t = TestApp::new().await;
    let sess = t.register("watch@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (s, _) = t
        .post(
            "/api/v1/goals",
            tok,
            json!({"name": "Daily focus", "target_seconds": 3600, "period": "daily"}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);

    let (_, snap) = t.get("/api/v1/wear/snapshot", tok).await;
    assert_eq!(snap["v"], 1);
    assert!(snap["server_time_ms"].as_i64().unwrap() > 0);
    assert_eq!(snap["today_total_ms"], 0);
    assert_eq!(snap["daily_goal_target_ms"], 3_600_000);
    assert_eq!(snap["goals_summary"][0]["target_ms"], 3_600_000);
    assert_eq!(snap["goals_summary"][0]["actual_ms"], 0);
    assert!(snap["goals_summary"][0]["pacing"].is_string());
    assert_eq!(snap["goals_summary"][0]["period"], "day");
    assert_eq!(snap["acked_action_ids"], json!([]));
    let qa = snap["quick_activities"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // Start with the header key; the timer carries every canonical field.
    let (s, snap) = wear(
        &t,
        tok,
        Some("act-1"),
        json!({"action": "start", "quick_activity_id": qa}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let timer = &snap["active_timers"][0];
    assert_eq!(timer["entry_id"], timer["id"]);
    assert_eq!(timer["name"], timer["title"]);
    assert_eq!(timer["state"], "running");
    assert_eq!(timer["quick_activity_id"], qa.as_str());
    assert_eq!(timer["client_ref"], "act-1");
    assert!(timer["elapsed_ms"].as_i64().unwrap() >= 0);
    assert!(timer["running_since_ms"].is_i64());
    assert_eq!(snap["acked_action_ids"], json!(["act-1"]));
    let eid = timer["entry_id"].as_str().unwrap().to_string();

    // Replays (header or body key) do not create duplicates and return 200.
    for (key, body) in [
        (
            Some("act-1"),
            json!({"action": "start", "quick_activity_id": qa}),
        ),
        (
            None,
            json!({"action": "start", "quick_activity_id": qa, "client_action_id": "act-1"}),
        ),
    ] {
        let (s, snap) = wear(&t, tok, key, body).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(snap["active_timers"].as_array().unwrap().len(), 1);
    }
    // Header and body keys must agree.
    let (s, _) = wear(
        &t,
        tok,
        Some("x"),
        json!({"action": "pause", "entry_id": eid, "client_action_id": "y"}),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    // Offline watch: refers to the timer by the start action's key.
    let (s, snap) = wear(
        &t,
        tok,
        None,
        json!({"action": "pause", "entry_client_ref": "act-1", "client_action_id": "act-2"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    assert_eq!(snap["active_timers"][0]["state"], "paused");
    // Pausing again is a harmless no-op (queued duplicate taps).
    let (s, snap) = wear(
        &t,
        tok,
        None,
        json!({"action": "pause", "entry_id": eid, "client_action_id": "act-3"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(snap["active_timers"][0]["state"], "paused");
    let base = snap["active_timers"][0]["accumulated_ms"].as_i64().unwrap();

    // Bezel scrubbing.
    let (s, snap) = wear(
        &t,
        tok,
        None,
        json!({"action": "adjust", "entry_client_ref": "act-1", "adjust_delta_secs": 600, "client_action_id": "act-4"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    assert_eq!(
        snap["active_timers"][0]["accumulated_ms"].as_i64().unwrap(),
        base + 600_000
    );
    let (_, snap) = wear(
        &t,
        tok,
        None,
        json!({"action": "adjust", "entry_id": eid, "adjust_delta_secs": -86_400}),
    )
    .await;
    assert_eq!(
        snap["active_timers"][0]["accumulated_ms"], 0,
        "clamped at 0"
    );
    for bad in [0, 86_401, -86_401] {
        let (s, _) = wear(
            &t,
            tok,
            None,
            json!({"action": "adjust", "entry_id": eid, "adjust_delta_secs": bad}),
        )
        .await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{bad}");
    }
    let (s, _) = wear(
        &t,
        tok,
        None,
        json!({"action": "adjust", "entry_id": eid, "adjust_delta_secs": 60, "focus_target_secs": 0}),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (s, _) = wear(
        &t,
        tok,
        None,
        json!({"action": "pause", "entry_client_ref": "never-sent"}),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Stop, then resume reopens the entry; stop again is a no-op.
    let (_, snap) = wear(&t, tok, None, json!({"action": "stop", "entry_id": eid})).await;
    assert!(snap["active_timers"].as_array().unwrap().is_empty());
    let (s, snap) = wear(&t, tok, None, json!({"action": "stop", "entry_id": eid})).await;
    assert_eq!(s, StatusCode::OK);
    assert!(snap["active_timers"].as_array().unwrap().is_empty());
    let (_, snap) = wear(&t, tok, None, json!({"action": "resume", "entry_id": eid})).await;
    assert_eq!(snap["active_timers"][0]["entry_id"], eid.as_str());
    assert_eq!(snap["active_timers"][0]["state"], "running");
    let (_, snap) = wear(&t, tok, None, json!({"action": "stop", "entry_id": eid})).await;
    assert!(snap["active_timers"].as_array().unwrap().is_empty());

    // Start by entry id: a completed entry starts again as a new timer.
    let (s, snap) = wear(
        &t,
        tok,
        Some("act-9"),
        json!({"action": "start", "entry_id": eid, "focus_target_secs": 1500}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let again = &snap["active_timers"][0];
    assert_ne!(again["entry_id"], eid.as_str());
    assert_eq!(again["client_ref"], "act-9");
    assert_eq!(snap["acked_action_ids"][0], "act-9", "newest first");
    // A bare start is a free Quick Start (no project, no tags).
    let (s, snap) = wear(&t, tok, None, json!({"action": "start"})).await;
    assert_eq!(s, StatusCode::OK, "{snap}");
}

#[tokio::test]
async fn wear_pair_alias_single_active_code_and_long_refresh() {
    let t = TestApp::new().await;
    let sess = t.register("pair@example.com", "UTC").await;
    let (_, first) = t
        .post("/api/v1/auth/wear-pair/create", &sess.access, json!({}))
        .await;
    let (_, second) = t
        .post("/api/v1/auth/wear-pair/create", &sess.access, json!({}))
        .await;
    // Only the newest code is active.
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/wear/pair",
            None,
            Some(json!({"pairing_code": first["code"]})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, tokens) = t
        .call(
            "POST",
            "/api/v1/wear/pair",
            None,
            Some(json!({"pairing_code": second["code"], "device_name": "Galaxy Watch"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{tokens}");
    let (s, refreshed) = t
        .call(
            "POST",
            "/api/v1/auth/refresh",
            None,
            Some(json!({"refresh_token": tokens["refresh_token"]})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{refreshed}");
}

#[tokio::test]
async fn undo_after_stop_trash_stops_timers_and_attachment_listing() {
    let t = TestApp::new().await;
    let sess = t.register("undo@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, started) = t
        .post("/api/v1/timers/start", tok, json!({"description": "Draft"}))
        .await;
    let id = started["started"]["id"].as_str().unwrap().to_string();
    let (s, stopped) = t
        .post(&format!("/api/v1/timers/{id}/stop"), tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(stopped["state"], "completed");
    let (s, reopened) = t
        .post(&format!("/api/v1/timers/{id}/resume"), tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK, "{reopened}");
    assert_eq!(reopened["state"], "running");
    assert_eq!(reopened["segments"].as_array().unwrap().len(), 2);
    assert!(reopened["end_time"].is_null());

    // A running timer cannot be moved into the future.
    let future = (Utc::now() + Duration::hours(2)).to_rfc3339();
    let (s, _) = t
        .call(
            "PATCH",
            &format!("/api/v1/entries/{id}"),
            Some(tok),
            Some(json!({"start_time": future})),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    // Attachment listing.
    let (s, list) = t
        .get(&format!("/api/v1/entries/{id}/attachments"), tok)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(list, json!([]));
    let (s, _) = t.upload(&id, tok, "notes.txt", b"hola").await;
    assert_eq!(s, StatusCode::CREATED);
    let (_, list) = t
        .get(&format!("/api/v1/entries/{id}/attachments"), tok)
        .await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["name"], "notes.txt");

    // Deleting a running timer stops it: time in the trash never counts.
    let (s, deleted) = t
        .call("DELETE", &format!("/api/v1/entries/{id}"), Some(tok), None)
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(deleted["state"], "completed");
    assert!(deleted["deleted_at"].is_string());
    let (_, timers) = t.get("/api/v1/timers", tok).await;
    assert!(timers.as_array().unwrap().is_empty(), "{timers}");
    let (_, restored) = t
        .post(&format!("/api/v1/entries/{id}/restore"), tok, json!({}))
        .await;
    assert_eq!(restored["state"], "completed");
    let (s, _) = t
        .get(
            &format!("/api/v1/entries/{}/attachments", Uuid::new_v4()),
            tok,
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn restore_accepts_importer_backups_and_enforces_limit() {
    let t = TestApp::new().await;
    let sess = t.register("import@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let client = Uuid::new_v4();
    let project = Uuid::new_v4();
    let entry = Uuid::new_v4();
    let att = Uuid::new_v4();
    // Shape written by tools/importers/chronoweave_import.py.
    let bundle = json!({
        "format": "chronoweave-backup-v1",
        "exported_at": "2026-03-01T10:00:00Z",
        "source": {"importer": "test", "tool": "chronoweave_import/1.0.0", "files": []},
        "settings": {"workspace_name": "Casa", "time_format": "12h"},
        "clients": [{"id": client, "name": "ACME", "archived": false, "revision": 1,
                     "updated_at": "2026-03-01T10:00:00Z", "deleted_at": null}],
        "projects": [{"id": project, "client_id": client, "name": "Web", "color": "#165879",
                      "icon": null, "pinned": false, "archived": false, "revision": 1,
                      "updated_at": "2026-03-01T10:00:00Z", "deleted_at": null}],
        "tasks": [], "tags": [], "quick_activities": [],
        "time_entries": [{
            "id": entry, "description": "Imported", "notes": "", "project_id": project,
            "task_id": null, "tag_ids": [], "quick_activity_id": null, "kind": "logged",
            "state": "completed",
            "segments": [{"started_at": "2026-03-01T09:00:00Z", "ended_at": "2026-03-01T10:00:00Z"}],
            "start_time": "2026-03-01T09:00:00Z", "end_time": "2026-03-01T10:00:00Z",
            "revision": 1, "deleted_at": null, "created_at": "2026-03-01T10:00:00Z",
            "updated_at": "2026-03-01T10:00:00Z", "attachments": []
        }],
        "attachments": [{"id": att, "entry_id": entry, "name": "a.txt", "mime_type": "text/plain",
                         "size": 4, "sha256": "b221d9dbb083a7f33428d7c2a3c3198ae925614d70210e28716ccaa7cd4ddb79",
                         "created_at": "2026-03-01T10:00:00Z", "deleted_at": null,
                         "data_base64": "aG9sYQ=="}]
    });
    let (s, summary) = t.post("/api/v1/backup/restore", tok, bundle.clone()).await;
    assert_eq!(s, StatusCode::OK, "{summary}");
    assert_eq!(summary["time_entries"], 1);
    assert_eq!(summary["attachments"], 1);
    assert_eq!(summary["settings"], true);
    let (_, settings) = t.get("/api/v1/settings", tok).await;
    assert_eq!(settings["workspace_name"], "Casa");
    assert_eq!(settings["time_format"], "12h");
    let (_, e) = t.get(&format!("/api/v1/entries/{entry}"), tok).await;
    assert_eq!(e["user_id"], sess.user_id.as_str());
    assert_eq!(e["attachments"].as_array().unwrap().len(), 1);
    // Idempotent.
    let (s, _) = t.post("/api/v1/backup/restore", tok, bundle).await;
    assert_eq!(s, StatusCode::OK);
    // Legacy format name still restores; unknown ones do not.
    let (s, _) = t
        .post(
            "/api/v1/backup/restore",
            tok,
            json!({"format": "tracker-backup", "version": 1, "exported_at": "2026-03-01T10:00:00Z"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = t
        .post("/api/v1/backup/restore", tok, json!({"format": "other"}))
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    // Configurable restore body limit.
    let small = TestApp::with_config(|c| c.max_restore_bytes = 2048).await;
    let sess = small.register("small@example.com", "UTC").await;
    let big = json!({"format": "chronoweave-backup-v1", "pad": "x".repeat(4096)});
    let (s, _) = small
        .post("/api/v1/backup/restore", &sess.access, big)
        .await;
    assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn settings_sync_is_canonical_and_partial_pushes_never_reset() {
    let t = TestApp::new().await;
    let sess = t
        .register("prefs@example.com", "America/Santo_Domingo")
        .await;
    let tok = sess.access.as_str();
    let (s, _) = t
        .call(
            "PUT",
            "/api/v1/settings",
            Some(tok),
            Some(json!({"workspace_name": "Taller", "timezone": "America/Santo_Domingo"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (_, pull) = t
        .post("/api/v1/sync/pull", tok, json!({"since_seq": 0}))
        .await;
    let rec = pull["changes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["entity_type"] == "settings")
        .unwrap()
        .clone();
    assert_eq!(rec["payload"]["workspace_name"], "Taller");
    assert!(rec["payload"].get("user_id").is_none(), "bare UserSettings");
    // Partial and enveloped payloads only change what they carry.
    for (i, payload) in [
        json!({"theme_mode": "dark"}),
        json!({"settings": {"time_format": "12h"}, "revision": 99}),
    ]
    .into_iter()
    .enumerate()
    {
        let (s, resp) = t
            .post(
                "/api/v1/sync/push",
                tok,
                json!({"client_id": "dev-1", "changes": [{
                    "change_id": Uuid::new_v4(), "entity_type": "settings",
                    "entity_id": sess.user_id, "base_revision": null, "deleted": false,
                    "payload": payload, "updated_at": Utc::now()
                }]}),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{resp}");
        assert_eq!(resp["results"][0]["status"], "applied", "{i}: {resp}");
    }
    let (_, settings) = t.get("/api/v1/settings", tok).await;
    assert_eq!(settings["workspace_name"], "Taller");
    assert_eq!(settings["timezone"], "America/Santo_Domingo");
    assert_eq!(settings["theme_mode"], "dark");
    assert_eq!(settings["time_format"], "12h");
}

#[tokio::test]
async fn single_timer_mode_holds_for_sync_pushes() {
    let t = TestApp::new().await;
    let sess = t.register("single@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, settings) = t.get("/api/v1/settings", tok).await;
    let mut s = settings.clone();
    s["allow_multiple_timers"] = json!(false);
    let (code, _) = t.call("PUT", "/api/v1/settings", Some(tok), Some(s)).await;
    assert_eq!(code, StatusCode::OK);
    let (_, a) = t
        .post("/api/v1/timers/start", tok, json!({"description": "A"}))
        .await;
    let a_id = a["started"]["id"].as_str().unwrap().to_string();
    let b_id = Uuid::new_v4();
    let start = Utc::now() - Duration::seconds(5);
    let (code, resp) = t
        .post(
            "/api/v1/sync/push",
            tok,
            json!({"client_id": "phone", "changes": [{
                "change_id": Uuid::new_v4(), "entity_type": "time_entry", "entity_id": b_id,
                "base_revision": null, "deleted": false, "updated_at": Utc::now(),
                "payload": {"id": b_id, "description": "B", "kind": "logged", "state": "running",
                            "segments": [{"started_at": start, "ended_at": null}],
                            "start_time": start, "end_time": null,
                            "created_at": start, "updated_at": start}
            }]}),
        )
        .await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(resp["results"][0]["status"], "applied", "{resp}");
    let (_, timers) = t.get("/api/v1/timers", tok).await;
    let ids: Vec<&str> = timers
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![b_id.to_string().as_str()], "A was stopped");
    let (_, a_now) = t.get(&format!("/api/v1/entries/{a_id}"), tok).await;
    assert_eq!(a_now["state"], "completed");
}

#[tokio::test]
async fn cors_preflight_allows_idempotency_key() {
    let t = TestApp::with_config(|c| {
        c.cors_origins = Some(vec!["https://cw.example".into()]);
    })
    .await;
    let res = t
        .raw(
            Request::builder()
                .method("OPTIONS")
                .uri("/api/v1/wear/action")
                .header(header::ORIGIN, "https://cw.example")
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                .header(
                    header::ACCESS_CONTROL_REQUEST_HEADERS,
                    "authorization,content-type,idempotency-key",
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    let allowed = res.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS]
        .to_str()
        .unwrap()
        .to_ascii_lowercase();
    assert!(allowed.contains("idempotency-key"), "{allowed}");
}

#[tokio::test]
async fn registration_and_pairing_creation_are_rate_limited() {
    let t = TestApp::new().await;
    let mut last = StatusCode::CREATED;
    for i in 0..25 {
        let (s, _) = t
            .call(
                "POST",
                "/api/v1/auth/register",
                None,
                Some(json!({"email": format!("u{i}@example.com"), "password": "correct horse battery"})),
            )
            .await;
        last = s;
        if s == StatusCode::TOO_MANY_REQUESTS {
            break;
        }
    }
    assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);

    let t = TestApp::new().await;
    let sess = t.register("codes@example.com", "UTC").await;
    let mut last = StatusCode::CREATED;
    for _ in 0..15 {
        let (s, _) = t
            .post("/api/v1/auth/wear-pair/create", &sess.access, json!({}))
            .await;
        last = s;
    }
    assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn wear_goals_summary_labels_every_period() {
    let t = TestApp::new().await;
    let sess = t.register("periods@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let today = chrono::Utc::now().date_naive();
    for body in [
        json!({"name": "D", "target_seconds": 3600, "period": "daily"}),
        json!({"name": "W", "target_seconds": 3600, "period": "weekly"}),
        json!({"name": "M", "target_seconds": 3600, "period": "monthly"}),
        json!({"name": "C", "target_seconds": 3600, "period": "custom",
               "start_date": today - chrono::Duration::days(3),
               "end_date": today + chrono::Duration::days(3)}),
    ] {
        let (s, g) = t.post("/api/v1/goals", tok, body).await;
        assert_eq!(s, StatusCode::CREATED, "{g}");
    }
    let (_, snap) = t.get("/api/v1/wear/snapshot", tok).await;
    let periods: Vec<&str> = snap["goals_summary"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["period"].as_str().expect("every goal has a period"))
        .collect();
    assert_eq!(periods, ["day", "week", "month", "custom"]);
}
