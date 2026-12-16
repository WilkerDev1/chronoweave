//! HTTP contracts of the personalization wave: tag badges, appearance
//! settings, Wear snapshot extras, report evidence and entry split.

mod common;

use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use common::TestApp;
use serde_json::{Value, json};

fn ts(v: &Value) -> DateTime<Utc> {
    v.as_str().unwrap().parse().unwrap()
}

#[tokio::test]
async fn tag_icon_create_patch_preserve_and_clear() {
    let t = TestApp::new().await;
    let tok = t.register("tags@example.com", "UTC").await.access;
    let (s, tag) = t
        .post(
            "/api/v1/tags",
            &tok,
            json!({ "name": "Remoto", "icon": "👩🏽‍💻" }),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{tag}");
    assert_eq!(tag["icon"], "👩🏽‍💻");
    let id = tag["id"].as_str().unwrap();
    let uri = format!("/api/v1/tags/{id}");

    let (s, renamed) = t
        .call("PATCH", &uri, Some(&tok), Some(json!({ "name": "Remote" })))
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(renamed["icon"], "👩🏽‍💻", "omitting icon keeps it");

    let (s, err) = t
        .call("PATCH", &uri, Some(&tok), Some(json!({ "icon": "🎯🎯" })))
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err["error"]["field"], "icon");

    let (_, cleared) = t
        .call("PATCH", &uri, Some(&tok), Some(json!({ "icon": null })))
        .await;
    assert_eq!(cleared["icon"], Value::Null);
    let (_, catalog) = t.get("/api/v1/catalog", &tok).await;
    let listed = catalog["tags"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == id)
        .unwrap();
    assert_eq!(listed["icon"], Value::Null);
    let (s, _) = t
        .post(
            "/api/v1/tags",
            &tok,
            json!({ "name": "Bad", "icon": "deep work" }),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn settings_and_wear_snapshot_carry_appearance_and_pomodoro() {
    let t = TestApp::new().await;
    let tok = t.register("look@example.com", "UTC").await.access;
    let (_, settings) = t.get("/api/v1/settings", &tok).await;
    assert_eq!(settings["accent_preset"], Value::Null);

    let (s, saved) = t
        .call(
            "PUT",
            "/api/v1/settings",
            Some(&tok),
            Some(json!({
                "timezone": "UTC",
                "accent_preset": "mineral_sage",
                "density": "compact",
                "idle_reminder_enabled": true,
            })),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    assert_eq!(saved["accent_preset"], "mineral_sage");
    // An older client saves without the new fields: the look is kept.
    let (_, kept) = t
        .call(
            "PUT",
            "/api/v1/settings",
            Some(&tok),
            Some(json!({ "timezone": "UTC", "theme_mode": "dark" })),
        )
        .await;
    assert_eq!(kept["accent_preset"], "mineral_sage");
    assert_eq!(kept["density"], "compact");
    assert_eq!(kept["idle_reminder_enabled"], true);
    let (s, bad) = t
        .call(
            "PUT",
            "/api/v1/settings",
            Some(&tok),
            Some(json!({ "accent_preset": "custom", "custom_accent_hex": "#12" })),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(bad["error"]["field"], "custom_accent_hex");

    let (_, project) = t
        .post(
            "/api/v1/projects",
            &tok,
            json!({ "name": "Arte", "icon": "🎨" }),
        )
        .await;
    let (s, _) = t
        .post(
            "/api/v1/pomodoro/start",
            &tok,
            json!({
                "block_id": "blk-http",
                "focus_seconds": 1500, "short_seconds": 300, "long_seconds": 900,
                "entry": { "description": "Pintar", "project_id": project["id"] },
            }),
        )
        .await;
    assert!(s.is_success());
    let (s, snap) = t.get("/api/v1/wear/snapshot", &tok).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(snap["accent_dark_hex"], "#A7D0B3");
    assert_eq!(snap["active_timers"][0]["icon"], "🎨");
    assert_eq!(snap["pomodoro"]["phase"], "focus");
    assert_eq!(snap["pomodoro"]["block_id"], "blk-http");
    assert_eq!(snap["pomodoro"]["focus_seconds"], 1500);
    assert!(snap["pomodoro"]["due_at_ms"].as_i64().is_some());
    assert!(snap.to_string().len() < 4096);
}

#[tokio::test]
async fn report_attachments_paginate_and_filter() {
    let t = TestApp::new().await;
    let tok = t.register("evidence@example.com", "UTC").await.access;
    let other = t.register("other@example.com", "UTC").await.access;
    let (_, project) = t
        .post("/api/v1/projects", &tok, json!({ "name": "P" }))
        .await;
    let today = Utc::now().date_naive();
    let base = today.and_hms_opt(0, 0, 0).unwrap().and_utc() - Duration::days(1);
    let mut entries = Vec::new();
    for (i, with_project) in [true, false, true].into_iter().enumerate() {
        let start = base + Duration::hours(i as i64 * 2 + 1);
        let mut body = json!({
            "description": format!("e{i}"),
            "start_time": start,
            "end_time": start + Duration::hours(1),
        });
        if with_project {
            body["project_id"] = project["id"].clone();
        }
        let (_, e) = t.post("/api/v1/entries", &tok, body).await;
        let eid = e["id"].as_str().unwrap().to_string();
        for n in 0..5u8 {
            let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, i as u8, n];
            let (s, _) = t.upload(&eid, &tok, &format!("f{n}.png"), &png).await;
            assert_eq!(s, StatusCode::CREATED);
        }
        entries.push(eid);
    }
    // Another account's evidence never leaks.
    let start = base + Duration::hours(3);
    let (_, foreign) = t
        .post(
            "/api/v1/entries",
            &other,
            json!({ "description": "x", "start_time": start, "end_time": start + Duration::hours(1) }),
        )
        .await;
    t.upload(
        foreign["id"].as_str().unwrap(),
        &other,
        "x.png",
        &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A],
    )
    .await;

    let range = format!("from={}&to={}", today - Duration::days(1), today);
    let (s, page1) = t
        .get(&format!("/api/v1/reports/attachments?{range}"), &tok)
        .await;
    assert_eq!(s, StatusCode::OK, "{page1}");
    let items = page1["items"].as_array().unwrap();
    assert_eq!(items.len(), 12, "default page size");
    assert_eq!(items[0]["entry_id"], entries[2].as_str());
    assert_eq!(items[0]["entry_type"], "logged");
    assert_eq!(items[0]["mime_type"], "image/png");
    assert!(items[0]["filename"].as_str().unwrap().ends_with(".png"));
    assert!(items[0]["size_bytes"].as_i64().unwrap() > 0);
    assert!(ts(&items[0]["entry_start_at"]) > ts(&items[11]["entry_start_at"]));
    let cursor = page1["next_cursor"].as_str().unwrap();
    let (_, page2) = t
        .get(
            &format!("/api/v1/reports/attachments?{range}&cursor={cursor}"),
            &tok,
        )
        .await;
    assert_eq!(page2["items"].as_array().unwrap().len(), 3);
    assert_eq!(page2["next_cursor"], Value::Null);

    let (_, unassigned) = t
        .get(
            &format!("/api/v1/reports/attachments?{range}&include_unassigned=true&limit=50"),
            &tok,
        )
        .await;
    let unassigned = unassigned["items"].as_array().unwrap();
    assert_eq!(unassigned.len(), 5);
    assert!(
        unassigned
            .iter()
            .all(|i| i["entry_id"] == entries[1].as_str())
    );
    let (_, by_project) = t
        .get(
            &format!(
                "/api/v1/reports/attachments?{range}&project_ids={}&limit=50",
                project["id"].as_str().unwrap()
            ),
            &tok,
        )
        .await;
    assert_eq!(by_project["items"].as_array().unwrap().len(), 10);

    let (s, err) = t
        .get(
            &format!("/api/v1/reports/attachments?{range}&cursor=zzz"),
            &tok,
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err["error"]["field"], "cursor");
    let (s, _) = t
        .call("GET", "/api/v1/reports/attachments", None, None)
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn split_entry_endpoint() {
    let t = TestApp::new().await;
    let tok = t.register("split@example.com", "UTC").await.access;
    let start = Utc::now() - Duration::hours(4);
    let (_, e) = t
        .post(
            "/api/v1/entries",
            &tok,
            json!({ "description": "Escribir", "notes": "n", "start_time": start, "end_time": start + Duration::hours(2) }),
        )
        .await;
    let id = e["id"].as_str().unwrap();
    let (s, _) = t
        .upload(
            id,
            &tok,
            "a.png",
            &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A],
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    let at = start + Duration::minutes(45);
    let (s, split) = t
        .post(
            &format!("/api/v1/entries/{id}/split"),
            &tok,
            json!({ "split_at": at }),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{split}");
    assert_eq!(split["first"]["id"], id);
    assert_eq!(ts(&split["first"]["end_time"]), at);
    assert_eq!(split["first"]["notes"], "n");
    assert_eq!(split["first"]["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(ts(&split["second"]["start_time"]), at);
    assert_eq!(split["second"]["description"], "Escribir");
    assert_eq!(split["second"]["notes"], "");
    let second = split["second"]["id"].as_str().unwrap();
    let (s, fetched) = t.get(&format!("/api/v1/entries/{second}"), &tok).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(ts(&fetched["end_time"]), start + Duration::hours(2));

    // Outside the interval, running timers and unknown entries are refused.
    let (s, err) = t
        .post(
            &format!("/api/v1/entries/{id}/split"),
            &tok,
            json!({ "split_at": start - Duration::minutes(1) }),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err["error"]["field"], "split_at");
    let (_, started) = t.post("/api/v1/timers/start", &tok, json!({})).await;
    let running = started["started"]["id"].as_str().unwrap();
    let (s, _) = t
        .post(
            &format!("/api/v1/entries/{running}/split"),
            &tok,
            json!({ "split_at": Utc::now() }),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let other = t.register("intruder@example.com", "UTC").await.access;
    let (s, _) = t
        .post(
            &format!("/api/v1/entries/{id}/split"),
            &other,
            json!({ "split_at": at }),
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn sync_pushed_icons_are_validated_like_rest() {
    let t = TestApp::new().await;
    let tok = t.register("syncicon@example.com", "UTC").await.access;
    let now = Utc::now();
    let push = |id: uuid::Uuid, icon: &str| {
        json!({"client_id": "desktop-icons", "changes": [{
            "change_id": uuid::Uuid::new_v4(), "entity_type": "tag", "entity_id": id,
            "updated_at": now, "payload": {
                "id": id, "name": "Lectura", "icon": icon, "updated_at": now
            }
        }]})
    };
    let bad = uuid::Uuid::new_v4();
    let (s, r) = t
        .post("/api/v1/sync/push", &tok, push(bad, "not an icon"))
        .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert_eq!(r["results"][0]["status"], "rejected", "{r}");
    let (s, r) = t
        .post("/api/v1/sync/push", &tok, push(bad, "two🎯🎯"))
        .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert_eq!(r["results"][0]["status"], "rejected", "{r}");

    let good = uuid::Uuid::new_v4();
    let (_, r) = t.post("/api/v1/sync/push", &tok, push(good, " 📚 ")).await;
    assert_eq!(r["results"][0]["status"], "applied", "{r}");
    let (_, tags) = t.get("/api/v1/tags", &tok).await;
    let tag = tags
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["id"] == good.to_string())
        .unwrap()
        .clone();
    assert_eq!(tag["icon"], "📚");
}
