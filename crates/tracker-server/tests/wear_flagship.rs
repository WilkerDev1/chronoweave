//! `POST /api/v1/wear/action` and `GET /api/v1/wear/snapshot` with the W1
//! flagship extensions: status codes the bridge relies on to tell permanent
//! rejections (`rejected_action_ids`) from retries, the idempotency header,
//! and legacy clients.

mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use chrono::Utc;
use common::TestApp;
use http_body_util::BodyExt;
use serde_json::{Value, json};

async fn post_keyed(t: &TestApp, token: &str, key: &str, body: Value) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("POST")
        .uri("/api/v1/wear/action")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header("Idempotency-Key", key)
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = t.raw(req).await;
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn edit_actions_over_http() {
    let t = TestApp::new().await;
    let sess = t.register("w1@example.com", "America/Santo_Domingo").await;
    let tok = sess.access.as_str();
    let (_, project) = t
        .post(
            "/api/v1/projects",
            tok,
            json!({"name": "Diseño", "color": "#FFAF91"}),
        )
        .await;
    let pid = project["id"].as_str().unwrap().to_string();
    let now = Utc::now().timestamp_millis();

    // Legacy start body, no new fields: unchanged behaviour.
    let (s, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "client_action_id": "s1", "client_ts_ms": now}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    assert_eq!(snap["wear_caps"], 3);
    let timer = &snap["active_timers"][0];
    let eid = timer["id"].as_str().unwrap().to_string();
    assert_eq!(timer["tag_ids"], json!([]));
    assert!(timer.get("project_id").is_none());
    let rev = timer["revision"].as_i64().unwrap();
    let hilo = &snap["hilo"];
    assert_eq!(hilo["z"], "America/Santo_Domingo");
    assert!(hilo["d"].as_i64().unwrap() <= now);
    assert!(snap.to_string().len() < 4096);

    // Header-only idempotency key on a new action; replay = same state.
    let body = json!({"action": "note", "client_ts_ms": now, "entry_client_ref": "s1", "text": "Una línea"});
    let (s, _) = post_keyed(&t, tok, "n-1", body.clone()).await;
    assert_eq!(s, StatusCode::OK);
    let (s, snap) = post_keyed(&t, tok, "n-1", body).await;
    assert_eq!(s, StatusCode::OK);
    assert!(
        snap["acked_action_ids"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a == "n-1")
    );
    let (_, e) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(e["notes"], "- Una línea");

    // Permanent rejections the bridge must not retry: 422 shape, 409 stale
    // revision, 404 unknown local start.
    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "assign", "client_action_id": "x1", "client_ts_ms": now, "entry_client_ref": "s1", "project_id": pid, "clear_project": true}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (s, body) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "title", "client_action_id": "x2", "client_ts_ms": now, "entry_id": eid, "text": "Plano", "if_revision": rev}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{body}");
    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "note", "client_action_id": "x3", "client_ts_ms": now, "entry_client_ref": "nope", "text": "a"}),
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "client_action_id": "x4", "client_ts_ms": now + 3_600_000, "offline": true}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    // Current revision: the project moves and the timer reports it.
    let (_, e) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    let (s, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "assign", "client_action_id": "x5", "client_ts_ms": now, "entry_id": eid, "project_id": pid, "if_revision": e["revision"]}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    assert_eq!(snap["active_timers"][0]["project_id"], pid.as_str());
    assert_eq!(snap["hilo"]["p"][0], json!(["FFAF91", "Diseño"]));

    // An older server would answer 422 «unknown variant» for these actions;
    // ours accepts them. The rejected ids never appear as acks.
    let acks = snap["acked_action_ids"].as_array().unwrap();
    for id in ["x1", "x2", "x3", "x4"] {
        assert!(!acks.iter().any(|a| a == id), "{id}");
    }
}

/// Wave 5: combined goal scopes over HTTP (`filter` on goals, the watch
/// summary's additive fields) and a goal launched from the watch with
/// `task_id` + `tag_ids`.
#[tokio::test]
async fn combined_goal_scope_and_goal_start_over_http() {
    let t = TestApp::new().await;
    let sess = t.register("w5@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, project) = t
        .post("/api/v1/projects", tok, json!({"name": "Tesis"}))
        .await;
    let pid = project["id"].as_str().unwrap().to_string();
    let (_, task) = t
        .post(
            "/api/v1/tasks",
            tok,
            json!({"name": "Capítulo 1", "project_id": pid}),
        )
        .await;
    let tid = task["id"].as_str().unwrap().to_string();
    let (_, a) = t.post("/api/v1/tags", tok, json!({"name": "deep"})).await;
    let (_, b) = t
        .post("/api/v1/tags", tok, json!({"name": "lectura"}))
        .await;
    let (a, b) = (a["id"].clone(), b["id"].clone());

    let (s, goal) = t
        .post(
            "/api/v1/goals",
            tok,
            json!({"name": "Tesis profunda", "target_seconds": 7200, "period": "daily",
                   "filter": {"project_id": pid, "tag_ids": [a, b], "tag_match": "all"}}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{goal}");
    assert_eq!(goal["scope"], json!({"type": "project", "id": pid}));
    assert_eq!(goal["filter"]["tag_match"], "all");
    let gid = goal["id"].as_str().unwrap().to_string();

    // Unknown tag in a filter: 422 like any other bad reference.
    let (s, _) = t
        .post(
            "/api/v1/goals",
            tok,
            json!({"name": "X", "target_seconds": 60, "period": "daily",
                   "filter": {"tag_ids": [a, uuid::Uuid::new_v4()]}}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    // Older client PATCH (same fallback scope, no filter) keeps it.
    let (s, patched) = t
        .call(
            "PATCH",
            &format!("/api/v1/goals/{gid}"),
            Some(tok),
            Some(json!({"name": "Renombrada", "scope": {"type": "project", "id": pid}})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{patched}");
    assert_eq!(patched["filter"], goal["filter"]);

    // Start the goal's scope from the watch.
    let (s, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "client_action_id": "goal-1", "task_id": tid,
                   "tag_ids": [a, b], "client_ts_ms": Utc::now().timestamp_millis()}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let timer = &snap["active_timers"][0];
    assert_eq!(timer["project_id"], json!(pid));
    assert_eq!(timer["tag_ids"], json!([a, b]));
    assert!(snap.to_string().len() < 4095);
    let summary = snap["goals_summary"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["id"] == json!(gid))
        .unwrap();
    assert_eq!(summary["scope"], json!({"type": "project", "id": pid}));
    assert_eq!(summary["project_id"], json!(pid));
    assert_eq!(summary["tag_ids"], json!([a, b]));
    assert_eq!(summary["tag_match"], "all");
    assert!(snap.get("daily_goal_target_ms").is_none_or(Value::is_null));

    // `task_id` on a non-start action is a 422.
    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "pause", "entry_id": timer["id"], "task_id": tid}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
}
