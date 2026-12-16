mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use chrono::{DateTime, Duration, Utc};
use common::TestApp;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use uuid::Uuid;

fn ts(v: &Value) -> DateTime<Utc> {
    v.as_str().unwrap().parse().unwrap()
}

// --------------------------------------------------------------------- auth

#[tokio::test]
async fn auth_register_login_refresh_me_logout() {
    let t = TestApp::new().await;
    let (s, health) = t.call("GET", "/health", None, None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(health["status"], "ok");
    let (_, providers) = t.call("GET", "/api/v1/auth/providers", None, None).await;
    assert_eq!(
        providers,
        json!({ "email": true, "google": false, "registration_open": true })
    );

    let sess = t.register("ana@example.com", "America/Santo_Domingo").await;
    let (s, dup) = t
        .call(
            "POST",
            "/api/v1/auth/register",
            None,
            Some(json!({"email": "ANA@example.com", "password": "another password"})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(dup["error"]["code"], "conflict");
    let (s, weak) = t
        .call(
            "POST",
            "/api/v1/auth/register",
            None,
            Some(json!({"email": "b@example.com", "password": "short"})),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(weak["error"]["field"], "password");

    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/login",
            None,
            Some(json!({"email": "ana@example.com", "password": "wrong password"})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, login) = t
        .call(
            "POST",
            "/api/v1/auth/login",
            None,
            Some(json!({"email": "Ana@Example.com", "password": "correct horse battery"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(login["token_type"], "Bearer");
    assert_eq!(login["expires_in"], 900);

    let (s, me) = t.get("/api/v1/auth/me", &sess.access).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(me["email"], "ana@example.com");
    assert_eq!(me["auth_provider"], "email");
    assert_eq!(me["id"], sess.user_id);
    let (s, err) = t.call("GET", "/api/v1/auth/me", None, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    assert_eq!(err["error"]["code"], "unauthorized");
    let (s, _) = t.get("/api/v1/auth/me", "not-a-jwt").await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);

    // Refresh rotates; reusing the old token revokes the whole family.
    let (s, r1) = t
        .call(
            "POST",
            "/api/v1/auth/refresh",
            None,
            Some(json!({"refresh_token": sess.refresh})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let new_refresh = r1["refresh_token"].as_str().unwrap().to_string();
    assert_ne!(new_refresh, sess.refresh);
    let (s, _) = t
        .get("/api/v1/auth/me", r1["access_token"].as_str().unwrap())
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/refresh",
            None,
            Some(json!({"refresh_token": sess.refresh})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/refresh",
            None,
            Some(json!({"refresh_token": new_refresh})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "family revoked after reuse");

    // Logout revokes the login session's refresh token.
    let login_refresh = login["refresh_token"].as_str().unwrap();
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/logout",
            None,
            Some(json!({"refresh_token": login_refresh})),
        )
        .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/refresh",
            None,
            Some(json!({"refresh_token": login_refresh})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);

    // Unknown API routes return the JSON envelope.
    let (s, nf) = t.get("/api/v1/nope", &sess.access).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(nf["error"]["code"], "not_found");
}

#[tokio::test]
async fn login_is_rate_limited() {
    let t = TestApp::new().await;
    t.register("rl@example.com", "UTC").await;
    for _ in 0..10 {
        let (s, _) = t
            .call(
                "POST",
                "/api/v1/auth/login",
                None,
                Some(json!({"email": "rl@example.com", "password": "bad password"})),
            )
            .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
    }
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/login",
            None,
            Some(json!({"email": "rl@example.com", "password": "correct horse battery"})),
        )
        .await;
    assert_eq!(s, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn wear_pairing_code_exchange() {
    let t = TestApp::new().await;
    let sess = t.register("watch@example.com", "UTC").await;
    let (s, _) = t
        .call("POST", "/api/v1/auth/wear-pair/create", None, None)
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, pair) = t
        .call(
            "POST",
            "/api/v1/auth/wear-pair/create",
            Some(&sess.access),
            None,
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    let code = pair["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 6);
    assert!(code.chars().all(|c| c.is_ascii_digit()));
    assert_eq!(pair["expires_in"], 300);

    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/wear-pair/exchange",
            None,
            Some(json!({"code": "12ab56"})),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let wrong = if code == "000000" { "000001" } else { "000000" };
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/wear-pair/exchange",
            None,
            Some(json!({"code": wrong})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);

    let (s, tokens) = t
        .call(
            "POST",
            "/api/v1/auth/wear-pair/exchange",
            None,
            Some(json!({"code": code, "device_name": "Pixel Watch"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{tokens}");
    assert_eq!(tokens["user"]["id"], sess.user_id);
    let watch = tokens["access_token"].as_str().unwrap();
    let (s, snap) = t.get("/api/v1/wear/snapshot", watch).await;
    assert_eq!(s, StatusCode::OK);
    assert!(snap["server_time_ms"].as_i64().unwrap() > 0);
    // Watch refresh token works.
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/refresh",
            None,
            Some(json!({"refresh_token": tokens["refresh_token"]})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    // Codes are single use.
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/wear-pair/exchange",
            None,
            Some(json!({"code": code})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

// ------------------------------------------------------------------- timers

#[tokio::test]
async fn multiple_concurrent_timers_exact_segments() {
    let t = TestApp::new().await;
    let sess = t.register("timers@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let t0 = (Utc::now() - Duration::hours(3)).with_timezone(&Utc);
    let t0 = t0 - Duration::nanoseconds(i64::from(t0.timestamp_subsec_nanos())); // whole seconds
    let at = |mins: i64| (t0 + Duration::minutes(mins)).to_rfc3339();

    let (s, a) = t
        .post(
            "/api/v1/timers/start",
            tok,
            json!({"description": "Coding", "started_at": at(0)}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{a}");
    let (_, b) = t
        .post(
            "/api/v1/timers/start",
            tok,
            json!({"description": "Call", "started_at": at(5)}),
        )
        .await;
    assert!(
        b["stopped"].as_array().unwrap().is_empty(),
        "multiple timers allowed by default"
    );
    let a_id = a["started"]["id"].as_str().unwrap().to_string();
    let b_id = b["started"]["id"].as_str().unwrap().to_string();

    let (_, timers) = t.get("/api/v1/timers", tok).await;
    assert_eq!(timers.as_array().unwrap().len(), 2);
    assert!(
        timers
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["state"] == "running")
    );

    let (s, paused) = t
        .post(
            &format!("/api/v1/timers/{a_id}/pause"),
            tok,
            json!({"at": at(25)}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(paused["state"], "paused");
    assert!(paused["end_time"].is_null());
    let (s, again) = t
        .post(&format!("/api/v1/timers/{a_id}/pause"), tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(again["error"]["code"], "invalid_state");
    let (_, resumed) = t
        .post(
            &format!("/api/v1/timers/{a_id}/resume"),
            tok,
            json!({"at": at(40)}),
        )
        .await;
    assert_eq!(resumed["state"], "running");
    assert_eq!(resumed["segments"].as_array().unwrap().len(), 2);

    let (_, a_done) = t
        .post(
            &format!("/api/v1/timers/{a_id}/stop"),
            tok,
            json!({"at": at(70)}),
        )
        .await;
    let (_, b_done) = t
        .post(
            &format!("/api/v1/timers/{b_id}/stop"),
            tok,
            json!({"at": at(65)}),
        )
        .await;
    assert_eq!(a_done["state"], "completed");
    let segs = a_done["segments"].as_array().unwrap();
    assert_eq!(ts(&segs[0]["started_at"]), t0);
    assert_eq!(ts(&segs[0]["ended_at"]), t0 + Duration::minutes(25));
    assert_eq!(ts(&segs[1]["started_at"]), t0 + Duration::minutes(40));
    assert_eq!(ts(&segs[1]["ended_at"]), t0 + Duration::minutes(70));
    assert_eq!(ts(&a_done["end_time"]), t0 + Duration::minutes(70));
    let seg_total: i64 = segs
        .iter()
        .map(|s| (ts(&s["ended_at"]) - ts(&s["started_at"])).num_minutes())
        .sum();
    assert_eq!(seg_total, 55);
    let b_segs = b_done["segments"].as_array().unwrap();
    assert_eq!(
        (ts(&b_segs[0]["ended_at"]) - ts(&b_segs[0]["started_at"])).num_minutes(),
        60
    );
    let (_, timers) = t.get("/api/v1/timers", tok).await;
    assert!(timers.as_array().unwrap().is_empty());

    // Exclusive start stops the others.
    let (_, c) = t.post("/api/v1/timers/start", tok, json!({})).await;
    let (_, d) = t
        .post("/api/v1/timers/start", tok, json!({"exclusive": true}))
        .await;
    assert_eq!(d["stopped"][0]["id"], c["started"]["id"]);
    // Disabling multiple timers forces exclusivity.
    let (_, settings) = t.get("/api/v1/settings", tok).await;
    let mut new_settings = settings.clone();
    new_settings["allow_multiple_timers"] = json!(false);
    let (s, _) = t
        .call("PUT", "/api/v1/settings", Some(tok), Some(new_settings))
        .await;
    assert_eq!(s, StatusCode::OK);
    let (_, e) = t.post("/api/v1/timers/start", tok, json!({})).await;
    assert_eq!(e["stopped"][0]["id"], d["started"]["id"]);
}

#[tokio::test]
async fn entries_crud_conflict_trash_descriptions_journal() {
    let t = TestApp::new().await;
    let sess = t.register("entries@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (s, project) = t
        .post(
            "/api/v1/projects",
            tok,
            json!({"name": "Thesis", "color": "#aa00ff", "icon": "🎓"}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    assert_eq!(project["color"], "#AA00FF");
    let (s, bad) = t
        .post(
            "/api/v1/projects",
            tok,
            json!({"name": "X", "color": "purple"}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(bad["error"]["field"], "color");
    let pid = project["id"].as_str().unwrap();
    let start = Utc::now() - Duration::days(2);
    let (s, entry) = t
        .post(
            "/api/v1/entries",
            tok,
            json!({
                "description": "Literature review", "notes": "Read 3 papers", "project_id": pid,
                "start_time": start, "end_time": start + Duration::minutes(90)
            }),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{entry}");
    let id = entry["id"].as_str().unwrap();
    let (s, upd) = t
        .call(
            "PATCH",
            &format!("/api/v1/entries/{id}"),
            Some(tok),
            Some(json!({"notes": "Read 4 papers", "expected_revision": 1})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(upd["revision"], 2);
    let (s, conflict) = t
        .call(
            "PATCH",
            &format!("/api/v1/entries/{id}"),
            Some(tok),
            Some(json!({"notes": "stale", "expected_revision": 1})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(conflict["error"]["current"]["notes"], "Read 4 papers");
    let (s, _) = t
        .call(
            "PATCH",
            &format!("/api/v1/entries/{id}"),
            Some(tok),
            Some(json!({"end_time": start - Duration::hours(1)})),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    let (_, sugg) = t.get("/api/v1/descriptions?q=liter", tok).await;
    assert_eq!(sugg[0]["description"], "Literature review");
    assert_eq!(sugg[0]["project_id"], pid);
    let (_, journal) = t.get(&format!("/api/v1/projects/{pid}/journal"), tok).await;
    assert_eq!(journal["entry_count"], 1);
    assert_eq!(journal["total_seconds"], 5400);
    assert_eq!(journal["days"][0]["entries"][0]["notes"], "Read 4 papers");
    let (_, filtered) = t
        .get(&format!("/api/v1/projects/{pid}/journal?q=nothing"), tok)
        .await;
    assert_eq!(filtered["entry_count"], 0);

    // Planned blocks join the journal only when asked, and never count as done.
    let plan_start = Utc::now() + Duration::days(1);
    let (s, plan) = t
        .post(
            "/api/v1/entries",
            tok,
            json!({
                "description": "Outline chapter", "project_id": pid, "kind": "planned",
                "start_time": plan_start, "end_time": plan_start + Duration::minutes(45)
            }),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{plan}");
    let (_, legacy) = t.get(&format!("/api/v1/projects/{pid}/journal"), tok).await;
    assert_eq!(legacy["entry_count"], 1);
    assert_eq!(legacy["total_seconds"], 5400);
    assert_eq!(legacy["planned_seconds"], 0);
    assert_eq!(legacy["days"].as_array().unwrap().len(), 1);
    let (s, both) = t
        .get(
            &format!("/api/v1/projects/{pid}/journal?include_planned=true"),
            tok,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{both}");
    assert_eq!(both["entry_count"], 1);
    assert_eq!(both["total_seconds"], 5400);
    assert_eq!(both["planned_seconds"], 45 * 60);
    assert_eq!(both["planned_count"], 1);
    let days = both["days"].as_array().unwrap();
    assert_eq!(days.len(), 2);
    assert_eq!(days[1]["total_seconds"], 0);
    assert_eq!(days[1]["planned_seconds"], 45 * 60);
    assert_eq!(days[1]["entries"][0]["kind"], "planned");
    let (_, off) = t
        .get(
            &format!("/api/v1/projects/{pid}/journal?include_planned=false"),
            tok,
        )
        .await;
    assert_eq!(off["planned_count"], 0);
    assert_eq!(off["days"].as_array().unwrap().len(), 1);
    let (s, _) = t
        .call(
            "DELETE",
            &format!("/api/v1/entries/{}", plan["id"].as_str().unwrap()),
            Some(tok),
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK);

    let (s, _) = t
        .call("DELETE", &format!("/api/v1/entries/{id}"), Some(tok), None)
        .await;
    assert_eq!(s, StatusCode::OK);
    let (_, list) = t.get("/api/v1/entries", tok).await;
    assert!(list.as_array().unwrap().is_empty());
    let (_, trash) = t.get("/api/v1/trash", tok).await;
    assert_eq!(trash[0]["id"], id);
    let (s, restored) = t
        .post(&format!("/api/v1/entries/{id}/restore"), tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    assert!(restored["deleted_at"].is_null());
    let (_, list) = t
        .get(&format!("/api/v1/entries?project_id={pid}"), tok)
        .await;
    assert_eq!(list.as_array().unwrap().len(), 1);

    // Other users cannot see or touch it.
    let other = t.register("other@example.com", "UTC").await;
    let (s, _) = t.get(&format!("/api/v1/entries/{id}"), &other.access).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (s, _) = t
        .post(
            "/api/v1/entries",
            &other.access,
            json!({"project_id": pid, "start_time": start, "end_time": start + Duration::hours(1)}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
}

// -------------------------------------------------------------------- goals

#[tokio::test]
async fn goals_progress_and_pacing() {
    let t = TestApp::new().await;
    let sess = t.register("goals@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, project) = t
        .post("/api/v1/projects", tok, json!({"name": "Spanish"}))
        .await;
    let pid = project["id"].as_str().unwrap();
    let (s, daily) = t
        .post(
            "/api/v1/goals",
            tok,
            json!({"name": "2h a day", "target_seconds": 7200, "period": "daily"}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{daily}");
    let (s, weekly) = t
        .post(
            "/api/v1/goals",
            tok,
            json!({"name": "Spanish weekly", "target_seconds": 3600, "period": "weekly", "scope": {"type": "project", "id": pid}}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    let (s, bad) = t
        .post(
            "/api/v1/goals",
            tok,
            json!({"name": "x", "target_seconds": 0, "period": "daily"}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{bad}");
    let (s, _) = t
        .post(
            "/api/v1/goals",
            tok,
            json!({"name": "x", "target_seconds": 60, "period": "custom"}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    // Met the daily goal on the two previous days (whole UTC days, midday).
    let today = Utc::now().date_naive();
    for back in 1..=2 {
        let day = (today - Duration::days(back))
            .and_hms_opt(10, 0, 0)
            .unwrap()
            .and_utc();
        let (s, _) = t
            .post("/api/v1/entries", tok, json!({"description": "study", "start_time": day, "end_time": day + Duration::hours(2)}))
            .await;
        assert_eq!(s, StatusCode::CREATED);
    }
    let (_, progress) = t.get("/api/v1/goals/progress", tok).await;
    let rows = progress.as_array().unwrap();
    assert_eq!(rows.len(), 2);
    let d = rows.iter().find(|g| g["goal_id"] == daily["id"]).unwrap();
    assert_eq!(d["actual_seconds"], 0);
    assert_eq!(d["remaining_seconds"], 7200);
    assert_eq!(d["current_streak"], 2, "{d}");
    assert_eq!(d["best_streak"], 2);
    assert_eq!(d["period_start"], today.to_string());
    let pacing = d["pacing_status"].as_str().unwrap();
    assert!(["on_track", "behind"].contains(&pacing));

    let w = rows.iter().find(|g| g["goal_id"] == weekly["id"]).unwrap();
    assert_eq!(
        w["actual_seconds"], 0,
        "entries without the project do not count"
    );

    // Update + archive hides it from progress.
    let wid = weekly["id"].as_str().unwrap();
    let (s, upd) = t
        .call(
            "PATCH",
            &format!("/api/v1/goals/{wid}"),
            Some(tok),
            Some(json!({"archived": true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(upd["revision"], 2);
    let (_, progress) = t.get("/api/v1/goals/progress", tok).await;
    assert_eq!(progress.as_array().unwrap().len(), 1);
    let (s, _) = t
        .call("DELETE", &format!("/api/v1/goals/{wid}"), Some(tok), None)
        .await;
    assert_eq!(s, StatusCode::OK);
    let (_, goals) = t.get("/api/v1/goals", tok).await;
    assert_eq!(goals.as_array().unwrap().len(), 1);
}

// ---------------------------------------------------------------- analytics

#[tokio::test]
async fn analytics_midnight_split_focus_heatmap_and_csv() {
    let t = TestApp::new().await;
    let sess = t
        .register("reports@example.com", "America/Santo_Domingo")
        .await;
    let tok = sess.access.as_str();
    let utc = |s: &str| s.parse::<DateTime<Utc>>().unwrap();
    // 23:00 Mon 2026-03-02 → 01:00 Tue local (UTC-4).
    let (s, _) = t
        .post(
            "/api/v1/entries",
            tok,
            json!({"description": "=HYPERLINK(\"http://evil\")", "start_time": utc("2026-03-03T03:00:00Z"), "end_time": utc("2026-03-03T05:00:00Z")}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    // A 100-minute deep-work block on Wednesday 09:00 local and a planned block.
    t.post(
        "/api/v1/entries",
        tok,
        json!({"description": "Deep", "start_time": utc("2026-03-04T13:00:00Z"), "end_time": utc("2026-03-04T14:40:00Z")}),
    )
    .await;
    t.post(
        "/api/v1/entries",
        tok,
        json!({"kind": "planned", "start_time": utc("2026-03-04T13:00:00Z"), "end_time": utc("2026-03-04T15:00:00Z")}),
    )
    .await;

    let (s, r) = t
        .get(
            "/api/v1/reports/analytics?from=2026-03-01&to=2026-03-05",
            tok,
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    let daily: Vec<i64> = r["daily"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["logged_seconds"].as_i64().unwrap())
        .collect();
    assert_eq!(
        daily,
        vec![0, 3600, 3600, 6000, 0],
        "midnight split + empty days preserved"
    );
    assert_eq!(r["total_logged_seconds"], 7200 + 6000);
    assert_eq!(r["total_planned_seconds"], 7200);
    assert!((r["planned_adherence_ratio"].as_f64().unwrap() - 6000.0 / 7200.0).abs() < 1e-9);
    assert_eq!(r["heatmap"]["cells"][0][23], 3600, "Monday 23h");
    assert_eq!(r["heatmap"]["cells"][1][0], 3600, "Tuesday 0h");
    assert_eq!(r["heatmap"]["cells"][2][9], 3600, "Wednesday 9h");
    assert_eq!(r["heatmap"]["cells"][2][10], 2400);
    assert_eq!(r["focus"]["block_count"], 2);
    assert_eq!(r["focus"]["deep_work_count"], 2);
    assert_eq!(r["focus"]["longest_block_seconds"], 7200);
    assert_eq!(r["focus"]["thresholds"][2]["count"], 2, ">= 90 min");
    assert_eq!(
        r["by_description"][0]["name"],
        "=HYPERLINK(\"http://evil\")"
    );
    assert_eq!(r["timezone"], "America/Santo_Domingo");

    let res = t
        .raw(
            Request::builder()
                .uri("/api/v1/reports/export.csv?from=2026-03-01&to=2026-03-05")
                .header(header::AUTHORIZATION, format!("Bearer {tok}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert!(
        res.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/csv")
    );
    let csv =
        String::from_utf8(res.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    assert!(
        csv.contains("\"'=HYPERLINK(\"\"http://evil\"\")\""),
        "{csv}"
    );
    assert!(csv.contains("\"2026-03-02 23:00:00\""), "local times");
    assert_eq!(csv.trim_end().lines().count(), 4);

    let (s, _) = t
        .get(
            "/api/v1/reports/analytics?from=2026-03-05&to=2026-03-01",
            tok,
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
}

// -------------------------------------------------------------- attachments

#[tokio::test]
async fn attachments_upload_sniff_download_delete_restore() {
    let t = TestApp::new().await;
    let sess = t.register("files@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let start = Utc::now() - Duration::hours(4);
    let (_, entry) =
        t.post("/api/v1/entries", tok, json!({"description": "x", "start_time": start, "end_time": start + Duration::hours(1)})).await;
    let eid = entry["id"].as_str().unwrap();

    // Declared text/html + .html name, but PNG bytes → sniffed as PNG.
    let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
    let (s, meta) = t.upload(eid, tok, "screenshot.png", &png).await;
    assert_eq!(s, StatusCode::CREATED, "{meta}");
    assert_eq!(meta["mime_type"], "image/png");
    assert_eq!(meta["size"], png.len());
    assert_eq!(meta["sha256"], tracker_core::attachments::sha256_hex(&png));
    // Active content is forced to a download.
    let (_, html) = t
        .upload(
            eid,
            tok,
            "notes.txt",
            b"<!doctype html><script>alert(1)</script>",
        )
        .await;
    assert_eq!(html["mime_type"], "application/octet-stream");
    let (s, _) = t.upload(eid, tok, "..", b"abc").await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    let (_, e) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(e["attachments"].as_array().unwrap().len(), 2);
    assert_eq!(e["revision"], 3);

    let aid = meta["id"].as_str().unwrap();
    let download = |id: String| {
        Request::builder()
            .uri(format!("/api/v1/attachments/{id}/content"))
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .body(Body::empty())
            .unwrap()
    };
    let res = t.raw(download(aid.into())).await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "image/png");
    assert_eq!(res.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert!(
        res.headers()[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .starts_with("inline")
    );
    assert_eq!(
        res.into_body().collect().await.unwrap().to_bytes().as_ref(),
        &png
    );
    let res = t.raw(download(html["id"].as_str().unwrap().into())).await;
    assert!(
        res.headers()[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .starts_with("attachment")
    );

    let (s, deleted) = t
        .call(
            "DELETE",
            &format!("/api/v1/attachments/{aid}"),
            Some(tok),
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert!(!deleted["deleted_at"].is_null());
    assert_eq!(
        t.raw(download(aid.into())).await.status(),
        StatusCode::NOT_FOUND
    );
    let (_, e) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(e["attachments"].as_array().unwrap().len(), 1);
    let (s, _) = t
        .post(
            &format!("/api/v1/attachments/{aid}/restore"),
            tok,
            json!({}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(t.raw(download(aid.into())).await.status(), StatusCode::OK);

    // Another user cannot read it.
    let other = t.register("snoop@example.com", "UTC").await;
    let (s, _) = t
        .get(&format!("/api/v1/attachments/{aid}/content"), &other.access)
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // > 25 MiB is refused.
    let big = vec![b'a'; tracker_core::attachments::MAX_ATTACHMENT_BYTES + 1];
    let (s, _) = t.upload(eid, tok, "big.txt", &big).await;
    assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);

    // Backup carries attachments as base64 and restores idempotently.
    let (s, bundle) = t.get("/api/v1/backup", tok).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(bundle["format"], "chronoweave-backup-v1");
    assert_eq!(bundle["attachments"].as_array().unwrap().len(), 2);
    let (s, summary) = t.post("/api/v1/backup/restore", tok, bundle).await;
    assert_eq!(s, StatusCode::OK, "{summary}");
    assert_eq!(summary["time_entries"], 1);
}

// --------------------------------------------------------------------- sync

#[tokio::test]
async fn sync_push_pull_monotonic_and_conflicts() {
    let t = TestApp::new().await;
    let sess = t.register("sync@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, first) = t
        .post("/api/v1/sync/pull", tok, json!({"since_seq": 0}))
        .await;
    let seeded = first["changes"].as_array().unwrap().len();
    assert_eq!(seeded, 6, "settings + 5 starter quick activities");
    let cursor = first["next_seq"].as_i64().unwrap();

    let pid = Uuid::new_v4();
    let eid = Uuid::new_v4();
    let now = Utc::now();
    let start = now - Duration::hours(2);
    // Entry listed before the project it references: the server orders them.
    let push = json!({
        "client_id": "desktop-1",
        "changes": [
            {"change_id": Uuid::new_v4(), "entity_type": "time_entry", "entity_id": eid, "updated_at": now,
             "payload": {"id": eid, "user_id": Uuid::nil(), "project_id": pid, "description": "offline work",
                         "state": "completed", "segments": [{"started_at": start, "ended_at": start + Duration::hours(1)}],
                         "start_time": start, "end_time": start + Duration::hours(1),
                         "created_at": now, "updated_at": now}},
            {"change_id": Uuid::new_v4(), "entity_type": "project", "entity_id": pid, "updated_at": now,
             "payload": {"id": pid, "user_id": Uuid::nil(), "name": "Offline project", "color": "#00ff00", "updated_at": now}}
        ]
    });
    let (s, r) = t.post("/api/v1/sync/push", tok, push.clone()).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert!(
        r["results"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["status"] == "applied"),
        "{r}"
    );
    let server_seq = r["server_seq"].as_i64().unwrap();
    assert!(server_seq > cursor);
    // Idempotent replay.
    let (_, replay) = t.post("/api/v1/sync/push", tok, push).await;
    assert_eq!(replay["server_seq"], server_seq);
    assert_eq!(replay["results"], r["results"]);

    let (_, entry) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(entry["user_id"], sess.user_id, "ownership forced to caller");
    assert_eq!(entry["revision"], 1);

    // Pull since cursor: exactly the two new changes, monotonic, attributed.
    let (_, pull) = t
        .post("/api/v1/sync/pull", tok, json!({"since_seq": cursor}))
        .await;
    let changes = pull["changes"].as_array().unwrap();
    assert_eq!(changes.len(), 2);
    assert!(changes[0]["seq"].as_i64() < changes[1]["seq"].as_i64());
    assert_eq!(changes[0]["entity_type"], "project");
    assert_eq!(changes[1]["client_id"], "desktop-1");
    assert_eq!(pull["next_seq"], server_seq);
    assert_eq!(pull["has_more"], false);

    // REST edit on the server → revision 2; stale offline edit (older) loses.
    t.call(
        "PATCH",
        &format!("/api/v1/entries/{eid}"),
        Some(tok),
        Some(json!({"description": "server edit"})),
    )
    .await;
    let stale = json!({"client_id": "phone", "changes": [{
        "change_id": Uuid::new_v4(), "entity_type": "time_entry", "entity_id": eid, "base_revision": 1,
        "updated_at": now - Duration::minutes(1),
        "payload": {"id": eid, "user_id": sess.user_id, "project_id": pid, "description": "phone edit",
                    "state": "completed", "segments": [{"started_at": start, "ended_at": start + Duration::hours(1)}],
                    "start_time": start, "end_time": start + Duration::hours(1), "created_at": now, "updated_at": now}
    }]});
    let (_, r) = t.post("/api/v1/sync/push", tok, stale).await;
    assert_eq!(r["results"][0]["status"], "conflict");
    assert_eq!(r["conflicts"][0]["resolution"], "server_wins");
    assert_eq!(r["conflicts"][0]["server_revision"], 2);
    assert_eq!(
        r["conflicts"][0]["server_payload"]["description"],
        "server edit"
    );

    // A newer conflicting edit wins deterministically (LWW) and is reported.
    let newer = json!({"client_id": "phone", "changes": [{
        "change_id": Uuid::new_v4(), "entity_type": "time_entry", "entity_id": eid, "base_revision": 1,
        "updated_at": Utc::now(),
        "payload": {"id": eid, "user_id": sess.user_id, "project_id": pid, "description": "phone wins",
                    "state": "completed", "segments": [{"started_at": start, "ended_at": start + Duration::hours(1)}],
                    "start_time": start, "end_time": start + Duration::hours(1), "created_at": now, "updated_at": now}
    }]});
    let (_, r) = t.post("/api/v1/sync/push", tok, newer).await;
    assert_eq!(r["results"][0]["status"], "applied");
    assert_eq!(r["conflicts"][0]["resolution"], "client_wins");
    assert_eq!(r["results"][0]["revision"], 3);

    // Invalid payloads are rejected per change (overlapping segments).
    let bad = json!({"client_id": "phone", "changes": [{
        "change_id": Uuid::new_v4(), "entity_type": "time_entry", "entity_id": Uuid::new_v4(), "updated_at": now,
        "payload": {"id": Uuid::nil(), "user_id": Uuid::nil(), "state": "completed",
                    "segments": [{"started_at": start, "ended_at": start + Duration::hours(1)},
                                 {"started_at": start, "ended_at": start + Duration::hours(2)}],
                    "start_time": start, "end_time": start + Duration::hours(2), "created_at": now, "updated_at": now}
    }]});
    let (_, r) = t.post("/api/v1/sync/push", tok, bad).await;
    assert_eq!(r["results"][0]["status"], "rejected");
    assert!(
        r["results"][0]["error"]
            .as_str()
            .unwrap()
            .contains("segments")
    );

    // Paging.
    let (_, page) = t
        .post(
            "/api/v1/sync/pull",
            tok,
            json!({"since_seq": 0, "limit": 3}),
        )
        .await;
    assert_eq!(page["changes"].as_array().unwrap().len(), 3);
    assert_eq!(page["has_more"], true);
}

// --------------------------------------------------------------------- wear

#[tokio::test]
async fn wear_snapshot_and_single_round_trip_actions() {
    let t = TestApp::new().await;
    let sess = t.register("wear@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, snap) = t.get("/api/v1/wear/snapshot", tok).await;
    assert!(snap["active_timers"].as_array().unwrap().is_empty());
    let quick = snap["quick_activities"].as_array().unwrap();
    assert_eq!(quick.len(), 4, "pinned starter activities");
    assert_eq!(quick[0]["name"], "Deep Work");
    let qa = quick[0]["id"].as_str().unwrap();
    // Compact payload: no heavy fields.
    assert!(quick[0].get("description").is_none());

    let now_ms = Utc::now().timestamp_millis();
    let started_ms = now_ms - 120_000;
    let (s, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "quick_activity_id": qa, "client_ts_ms": started_ms}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let timer = &snap["active_timers"][0];
    assert_eq!(timer["title"], "Deep Work");
    assert_eq!(timer["color"], "#943B20");
    assert_eq!(timer["state"], "running");
    assert_eq!(timer["accumulated_ms"], 0);
    assert_eq!(
        timer["running_since_ms"], started_ms,
        "watch tap time honoured"
    );
    let eid = timer["id"].as_str().unwrap().to_string();

    let (_, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "pause", "entry_id": eid, "client_ts_ms": started_ms + 45_000}),
        )
        .await;
    let timer = &snap["active_timers"][0];
    assert_eq!(timer["state"], "paused");
    assert_eq!(timer["accumulated_ms"], 45_000);
    assert!(timer.get("running_since_ms").is_none());

    let (_, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "resume", "entry_id": eid, "client_ts_ms": started_ms + 60_000}),
        )
        .await;
    assert_eq!(
        snap["active_timers"][0]["running_since_ms"],
        started_ms + 60_000
    );
    assert_eq!(snap["active_timers"][0]["accumulated_ms"], 45_000);

    let (_, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "stop", "entry_id": eid, "client_ts_ms": started_ms + 90_000}),
        )
        .await;
    assert!(snap["active_timers"].as_array().unwrap().is_empty());
    let today_total = snap["today_total_ms"].as_i64().unwrap();
    // 45 s + 30 s, unless the run straddled UTC midnight.
    assert!((0..=75_000).contains(&today_total));
    let (_, entry) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(entry["segments"].as_array().unwrap().len(), 2);

    // Missing ids are validation errors; stale client clocks fall back to server time.
    let (s, _) = t
        .post("/api/v1/wear/action", tok, json!({"action": "pause"}))
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (_, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "quick_activity_id": qa, "client_ts_ms": 1_000}),
        )
        .await;
    let since = snap["active_timers"][0]["running_since_ms"]
        .as_i64()
        .unwrap();
    assert!(since >= now_ms);
}

#[tokio::test]
async fn wear_bookmark_marks_the_moment_in_notes() {
    let t = TestApp::new().await;
    let sess = t
        .register("marca@example.com", "America/Santo_Domingo")
        .await;
    let tok = sess.access.as_str();
    let intruder = t.register("intruso@example.com", "UTC").await;
    const MIN: i64 = 60_000;
    let base = Utc::now().timestamp_millis() - 1_000;
    let app = &t;
    let act = move |body: Value| async move { app.post("/api/v1/wear/action", tok, body).await };
    // Santo Domingo is UTC-4 all year.
    let hhmm = |ts: i64| {
        DateTime::from_timestamp_millis(ts)
            .unwrap()
            .with_timezone(&chrono::FixedOffset::west_opt(4 * 3600).unwrap())
            .format("%H:%M")
            .to_string()
    };

    // Offline order: start → adjust → bookmark → stop, all by client ref.
    let (s, snap) = act(
        json!({"action": "start", "client_action_id": "start-42", "client_ts_ms": base - 8 * MIN}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let eid = snap["active_timers"][0]["id"].as_str().unwrap().to_string();
    let (s, _) = act(json!({"action": "adjust", "entry_client_ref": "start-42", "client_action_id": "adj-1", "adjust_delta_secs": 600})).await;
    assert_eq!(s, StatusCode::OK);
    let (s, body) = t
        .call(
            "PATCH",
            &format!("/api/v1/entries/{eid}"),
            Some(tok),
            Some(json!({"notes": "Plan del día"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{body}");

    let at = base - 3 * MIN;
    let mark = json!({"action": "bookmark", "entry_client_ref": "start-42", "client_action_id": "mark-73", "client_ts_ms": at});
    let (s, snap) = act(mark.clone()).await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    assert_eq!(snap["active_timers"][0]["state"], "running");
    // 10 (adjust) + 5 minutes worked at the tap.
    let line = format!("- 🔖 Marca a las {} (+15m)", hhmm(at));
    let notes = |e: &Value| e["notes"].as_str().unwrap().to_string();
    let (_, e) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(notes(&e), format!("Plan del día\n{line}"));
    assert_eq!(e["state"], "running");

    // Replay: same snapshot, no duplicate. A new gesture in the same
    // minute (by server id) adds its own line.
    let (s, _) = act(mark).await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = act(json!({"action": "bookmark", "entry_id": eid, "client_action_id": "mark-74", "client_ts_ms": at})).await;
    assert_eq!(s, StatusCode::OK);
    let (_, e) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(notes(&e), format!("Plan del día\n{line}\n{line}"));

    // Shape errors and foreign entries.
    let (s, _) = act(json!({"action": "bookmark", "client_action_id": "m-x"})).await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (s, _) =
        act(json!({"action": "bookmark", "entry_id": eid, "entry_client_ref": "start-42"})).await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (s, _) =
        act(json!({"action": "bookmark", "entry_client_ref": "start-42", "adjust_delta_secs": 60}))
            .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            &intruder.access,
            json!({"action": "bookmark", "entry_id": eid, "client_action_id": "steal"}),
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Paused and completed timers refuse marks without writing.
    let (s, _) = act(json!({"action": "pause", "entry_client_ref": "start-42", "client_action_id": "p-1", "client_ts_ms": base - 2 * MIN})).await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) =
        act(json!({"action": "bookmark", "entry_id": eid, "client_action_id": "mark-75"})).await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (s, _) = act(
        json!({"action": "stop", "entry_client_ref": "start-42", "client_action_id": "stop-1"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) =
        act(json!({"action": "bookmark", "entry_id": eid, "client_action_id": "mark-76"})).await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (_, e) = t.get(&format!("/api/v1/entries/{eid}"), tok).await;
    assert_eq!(notes(&e), format!("Plan del día\n{line}\n{line}"));
    assert_eq!(e["state"], "completed");
}

#[tokio::test]
async fn wear_quick_start_free_project_and_tag() {
    let t = TestApp::new().await;
    let sess = t.register("quickstart@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (s, project) = t
        .post(
            "/api/v1/projects",
            tok,
            json!({"name": "Tesis", "color": "#165879", "icon": "🎓"}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{project}");
    let pid = project["id"].as_str().unwrap().to_string();
    let (_, archived) = t
        .post("/api/v1/projects", tok, json!({"name": "Viejo"}))
        .await;
    let (s, _) = t
        .call(
            "PATCH",
            &format!("/api/v1/projects/{}", archived["id"].as_str().unwrap()),
            Some(tok),
            Some(json!({"archived": true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, tag) = t
        .post(
            "/api/v1/tags",
            tok,
            json!({"name": "foco", "color": "#943B20", "icon": "🎯"}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{tag}");
    let tid = tag["id"].as_str().unwrap().to_string();

    // The snapshot carries the non-archived catalog for the picker.
    let (_, snap) = t.get("/api/v1/wear/snapshot", tok).await;
    let projects = snap["projects"].as_array().unwrap();
    let p = projects.iter().find(|p| p["id"] == pid.as_str()).unwrap();
    assert_eq!(p["name"], "Tesis");
    assert_eq!(p["color"], "#165879");
    assert_eq!(p["icon"], "🎓");
    assert!(
        projects.iter().all(|p| p["name"] != "Viejo"),
        "archived hidden"
    );
    let tags = snap["tags"].as_array().unwrap();
    let tg = tags.iter().find(|x| x["id"] == tid.as_str()).unwrap();
    assert_eq!(tg["name"], "foco");
    assert_eq!(tg["color"], "#943B20");
    assert_eq!(tg["icon"], "🎯");
    assert!(snap.to_string().len() < 4096);

    // Free Quick Start: no quick activity, project, tag or entry.
    let (s, snap) = t
        .post("/api/v1/wear/action", tok, json!({"action": "start"}))
        .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let timers = snap["active_timers"].as_array().unwrap();
    assert_eq!(timers.len(), 1);
    let free = timers[0]["id"].as_str().unwrap().to_string();
    assert_eq!(timers[0]["state"], "running");
    assert!(timers[0].get("icon").is_none());
    let (_, entry) = t.get(&format!("/api/v1/entries/{free}"), tok).await;
    assert!(entry["project_id"].is_null(), "{entry}");
    assert!(entry["tag_ids"].as_array().unwrap().is_empty());
    assert!(entry["quick_activity_id"].is_null());

    // Project Quick Start.
    let (s, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "project_id": pid}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let timer = snap["active_timers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] != free.as_str() && x["state"] == "running")
        .unwrap()
        .clone();
    assert_eq!(timer["name"], "Tesis");
    assert_eq!(timer["color"], "#165879");
    assert_eq!(timer["icon"], "🎓");
    let (_, entry) = t
        .get(
            &format!("/api/v1/entries/{}", timer["id"].as_str().unwrap()),
            tok,
        )
        .await;
    assert_eq!(entry["project_id"], pid.as_str());

    // Tag Quick Start: the timer shows its tag.
    let (s, snap) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "tag_id": tid, "client_action_id": "qs-tag-1"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{snap}");
    let timer = snap["active_timers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["client_ref"] == "qs-tag-1")
        .unwrap()
        .clone();
    assert_eq!(timer["state"], "running");
    assert_eq!(timer["name"], "#foco");
    assert_eq!(timer["title"], "#foco");
    assert_eq!(timer["color"], "#943B20");
    assert_eq!(timer["icon"], "🎯");
    let (_, entry) = t
        .get(
            &format!("/api/v1/entries/{}", timer["id"].as_str().unwrap()),
            tok,
        )
        .await;
    assert_eq!(entry["tag_ids"], json!([tid]));
    assert!(entry["project_id"].is_null());

    // Unknown references are rejected.
    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "project_id": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (s, _) = t
        .post(
            "/api/v1/wear/action",
            tok,
            json!({"action": "start", "tag_id": Uuid::new_v4()}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
}

// ------------------------------------------------------- catalog & settings

#[tokio::test]
async fn catalog_crud_and_settings() {
    let t = TestApp::new().await;
    let sess = t.register("cat@example.com", "UTC").await;
    let tok = sess.access.as_str();
    let (_, client) = t
        .post("/api/v1/clients", tok, json!({"name": "ACME"}))
        .await;
    let (_, project) = t
        .post(
            "/api/v1/projects",
            tok,
            json!({"name": "Site", "client_id": client["id"], "pinned": true}),
        )
        .await;
    let (s, task) = t
        .post(
            "/api/v1/tasks",
            tok,
            json!({"name": "Design", "project_id": project["id"]}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    let (_, tag) = t
        .post(
            "/api/v1/tags",
            tok,
            json!({"name": "focus", "color": "#123abc"}),
        )
        .await;
    let (s, qa) = t
        .post(
            "/api/v1/quick-activities",
            tok,
            json!({"name": "Site design", "project_id": project["id"], "task_id": task["id"], "tag_ids": [tag["id"]], "pinned_to_wear": true}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{qa}");
    assert_eq!(qa["sort_order"], 5);

    let (_, catalog) = t.get("/api/v1/catalog", tok).await;
    assert_eq!(catalog["clients"].as_array().unwrap().len(), 1);
    assert_eq!(catalog["quick_activities"].as_array().unwrap().len(), 6);

    let pid = project["id"].as_str().unwrap();
    let (s, p) = t
        .call(
            "PATCH",
            &format!("/api/v1/projects/{pid}"),
            Some(tok),
            Some(json!({"client_id": null, "archived": true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert!(p["client_id"].is_null());
    assert_eq!(p["archived"], true);
    let (s, _) = t
        .call(
            "PATCH",
            &format!("/api/v1/projects/{pid}"),
            Some(tok),
            Some(json!({"name": "x", "expected_revision": 1})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);

    // Starting from a quick activity pre-fills the entry.
    let (_, started) = t
        .post(
            "/api/v1/timers/start",
            tok,
            json!({"quick_activity_id": qa["id"]}),
        )
        .await;
    assert_eq!(started["started"]["project_id"], project["id"]);
    assert_eq!(started["started"]["task_id"], task["id"]);
    assert_eq!(started["started"]["tag_ids"][0], tag["id"]);
    assert_eq!(started["started"]["description"], "Site design");

    let (s, _) = t
        .call(
            "DELETE",
            &format!("/api/v1/tags/{}", tag["id"].as_str().unwrap()),
            Some(tok),
            None,
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (_, tags) = t.get("/api/v1/tags", tok).await;
    assert!(tags.as_array().unwrap().is_empty());

    let (_, settings) = t.get("/api/v1/settings", tok).await;
    assert_eq!(settings["revision"], 1);
    assert_eq!(settings["theme_mode"], "system");
    let (s, err) = t
        .call(
            "PUT",
            "/api/v1/settings",
            Some(tok),
            Some(json!({"timezone": "Nowhere/Land"})),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err["error"]["field"], "timezone");
    let (s, upd) = t
        .call(
            "PUT",
            "/api/v1/settings",
            Some(tok),
            Some(json!({"theme_mode": "dark", "week_start": 0, "expected_revision": 1})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{upd}");
    assert_eq!(upd["revision"], 2);
    assert_eq!(upd["theme_mode"], "dark");
    let (s, _) = t
        .call(
            "PUT",
            "/api/v1/settings",
            Some(tok),
            Some(json!({"expected_revision": 1})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
}

// ---------------------------------------------------------------------- sse

#[tokio::test]
async fn events_stream_accepts_query_token() {
    let t = TestApp::new().await;
    let sess = t.register("sse@example.com", "UTC").await;
    let (s, _) = t.call("GET", "/api/v1/events", None, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let res = t
        .raw(
            Request::builder()
                .uri(format!("/api/v1/events?token={}", sess.access))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "text/event-stream");
    let mut body = res.into_body();
    let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
    let text = String::from_utf8(first.to_vec()).unwrap();
    assert!(text.contains("event: ready"), "{text}");

    // A mutation produces a change event for this user.
    let tok = sess.access.clone();
    let app = t.app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let req = Request::builder()
            .method("POST")
            .uri("/api/v1/tags")
            .header(header::AUTHORIZATION, format!("Bearer {tok}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"name":"live"}"#))
            .unwrap();
        tower::ServiceExt::oneshot(app, req).await.unwrap();
    });
    let frame = tokio::time::timeout(std::time::Duration::from_secs(5), body.frame())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let text = String::from_utf8(frame.into_data().unwrap().to_vec()).unwrap();
    assert!(
        text.contains("event: change") && text.contains("\"entity_type\":\"tag\""),
        "{text}"
    );
}

// ------------------------------------------------------------- web fallback

#[tokio::test]
async fn serves_spa_with_index_fallback() {
    let web = tempfile::tempdir().unwrap();
    std::fs::write(
        web.path().join("index.html"),
        "<!doctype html><title>tracker</title>",
    )
    .unwrap();
    let dir = web.path().to_path_buf();
    let t = TestApp::with_config(move |c| c.web_dir = Some(dir)).await;
    let (s, body) = t.call("GET", "/reports/weekly", None, None).await;
    assert_eq!(s, StatusCode::OK);
    assert!(body.as_str().unwrap().contains("<title>tracker</title>"));
    let (s, body) = t.call("GET", "/api/v1/does-not-exist", None, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(body["error"]["code"], "not_found");
}
