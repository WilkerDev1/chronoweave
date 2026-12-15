//! Account self-service, connected devices and privacy-preserving admin.

mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use chrono::{Duration, Utc};
use common::{Session, TestApp};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tracker_core::api::DeviceKind;
use tracker_server::auth::{Device, access_token, issue_tokens};
use tracker_storage::NewUser;
use uuid::Uuid;

const PASSWORD: &str = "correct horse battery";
const FIREFOX: &str = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

/// POST with JSON and an optional `User-Agent`.
async fn post_ua(t: &TestApp, uri: &str, ua: Option<&str>, body: Value) -> (StatusCode, Value) {
    let mut b = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(ua) = ua {
        b = b.header(header::USER_AGENT, ua);
    }
    let res = t.raw(b.body(Body::from(body.to_string())).unwrap()).await;
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn login(t: &TestApp, email: &str, password: &str, ua: Option<&str>) -> (StatusCode, Value) {
    post_ua(
        t,
        "/api/v1/auth/login",
        ua,
        json!({ "email": email, "password": password }),
    )
    .await
}

async fn login_ok(t: &TestApp, email: &str, password: &str, ua: Option<&str>) -> Session {
    let (s, body) = login(t, email, password, ua).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    Session {
        access: body["access_token"].as_str().unwrap().into(),
        refresh: body["refresh_token"].as_str().unwrap().into(),
        user_id: body["user"]["id"].as_str().unwrap().into(),
    }
}

async fn refresh(t: &TestApp, token: &str) -> (StatusCode, Value) {
    post_ua(
        t,
        "/api/v1/auth/refresh",
        None,
        json!({ "refresh_token": token }),
    )
    .await
}

async fn me(t: &TestApp, token: &str) -> (StatusCode, Value) {
    t.get("/api/v1/auth/me", token).await
}

async fn patch(t: &TestApp, uri: &str, token: &str, body: Value) -> (StatusCode, Value) {
    t.call("PATCH", uri, Some(token), Some(body)).await
}

async fn delete(t: &TestApp, uri: &str, token: &str, body: Option<Value>) -> (StatusCode, Value) {
    t.call("DELETE", uri, Some(token), body).await
}

/// First account (admin on a fresh server) and a regular second account.
async fn admin_and_user(t: &TestApp) -> (Session, Session) {
    let admin = t.register("admin@example.com", "UTC").await;
    let user = t.register("bea@example.com", "UTC").await;
    (admin, user)
}

async fn new_entry(t: &TestApp, token: &str, body: Value) -> String {
    let (s, entry) = t.post("/api/v1/entries", token, body).await;
    assert_eq!(s, StatusCode::CREATED, "{entry}");
    entry["id"].as_str().unwrap().to_string()
}

// ------------------------------------------------------------- profile

#[tokio::test]
async fn profile_update_validates_and_user_exposes_account_flags() {
    let t = TestApp::new().await;
    let sess = t.register("ana@example.com", "UTC").await;
    let (_, user) = me(&t, &sess.access).await;
    assert_eq!(user["is_admin"], true, "first account on an empty server");
    assert_eq!(user["has_password"], true);
    assert_eq!(user["must_change_password"], false);
    assert_eq!(user["disabled_at"], Value::Null);
    assert!(user["last_active_at"].is_string());

    let (s, user) = patch(
        &t,
        "/api/v1/account/profile",
        &sess.access,
        json!({"display_name": "  Ana María  "}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{user}");
    assert_eq!(user["display_name"], "Ana María");
    let (_, again) = me(&t, &sess.access).await;
    assert_eq!(again["display_name"], "Ana María");

    for bad in [json!("   "), json!("x".repeat(121))] {
        let (s, err) = patch(
            &t,
            "/api/v1/account/profile",
            &sess.access,
            json!({ "display_name": bad }),
        )
        .await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
        assert_eq!(err["error"]["field"], "display_name");
    }
    let (s, _) = patch(
        &t,
        "/api/v1/account/profile",
        &sess.access,
        json!({"display_name": "x".repeat(120)}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let (s, _) = t
        .call(
            "PATCH",
            "/api/v1/account/profile",
            None,
            Some(json!({"display_name": "x"})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

// ------------------------------------------------------------ password

#[tokio::test]
async fn password_change_verifies_current_and_can_revoke_other_sessions() {
    let t = TestApp::new().await;
    let web = t.register("ana@example.com", "UTC").await;
    let phone = login_ok(&t, "ana@example.com", PASSWORD, None).await;

    let (s, err) = t
        .post(
            "/api/v1/account/password",
            &web.access,
            json!({"current_password": "wrong password!", "new_password": "brand new secret"}),
        )
        .await;
    // A form error (422), never 401: clients must not treat it as an
    // expired session.
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    assert_eq!(err["error"]["code"], "invalid_password");
    assert_eq!(err["error"]["field"], "current_password");
    assert_eq!(
        err["error"]["message"],
        "La contraseña actual no es correcta."
    );
    assert_eq!(me(&t, &web.access).await.0, StatusCode::OK);
    let (s, err) = t
        .post(
            "/api/v1/account/password",
            &web.access,
            json!({"new_password": "brand new secret"}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err["error"]["field"], "current_password");
    let (s, err) = t
        .post(
            "/api/v1/account/password",
            &web.access,
            json!({"current_password": PASSWORD, "new_password": "short"}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err["error"]["field"], "new_password");

    let (s, done) = t
        .post(
            "/api/v1/account/password",
            &web.access,
            json!({"current_password": PASSWORD, "new_password": "brand new secret", "revoke_other_sessions": true}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{done}");
    assert_eq!(done["revoked_sessions"], 1);
    assert_eq!(done["user"]["must_change_password"], false);
    // The other device is signed out at once; this one keeps working.
    assert_eq!(me(&t, &phone.access).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        refresh(&t, &phone.refresh).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(me(&t, &web.access).await.0, StatusCode::OK);
    assert_eq!(refresh(&t, &web.refresh).await.0, StatusCode::OK);
    assert_eq!(
        login(&t, "ana@example.com", PASSWORD, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    login_ok(&t, "ana@example.com", "brand new secret", None).await;

    // Without the flag, other sessions survive.
    let other = login_ok(&t, "ana@example.com", "brand new secret", None).await;
    let (s, done) = t
        .post(
            "/api/v1/account/password",
            &web.access,
            json!({"current_password": "brand new secret", "new_password": "third secret!!"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(done["revoked_sessions"], 0);
    assert_eq!(me(&t, &other.access).await.0, StatusCode::OK);
}

#[tokio::test]
async fn google_only_account_sets_password_before_unlinking() {
    let t = TestApp::new().await;
    t.register("admin@example.com", "UTC").await;
    let user = t
        .state
        .store
        .create_user(NewUser {
            email: "gina@example.com".into(),
            google_sub: Some("google-sub-1".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!user.has_password);
    let device = Device {
        name: "Chrome en Linux".into(),
        kind: DeviceKind::Web,
    };
    let tokens = issue_tokens(&t.state, user, &device, Duration::days(1))
        .await
        .unwrap();
    let tok = tokens.access_token.as_str();

    // Unlinking the only sign-in method is refused.
    let (s, err) = t
        .post("/api/v1/account/google/unlink", tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{err}");
    // A first local password needs no current password.
    let (s, done) = t
        .post(
            "/api/v1/account/password",
            tok,
            json!({"new_password": "gina's own secret"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{done}");
    assert_eq!(done["user"]["has_password"], true);
    assert_eq!(done["user"]["auth_provider"], "both");
    // Now the current password is required.
    let (s, _) = t
        .post(
            "/api/v1/account/password",
            tok,
            json!({"new_password": "another secret"}),
        )
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);

    let (s, user) = t
        .post("/api/v1/account/google/unlink", tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK, "{user}");
    assert_eq!(user["auth_provider"], "email");
    assert!(
        t.state
            .store
            .find_user_by_google_sub("google-sub-1")
            .await
            .unwrap()
            .is_none()
    );
    login_ok(&t, "gina@example.com", "gina's own secret", None).await;
}

// ------------------------------------------------------------ sessions

#[tokio::test]
async fn sessions_list_devices_and_revocation_is_immediate() {
    let t = TestApp::new().await;
    let first = t.register("ana@example.com", "UTC").await;
    let web = login_ok(&t, "ana@example.com", PASSWORD, Some(FIREFOX)).await;
    // Pair a watch.
    let (_, pair) = t
        .call(
            "POST",
            "/api/v1/auth/wear-pair/create",
            Some(&web.access),
            None,
        )
        .await;
    let (s, watch) = post_ua(
        &t,
        "/api/v1/auth/wear-pair/exchange",
        Some("okhttp/4.12.0"),
        json!({"code": pair["code"]}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{watch}");
    let watch_refresh = watch["refresh_token"].as_str().unwrap().to_string();

    let (s, list) = t.get("/api/v1/account/sessions", &web.access).await;
    assert_eq!(s, StatusCode::OK, "{list}");
    let sessions = list["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 3, "{list}");
    let current: Vec<&Value> = sessions
        .iter()
        .filter(|x| x["is_current"] == true)
        .collect();
    assert_eq!(current.len(), 1);
    assert_eq!(current[0]["device_kind"], "web");
    assert_eq!(current[0]["device_name"], "Firefox en Linux");
    let wear = sessions
        .iter()
        .find(|x| x["device_kind"] == "wear")
        .expect("wear session");
    assert_eq!(wear["device_name"], "Wear OS");
    let wear_id = wear["id"].as_str().unwrap().to_string();
    for key in ["created_at", "last_used_at", "expires_at"] {
        assert!(wear[key].is_string(), "{key}: {wear}");
    }
    // Newest first.
    let created: Vec<chrono::DateTime<Utc>> = sessions
        .iter()
        .map(|x| x["created_at"].as_str().unwrap().parse().unwrap())
        .collect();
    assert!(created.windows(2).all(|w| w[0] >= w[1]), "{list}");

    // Rotation keeps the session id; the new access token is still "current".
    let (s, rotated) = refresh(&t, &watch_refresh).await;
    assert_eq!(s, StatusCode::OK);
    let watch_access = rotated["access_token"].as_str().unwrap().to_string();
    let (_, list) = t.get("/api/v1/account/sessions", &watch_access).await;
    let sessions = list["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), 3);
    let me_now = sessions.iter().find(|x| x["is_current"] == true).unwrap();
    assert_eq!(me_now["id"].as_str().unwrap(), wear_id);

    // Revoking the watch kills its *access* token immediately.
    assert_eq!(me(&t, &watch_access).await.0, StatusCode::OK);
    let (s, _) = delete(
        &t,
        &format!("/api/v1/account/sessions/{wear_id}"),
        &web.access,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(me(&t, &watch_access).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        t.get("/api/v1/wear/snapshot", &watch_access).await.0,
        StatusCode::UNAUTHORIZED
    );
    let rotated_refresh = rotated["refresh_token"].as_str().unwrap();
    assert_eq!(
        refresh(&t, rotated_refresh).await.0,
        StatusCode::UNAUTHORIZED
    );
    // Already gone / unknown.
    let (s, _) = delete(
        &t,
        &format!("/api/v1/account/sessions/{wear_id}"),
        &web.access,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // Another user cannot revoke this user's sessions.
    let other = t.register("eve@example.com", "UTC").await;
    let (_, list) = t.get("/api/v1/account/sessions", &web.access).await;
    let victim = list["sessions"][0]["id"].as_str().unwrap().to_string();
    let (s, _) = delete(
        &t,
        &format!("/api/v1/account/sessions/{victim}"),
        &other.access,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(me(&t, &web.access).await.0, StatusCode::OK);

    // Revoke everything else.
    let (s, done) = t
        .post(
            "/api/v1/account/sessions/revoke-others",
            &web.access,
            json!({}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{done}");
    assert_eq!(done["revoked"], 1);
    assert_eq!(me(&t, &first.access).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&t, &web.access).await.0, StatusCode::OK);
    let (_, list) = t.get("/api/v1/account/sessions", &web.access).await;
    assert_eq!(list["sessions"].as_array().unwrap().len(), 1);

    // Logout ends the session (and its access token) too.
    let (s, _) = post_ua(
        &t,
        "/api/v1/auth/logout",
        None,
        json!({"refresh_token": web.refresh}),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(me(&t, &web.access).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn explicit_device_fields_and_legacy_tokens() {
    let t = TestApp::new().await;
    let sess = t.register("ana@example.com", "UTC").await;
    let (s, body) = post_ua(
        &t,
        "/api/v1/auth/login",
        Some(FIREFOX),
        json!({"email": "ana@example.com", "password": PASSWORD, "device_name": "Mi portátil", "device_kind": "desktop"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let tok = body["access_token"].as_str().unwrap();
    let (_, list) = t.get("/api/v1/account/sessions", tok).await;
    let current = list["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["is_current"] == true)
        .unwrap()
        .clone();
    assert_eq!(current["device_name"], "Mi portátil");
    assert_eq!(current["device_kind"], "desktop");

    // Tokens minted before sessions existed (no `sid`) keep working and are
    // never "current", but cannot revoke "the other" sessions (they cannot
    // tell which one is theirs): 409 instead of signing everything out.
    let uid: Uuid = sess.user_id.parse().unwrap();
    let legacy = access_token(&t.state, uid, None).unwrap();
    assert_eq!(me(&t, &legacy).await.0, StatusCode::OK);
    let (_, list) = t.get("/api/v1/account/sessions", &legacy).await;
    assert!(
        list["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|x| x["is_current"] == false)
    );
    let (s, err) = t
        .post("/api/v1/account/sessions/revoke-others", &legacy, json!({}))
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{err}");
    assert_eq!(
        err["error"]["message"],
        "Vuelve a iniciar sesión para gestionar dispositivos."
    );
    assert_eq!(me(&t, tok).await.0, StatusCode::OK);
    assert_eq!(me(&t, &sess.access).await.0, StatusCode::OK);
}

// ------------------------------------------------------- self-deletion

#[tokio::test]
async fn self_delete_requires_confirmation_and_cascades() {
    let t = TestApp::new().await;
    let (admin, bea) = admin_and_user(&t).await;
    let start = Utc::now() - Duration::hours(3);
    let (_, project) = t
        .post(
            "/api/v1/projects",
            &bea.access,
            json!({"name": "Bea's project"}),
        )
        .await;
    let entry = new_entry(
        &t,
        &bea.access,
        json!({"description": "bea notes", "project_id": project["id"], "start_time": start, "end_time": start + Duration::hours(1)}),
    )
    .await;
    let shared = b"shared bytes, identical for both users";
    let unique = b"only bea has these bytes in storage";
    assert_eq!(
        t.upload(&entry, &bea.access, "a.txt", shared).await.0,
        StatusCode::CREATED
    );
    assert_eq!(
        t.upload(&entry, &bea.access, "b.txt", unique).await.0,
        StatusCode::CREATED
    );
    let admin_entry = new_entry(
        &t,
        &admin.access,
        json!({"description": "admin", "start_time": start, "end_time": start + Duration::hours(1)}),
    )
    .await;
    let (_, admin_att) = t
        .upload(&admin_entry, &admin.access, "same.txt", shared)
        .await;
    let (_, overview) = t.get("/api/v1/admin/overview", &admin.access).await;
    assert_eq!(
        overview["total_storage_bytes"],
        (shared.len() + unique.len()) as i64
    );

    let (s, err) = delete(
        &t,
        "/api/v1/account",
        &bea.access,
        Some(json!({"confirm_email": "someone@example.com", "current_password": PASSWORD})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{err}");
    let (s, _) = delete(
        &t,
        "/api/v1/account",
        &bea.access,
        Some(json!({"confirm_email": "bea@example.com", "current_password": "nope nope nope"})),
    )
    .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    let (s, err) = delete(
        &t,
        "/api/v1/account",
        &bea.access,
        Some(json!({"confirm_email": " BEA@example.com ", "current_password": PASSWORD})),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{err}");

    // The account and its tokens are gone.
    assert_eq!(me(&t, &bea.access).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(refresh(&t, &bea.refresh).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        login(&t, "bea@example.com", PASSWORD, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    // Unreferenced blobs are dropped; the shared one survives for the admin.
    let (_, overview) = t.get("/api/v1/admin/overview", &admin.access).await;
    assert_eq!(overview["total_users"], 1);
    assert_eq!(overview["total_storage_bytes"], shared.len() as i64);
    let (s, _) = t
        .get(
            &format!(
                "/api/v1/attachments/{}/content",
                admin_att["id"].as_str().unwrap()
            ),
            &admin.access,
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    // The email can be registered again from scratch.
    let again = t.register("bea@example.com", "UTC").await;
    let (_, entries) = t.get("/api/v1/entries", &again.access).await;
    assert!(entries.as_array().unwrap().is_empty(), "{entries}");
}

// ---------------------------------------------------------------- admin

#[tokio::test]
async fn admin_routes_reject_non_admins() {
    let t = TestApp::new().await;
    let (admin, user) = admin_and_user(&t).await;
    let (_, me_user) = me(&t, &user.access).await;
    assert_eq!(me_user["is_admin"], false);
    let target = admin.user_id.clone();
    let calls: Vec<(&str, String, Option<Value>)> = vec![
        ("GET", "/api/v1/admin/overview".into(), None),
        ("GET", "/api/v1/admin/users".into(), None),
        (
            "PATCH",
            "/api/v1/admin/config".into(),
            Some(json!({"registration_open": false})),
        ),
        (
            "PATCH",
            format!("/api/v1/admin/users/{target}"),
            Some(json!({"disabled": true})),
        ),
        (
            "POST",
            format!("/api/v1/admin/users/{target}/reset-password"),
            Some(json!({})),
        ),
        ("DELETE", format!("/api/v1/admin/users/{target}"), None),
    ];
    for (method, uri, body) in calls {
        let (s, err) = t.call(method, &uri, Some(&user.access), body.clone()).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{method} {uri}: {err}");
        assert_eq!(err["error"]["code"], "forbidden");
        let (s, _) = t.call(method, &uri, None, body).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{method} {uri}");
    }
    // Nothing changed.
    assert_eq!(me(&t, &admin.access).await.0, StatusCode::OK);
    let (_, providers) = t.call("GET", "/api/v1/auth/providers", None, None).await;
    assert_eq!(providers["registration_open"], true);
}

#[tokio::test]
async fn admin_overview_and_user_list_never_leak_content() {
    let t = TestApp::new().await;
    let (admin, bea) = admin_and_user(&t).await;
    let tok = bea.access.as_str();
    let (_, project) = t
        .post(
            "/api/v1/projects",
            tok,
            json!({"name": "SECRET-PROJECT-NAME"}),
        )
        .await;
    let (_, task) = t
        .post(
            "/api/v1/tasks",
            tok,
            json!({"name": "SECRET-TASK-NAME", "project_id": project["id"]}),
        )
        .await;
    let (_, tag) = t
        .post("/api/v1/tags", tok, json!({"name": "SECRET-TAG-NAME"}))
        .await;
    let (s, _) = t
        .post(
            "/api/v1/goals",
            tok,
            json!({"name": "SECRET-GOAL-NAME", "target_seconds": 3600, "period": "daily"}),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED);
    let start = Utc::now() - Duration::hours(5);
    let entry = new_entry(
        &t,
        tok,
        json!({
            "description": "SECRET-DESCRIPTION",
            "notes": "SECRET-NOTES",
            "project_id": project["id"],
            "task_id": task["id"],
            "tag_ids": [tag["id"]],
            "start_time": start,
            "end_time": start + Duration::hours(1)
        }),
    )
    .await;
    new_entry(
        &t,
        tok,
        json!({"description": "SECRET-DESCRIPTION-2", "start_time": start + Duration::hours(2), "end_time": start + Duration::hours(3)}),
    )
    .await;
    let content = b"SECRET-ATTACHMENT-CONTENT";
    let (s, _) = t.upload(&entry, tok, "SECRET-FILENAME.txt", content).await;
    assert_eq!(s, StatusCode::CREATED);

    let (s, overview) = t.get("/api/v1/admin/overview", &admin.access).await;
    assert_eq!(s, StatusCode::OK, "{overview}");
    assert_eq!(
        overview,
        json!({
            "registration_open": true,
            "total_users": 2,
            "active_users": 2,
            "disabled_users": 0,
            "total_storage_bytes": content.len()
        })
    );
    let (s, list) = t.get("/api/v1/admin/users", &admin.access).await;
    assert_eq!(s, StatusCode::OK, "{list}");
    let users = list["users"].as_array().unwrap();
    assert_eq!(users.len(), 2);
    let allowed = [
        "id",
        "email",
        "display_name",
        "auth_provider",
        "is_admin",
        "has_password",
        "must_change_password",
        "disabled_at",
        "created_at",
        "last_active_at",
        "entry_count",
        "attachment_count",
        "storage_bytes",
        "active_session_count",
    ];
    for u in users {
        let keys: Vec<&String> = u.as_object().unwrap().keys().collect();
        assert_eq!(keys.len(), allowed.len(), "{u}");
        assert!(keys.iter().all(|k| allowed.contains(&k.as_str())), "{u}");
    }
    let b = users
        .iter()
        .find(|u| u["email"] == "bea@example.com")
        .unwrap();
    assert_eq!(b["entry_count"], 2);
    assert_eq!(b["attachment_count"], 1);
    assert_eq!(b["storage_bytes"], content.len());
    assert_eq!(b["active_session_count"], 1);
    assert_eq!(b["is_admin"], false);
    assert_eq!(b["has_password"], true);
    assert!(b["last_active_at"].is_string());
    let a = users
        .iter()
        .find(|u| u["email"] == "admin@example.com")
        .unwrap();
    assert_eq!(a["is_admin"], true);
    assert_eq!(a["entry_count"], 0);

    // Hard privacy invariant: nothing of Bea's content appears anywhere.
    let everything = format!("{overview}{list}");
    assert!(!everything.contains("SECRET"), "{everything}");
    // Single-user summary (returned by PATCH) obeys it too.
    let (s, one) = patch(
        &t,
        &format!("/api/v1/admin/users/{}", bea.user_id),
        &admin.access,
        json!({}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert!(!one.to_string().contains("SECRET"), "{one}");
    assert_eq!(one["entry_count"], 2);
}

#[tokio::test]
async fn closing_registration_blocks_new_accounts() {
    let t = TestApp::new().await;
    let (admin, _) = admin_and_user(&t).await;
    let (s, cfg) = patch(
        &t,
        "/api/v1/admin/config",
        &admin.access,
        json!({"registration_open": false}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{cfg}");
    assert_eq!(cfg, json!({"registration_open": false}));
    let (_, providers) = t.call("GET", "/api/v1/auth/providers", None, None).await;
    assert_eq!(providers["registration_open"], false);
    let (s, err) = post_ua(
        &t,
        "/api/v1/auth/register",
        None,
        json!({"email": "late@example.com", "password": PASSWORD}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{err}");
    assert_eq!(err["error"]["code"], "registration_closed");
    assert_eq!(
        err["error"]["message"],
        "El registro de nuevas cuentas está cerrado en este servidor."
    );
    // Existing accounts still sign in.
    login_ok(&t, "bea@example.com", PASSWORD, None).await;
    let (_, overview) = t.get("/api/v1/admin/overview", &admin.access).await;
    assert_eq!(overview["registration_open"], false);
    assert_eq!(overview["total_users"], 2);

    let (s, _) = patch(
        &t,
        "/api/v1/admin/config",
        &admin.access,
        json!({"registration_open": true}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    t.register("late@example.com", "UTC").await;
}

#[tokio::test]
async fn disabling_a_user_revokes_access_immediately() {
    let t = TestApp::new().await;
    let (admin, bea) = admin_and_user(&t).await;
    assert_eq!(me(&t, &bea.access).await.0, StatusCode::OK);
    let uri = format!("/api/v1/admin/users/{}", bea.user_id);
    let (s, summary) = patch(&t, &uri, &admin.access, json!({"disabled": true})).await;
    assert_eq!(s, StatusCode::OK, "{summary}");
    assert!(summary["disabled_at"].is_string());
    assert_eq!(summary["active_session_count"], 0);

    // The still-unexpired access token is refused at once.
    let (s, err) = me(&t, &bea.access).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(err["error"]["code"], "account_disabled");
    assert_eq!(err["error"]["message"], "Esta cuenta está desactivada.");
    assert_eq!(
        t.get("/api/v1/entries", &bea.access).await.0,
        StatusCode::FORBIDDEN
    );
    let (s, err) = refresh(&t, &bea.refresh).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{err}");
    assert_eq!(err["error"]["code"], "account_disabled");
    let (s, err) = login(&t, "bea@example.com", PASSWORD, None).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(err["error"]["code"], "account_disabled");
    // A wrong password reveals nothing.
    assert_eq!(
        login(&t, "bea@example.com", "wrong password", None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (_, overview) = t.get("/api/v1/admin/overview", &admin.access).await;
    assert_eq!(overview["active_users"], 1);
    assert_eq!(overview["disabled_users"], 1);

    let (s, summary) = patch(&t, &uri, &admin.access, json!({"disabled": false})).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(summary["disabled_at"], Value::Null);
    let back = login_ok(&t, "bea@example.com", PASSWORD, None).await;
    assert_eq!(me(&t, &back.access).await.0, StatusCode::OK);

    // Unknown user.
    let (s, _) = patch(
        &t,
        &format!("/api/v1/admin/users/{}", Uuid::new_v4()),
        &admin.access,
        json!({"disabled": true}),
    )
    .await;
    assert_eq!(s, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn admin_password_reset_forces_a_change() {
    let t = TestApp::new().await;
    let (admin, bea) = admin_and_user(&t).await;
    let phone = login_ok(&t, "bea@example.com", PASSWORD, None).await;
    let uri = format!("/api/v1/admin/users/{}/reset-password", bea.user_id);

    let (s, err) = t
        .post(&uri, &admin.access, json!({"new_password": "short"}))
        .await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(err["error"]["field"], "new_password");
    let (s, _) = t
        .post(
            &format!("/api/v1/admin/users/{}/reset-password", admin.user_id),
            &admin.access,
            json!({}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, _) = t
        .post(
            &format!("/api/v1/admin/users/{}/reset-password", Uuid::new_v4()),
            &admin.access,
            json!({}),
        )
        .await;
    assert_eq!(s, StatusCode::NOT_FOUND);

    // No body at all: a password is generated.
    let (s, reset) = t.call("POST", &uri, Some(&admin.access), None).await;
    assert_eq!(s, StatusCode::OK, "{reset}");
    assert_eq!(reset["user_id"], bea.user_id.as_str());
    assert_eq!(reset["revoked_sessions"], 2);
    let temp = reset["temporary_password"].as_str().unwrap().to_string();
    assert_eq!(temp.chars().count(), 16);
    assert!(temp.chars().all(|c| c.is_ascii_alphanumeric()));
    // Every session ended, the old password no longer works.
    assert_eq!(me(&t, &bea.access).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(me(&t, &phone.access).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        login(&t, "bea@example.com", PASSWORD, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (s, body) = login(&t, "bea@example.com", &temp, None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(body["user"]["must_change_password"], true);
    let tok = body["access_token"].as_str().unwrap();
    let refresh_tok = body["refresh_token"].as_str().unwrap().to_string();

    // Until the temporary password is changed, only the account essentials
    // work: everything else is 403 `password_change_required`.
    for (method, uri) in [
        ("GET", "/api/v1/catalog"),
        ("GET", "/api/v1/entries"),
        ("GET", "/api/v1/timers"),
        ("GET", "/api/v1/goals"),
        ("GET", "/api/v1/settings"),
        ("GET", "/api/v1/backup"),
        ("GET", "/api/v1/wear/snapshot"),
        ("GET", "/api/v1/events"),
        ("GET", "/api/v1/reports/analytics"),
        ("POST", "/api/v1/sync/pull"),
        ("POST", "/api/v1/auth/wear-pair/create"),
        ("POST", "/api/v1/account/google/unlink"),
        ("PATCH", "/api/v1/account/profile"),
        ("DELETE", "/api/v1/account"),
    ] {
        let body = (method != "GET").then(|| json!({}));
        let (s, err) = t.call(method, uri, Some(tok), body).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{method} {uri}: {err}");
        assert_eq!(err["error"]["code"], "password_change_required", "{uri}");
        assert_eq!(
            err["error"]["message"],
            "Debes cambiar tu contraseña temporal antes de continuar."
        );
    }
    let (s, user) = me(&t, tok).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(user["must_change_password"], true);
    let (s, list) = t.get("/api/v1/account/sessions", tok).await;
    assert_eq!(s, StatusCode::OK, "{list}");
    let (s, _) = refresh(&t, &refresh_tok).await;
    assert_eq!(s, StatusCode::OK, "refresh stays available");
    let (s, _) = t
        .post("/api/v1/account/sessions/revoke-others", tok, json!({}))
        .await;
    assert_eq!(s, StatusCode::OK);
    let (_, list) = t.get("/api/v1/admin/users", &admin.access).await;
    let b = list["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["id"] == bea.user_id.as_str())
        .unwrap()
        .clone();
    assert_eq!(b["must_change_password"], true);

    let (s, done) = t
        .post(
            "/api/v1/account/password",
            tok,
            json!({"current_password": temp, "new_password": "bea chose this one"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{done}");
    assert_eq!(done["user"]["must_change_password"], false);
    // The same token now works everywhere.
    assert_eq!(t.get("/api/v1/catalog", tok).await.0, StatusCode::OK);
    login_ok(&t, "bea@example.com", "bea chose this one", None).await;

    // An explicit password is accepted as is.
    let (s, reset) = t
        .post(
            &uri,
            &admin.access,
            json!({"new_password": "chosen by admin"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(reset["temporary_password"], "chosen by admin");
    login_ok(&t, "bea@example.com", "chosen by admin", None).await;
}

#[tokio::test]
async fn last_admin_cannot_lock_the_server_out() {
    let t = TestApp::new().await;
    let (admin, bea) = admin_and_user(&t).await;
    let self_uri = format!("/api/v1/admin/users/{}", admin.user_id);
    for body in [json!({"is_admin": false}), json!({"disabled": true})] {
        let (s, err) = patch(&t, &self_uri, &admin.access, body).await;
        assert_eq!(s, StatusCode::CONFLICT, "{err}");
    }
    let (s, _) = delete(&t, &self_uri, &admin.access, None).await;
    assert_eq!(s, StatusCode::CONFLICT);
    // Self-service deletion would leave other users without an admin.
    let (s, err) = delete(
        &t,
        "/api/v1/account",
        &admin.access,
        Some(json!({"confirm_email": "admin@example.com", "current_password": PASSWORD})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{err}");
    assert_eq!(me(&t, &admin.access).await.0, StatusCode::OK);

    // With a second admin, the first may step down.
    let bea_uri = format!("/api/v1/admin/users/{}", bea.user_id);
    let (s, promoted) = patch(&t, &bea_uri, &admin.access, json!({"is_admin": true})).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(promoted["is_admin"], true);
    let (s, _) = t.get("/api/v1/admin/overview", &bea.access).await;
    assert_eq!(s, StatusCode::OK, "promotion applies to existing tokens");
    let (s, demoted) = patch(&t, &self_uri, &bea.access, json!({"is_admin": false})).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(demoted["is_admin"], false);
    // The demoted admin loses access immediately.
    assert_eq!(
        t.get("/api/v1/admin/overview", &admin.access).await.0,
        StatusCode::FORBIDDEN
    );
    // Bea is now the only admin and cannot demote herself.
    let (s, _) = patch(&t, &bea_uri, &bea.access, json!({"is_admin": false})).await;
    assert_eq!(s, StatusCode::CONFLICT);
}

#[tokio::test]
async fn admin_deletes_a_user_and_their_data() {
    let t = TestApp::new().await;
    let (admin, bea) = admin_and_user(&t).await;
    let start = Utc::now() - Duration::hours(2);
    let entry = new_entry(
        &t,
        &bea.access,
        json!({"description": "x", "start_time": start, "end_time": start + Duration::hours(1)}),
    )
    .await;
    t.upload(&entry, &bea.access, "f.txt", b"bea's private file bytes")
        .await;
    let uri = format!("/api/v1/admin/users/{}", bea.user_id);
    let (s, _) = delete(&t, &uri, &admin.access, None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(me(&t, &bea.access).await.0, StatusCode::UNAUTHORIZED);
    let (_, list) = t.get("/api/v1/admin/users", &admin.access).await;
    assert_eq!(list["users"].as_array().unwrap().len(), 1);
    let (_, overview) = t.get("/api/v1/admin/overview", &admin.access).await;
    assert_eq!(overview["total_storage_bytes"], 0);
    let (s, _) = delete(&t, &uri, &admin.access, None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    // A sole admin with no other users may delete their own account.
    let (s, err) = delete(
        &t,
        "/api/v1/account",
        &admin.access,
        Some(json!({"confirm_email": "admin@example.com", "current_password": PASSWORD})),
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{err}");
}

// ------------------------------------------------------------ bootstrap

#[tokio::test]
async fn admin_email_never_grants_admin_at_sign_up() {
    let t = TestApp::with_config(|c| c.admin_email = Some("boss@example.com".into())).await;
    // With an admin email configured, the first account is not promoted.
    let first = t.register("first@example.com", "UTC").await;
    assert_eq!(me(&t, &first.access).await.1["is_admin"], false);
    // Registering the configured (unverified) email grants nothing.
    let (s, body) = post_ua(
        &t,
        "/api/v1/auth/register",
        None,
        json!({"email": "Boss@Example.com", "password": PASSWORD}),
    )
    .await;
    assert_eq!(s, StatusCode::CREATED, "{body}");
    assert_eq!(body["user"]["is_admin"], false);
    let boss = body["access_token"].as_str().unwrap().to_string();
    assert_eq!(
        t.get("/api/v1/admin/overview", &boss).await.0,
        StatusCode::FORBIDDEN
    );
    // Nor does signing in with it.
    let sess = login_ok(&t, "boss@example.com", PASSWORD, None).await;
    assert_eq!(me(&t, &sess.access).await.1["is_admin"], false);

    // The configured email does not bypass closed registration either.
    let t_closed =
        TestApp::with_config(|c| c.admin_email = Some("late-boss@example.com".into())).await;
    t_closed.register("someone@example.com", "UTC").await;
    t_closed
        .state
        .store
        .set_registration_open(false)
        .await
        .unwrap();
    let (s, err) = post_ua(
        &t_closed,
        "/api/v1/auth/register",
        None,
        json!({"email": "late-boss@example.com", "password": PASSWORD}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{err}");
    assert_eq!(err["error"]["code"], "registration_closed");

    // Startup promotes the existing account.
    assert!(tracker_server::bootstrap_admin(&t.state).await.unwrap());
    assert_eq!(me(&t, &boss).await.1["is_admin"], true);
    assert_eq!(
        t.get("/api/v1/admin/overview", &boss).await.0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn startup_promotes_the_configured_admin_email() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("tracker.db");
    {
        let t = TestApp::with_config(|c| c.db_path = db.clone()).await;
        t.register("owner@example.com", "UTC").await;
        t.register("ops@example.com", "UTC").await;
        t.state.store.close().await;
    }
    let t = TestApp::with_config(|c| {
        c.db_path = db.clone();
        c.admin_email = Some("OPS@example.com".into());
    })
    .await;
    // Login alone never promotes…
    let sess = login_ok(&t, "ops@example.com", PASSWORD, None).await;
    assert_eq!(me(&t, &sess.access).await.1["is_admin"], false);
    // …the startup bootstrap does (case-insensitively).
    assert!(tracker_server::bootstrap_admin(&t.state).await.unwrap());
    let (_, user) = me(&t, &sess.access).await;
    assert_eq!(user["is_admin"], true);
    let (s, _) = t.get("/api/v1/admin/users", &sess.access).await;
    assert_eq!(s, StatusCode::OK);
    // Without a matching account, nothing happens.
    let none = TestApp::with_config(|c| c.admin_email = Some("ghost@example.com".into())).await;
    assert!(!tracker_server::bootstrap_admin(&none.state).await.unwrap());
}

#[tokio::test]
async fn registration_is_rechecked_atomically_at_creation() {
    let t = TestApp::new().await;
    let admin = t.register("admin@example.com", "UTC").await;
    assert_eq!(me(&t, &admin.access).await.1["is_admin"], true);
    // Registration closes after the pre-check (e.g. during password
    // hashing): the creating transaction still refuses.
    t.state.store.set_registration_open(false).await.unwrap();
    let err = t
        .state
        .store
        .create_user(NewUser {
            email: "racer@example.com".into(),
            require_open_registration: true,
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert!(
        matches!(err, tracker_storage::StorageError::RegistrationClosed),
        "{err:?}"
    );
    // Internal creation (no policy) is unaffected.
    t.state
        .store
        .create_user(NewUser {
            email: "internal@example.com".into(),
            ..Default::default()
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn sse_stream_ends_when_the_session_is_revoked() {
    let t = TestApp::with_config(|c| {
        c.events_session_check = std::time::Duration::from_millis(50);
    })
    .await;
    let sess = t.register("ana@example.com", "UTC").await;
    let other = login_ok(&t, "ana@example.com", PASSWORD, None).await;
    let res = t
        .raw(
            Request::builder()
                .uri(format!("/api/v1/events?token={}", other.access))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(res.status(), StatusCode::OK);
    let mut body = res.into_body();
    // First frame: `ready`.
    let first = tokio::time::timeout(std::time::Duration::from_secs(5), body.frame())
        .await
        .expect("ready event")
        .unwrap()
        .unwrap();
    let text = String::from_utf8_lossy(first.data_ref().unwrap()).to_string();
    assert!(text.contains("event: ready"), "{text}");
    // Still open while the session is valid.
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(200), body.frame())
            .await
            .is_err(),
        "stream stays open"
    );
    // Revoke that device from the other session: the stream ends.
    let (_, list) = t.get("/api/v1/account/sessions", &sess.access).await;
    let victim = list["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["is_current"] == false)
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (s, _) = delete(
        &t,
        &format!("/api/v1/account/sessions/{victim}"),
        &sess.access,
        None,
    )
    .await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let rest = tokio::time::timeout(std::time::Duration::from_secs(5), body.collect())
        .await
        .expect("stream ends after revocation");
    assert!(rest.is_ok());
}
