//! Google sign-in against a local mock of Google's token + tokeninfo endpoints.

mod common;

use axum::body::Body;
use axum::extract::Query;
use axum::http::{Request, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use common::TestApp;
use serde_json::{Value, json};
use std::collections::HashMap;
use tracker_server::GoogleConfig;

async fn tokeninfo(Query(q): Query<HashMap<String, String>>) -> (StatusCode, Json<Value>) {
    let exp = (Utc::now().timestamp() + 600).to_string();
    let claims = |sub: &str, email: &str, verified: &str, aud: &str| {
        json!({"aud": aud, "iss": "https://accounts.google.com", "sub": sub, "email": email,
               "email_verified": verified, "exp": exp, "name": "Gina", "picture": "https://example.com/p.png"})
    };
    match q.get("id_token").map(String::as_str) {
        Some("good") => (
            StatusCode::OK,
            Json(claims("g-123", "gina@example.com", "true", "test-client")),
        ),
        Some("link") => (
            StatusCode::OK,
            Json(claims("g-456", "ana@example.com", "true", "test-client")),
        ),
        Some("unverified") => (
            StatusCode::OK,
            Json(claims("g-789", "x@example.com", "false", "test-client")),
        ),
        Some("wrong-aud") => (
            StatusCode::OK,
            Json(claims("g-1", "y@example.com", "true", "someone-else")),
        ),
        _ => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "invalid_token"})),
        ),
    }
}

async fn token_endpoint(body: String) -> (StatusCode, Json<Value>) {
    let ok = body.contains("code_verifier=") && body.contains("client_secret=shh");
    if ok && body.contains("code=valid-code") {
        (
            StatusCode::OK,
            Json(json!({"id_token": "good", "access_token": "ya29"})),
        )
    } else if ok && body.contains("code=link-code") {
        (
            StatusCode::OK,
            Json(json!({"id_token": "link", "access_token": "ya29"})),
        )
    } else {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "invalid_grant"})),
        )
    }
}

async fn mock_google() -> String {
    let app = Router::new()
        .route("/tokeninfo", get(tokeninfo))
        .route("/token", post(token_endpoint));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn google_id_token_and_pkce_code_flow() {
    let base = mock_google().await;
    let b = base.clone();
    let t = TestApp::with_config(move |c| {
        c.google = Some(GoogleConfig {
            client_id: "test-client".into(),
            client_secret: Some("shh".into()),
            redirect_uri: Some("http://localhost:4311/api/v1/auth/google/callback".into()),
        });
        c.google_tokeninfo_url = format!("{b}/tokeninfo");
        c.google_token_url = format!("{b}/token");
    })
    .await;

    let (_, providers) = t.call("GET", "/api/v1/auth/providers", None, None).await;
    assert_eq!(providers["google"], true);
    assert_eq!(providers["google_client_id"], "test-client");

    // Native ID-token exchange creates a Google account.
    let (s, tokens) = t
        .call(
            "POST",
            "/api/v1/auth/google/id-token",
            None,
            Some(json!({"id_token": "good"})),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{tokens}");
    assert_eq!(tokens["user"]["auth_provider"], "google");
    assert_eq!(tokens["user"]["email"], "gina@example.com");
    let gina = tokens["user"]["id"].clone();
    // Same sub → same account.
    let (_, again) = t
        .call(
            "POST",
            "/api/v1/auth/google/id-token",
            None,
            Some(json!({"id_token": "good"})),
        )
        .await;
    assert_eq!(again["user"]["id"], gina);

    for bad in ["unverified", "wrong-aud", "garbage"] {
        let (s, _) = t
            .call(
                "POST",
                "/api/v1/auth/google/id-token",
                None,
                Some(json!({"id_token": bad})),
            )
            .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{bad}");
    }

    // A Google identity never silently takes over an existing password
    // account (pre-hijacking): 409 until the owner links it while signed in.
    let ana = t.register("ana@example.com", "UTC").await;
    let (s, body) = t
        .call(
            "POST",
            "/api/v1/auth/google/id-token",
            None,
            Some(json!({"id_token": "link"})),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT, "{body}");
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap()
            .contains("sign in with password first"),
        "{body}"
    );
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/google/link",
            None,
            Some(json!({"id_token": "link"})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "linking requires a session");
    // Gina's Google identity cannot be linked onto Ana's account.
    let (s, _) = t
        .post(
            "/api/v1/auth/google/link",
            &ana.access,
            json!({"id_token": "good"}),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    let (s, user) = t
        .post(
            "/api/v1/auth/google/link",
            &ana.access,
            json!({"id_token": "link"}),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{user}");
    assert_eq!(user["auth_provider"], "both");
    let (_, linked) = t
        .call(
            "POST",
            "/api/v1/auth/google/id-token",
            None,
            Some(json!({"id_token": "link"})),
        )
        .await;
    assert_eq!(linked["user"]["id"], ana.user_id);
    assert_eq!(linked["user"]["auth_provider"], "both");

    // Browser flow: start → Google (mock) → callback → SPA with fragment tokens.
    let res = t
        .raw(
            Request::builder()
                .uri("/api/v1/auth/google/start?redirect_to=/reports")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert!(res.status().is_redirection());
    let location = res.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .to_string();
    let url = reqwest::Url::parse(&location).unwrap();
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(params["code_challenge_method"], "S256");
    assert_eq!(params["client_id"], "test-client");
    assert!(params["code_challenge"].len() >= 43);
    let state = params["state"].clone();
    let cookie = state_cookie(&res);
    assert_eq!(cookie, format!("cw_oauth_state={state}"));
    let set_cookie = res.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("SameSite=Lax"));

    // Login CSRF: a callback without (or with another) state cookie fails
    // and does not consume the state.
    for c in [None, Some("cw_oauth_state=someone-else".to_string())] {
        let res = callback(&t, "valid-code", &state, c.as_deref()).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }
    let res = callback(&t, "bad", &state, Some(&cookie)).await;
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "bad code");
    // State is single use, so start again.
    let res = t
        .raw(
            Request::builder()
                .uri("/api/v1/auth/google/start?redirect_to=//evil.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    let location = res.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .to_string();
    let state: String = reqwest::Url::parse(&location)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "state")
        .map(|(_, v)| v.into_owned())
        .unwrap();
    let cookie = state_cookie(&res);
    let res = callback(&t, "valid-code", &state, Some(&cookie)).await;
    assert!(res.status().is_redirection(), "{:?}", res.status());
    let target = res.headers()[header::LOCATION].to_str().unwrap();
    assert!(
        target.starts_with("/#access_token="),
        "open redirect blocked: {target}"
    );
    assert!(target.contains("refresh_token="));
    // The state cookie is cleared after use.
    assert!(
        res.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    let res = callback(&t, "valid-code", &state, Some(&cookie)).await;
    assert_eq!(
        res.status(),
        StatusCode::UNAUTHORIZED,
        "state replay rejected"
    );

    // Hostile redirect targets never break the Location header.
    for target in ["/a%0d%0aSet-Cookie:x", "/a#frag", "/%E2%80%A8"] {
        let res = t
            .raw(
                Request::builder()
                    .uri(format!("/api/v1/auth/google/start?redirect_to={target}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert!(res.status().is_redirection(), "{target}");
    }
}

fn state_cookie(res: &axum::http::Response<Body>) -> String {
    res.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

async fn callback(
    t: &TestApp,
    code: &str,
    state: &str,
    cookie: Option<&str>,
) -> axum::http::Response<Body> {
    let mut b = Request::builder().uri(format!(
        "/api/v1/auth/google/callback?code={code}&state={state}"
    ));
    if let Some(c) = cookie {
        b = b.header(header::COOKIE, c);
    }
    t.raw(b.body(Body::empty()).unwrap()).await
}

#[tokio::test]
async fn google_endpoints_report_not_configured() {
    let t = TestApp::new().await;
    let (s, body) = t
        .call(
            "POST",
            "/api/v1/auth/google/id-token",
            None,
            Some(json!({"id_token": "x"})),
        )
        .await;
    assert_eq!(s, StatusCode::NOT_IMPLEMENTED);
    assert_eq!(body["error"]["code"], "not_configured");
    let (s, _) = t.call("GET", "/api/v1/auth/google/start", None, None).await;
    assert_eq!(s, StatusCode::NOT_IMPLEMENTED);
}

#[tokio::test]
async fn google_sign_up_respects_registration_and_disabled_accounts() {
    let base = mock_google().await;
    let b = base.clone();
    let t = TestApp::with_config(move |c| {
        c.google = Some(GoogleConfig {
            client_id: "test-client".into(),
            client_secret: None,
            redirect_uri: None,
        });
        c.google_tokeninfo_url = format!("{b}/tokeninfo");
    })
    .await;
    let admin = t.register("admin@example.com", "UTC").await;
    let (s, _) = t
        .call(
            "PATCH",
            "/api/v1/admin/config",
            Some(&admin.access),
            Some(json!({"registration_open": false})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    // No account for this Google identity and sign-ups are closed.
    async fn sign_in(t: &TestApp) -> (StatusCode, Value) {
        t.call(
            "POST",
            "/api/v1/auth/google/id-token",
            None,
            Some(json!({"id_token": "good", "device_kind": "android", "device_name": "Pixel 8"})),
        )
        .await
    }
    let (s, err) = sign_in(&t).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{err}");
    assert_eq!(err["error"]["code"], "registration_closed");

    t.call(
        "PATCH",
        "/api/v1/admin/config",
        Some(&admin.access),
        Some(json!({"registration_open": true})),
    )
    .await;
    let (s, body) = sign_in(&t).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["is_admin"], false);
    assert_eq!(body["user"]["has_password"], false);
    let gina = body["access_token"].as_str().unwrap().to_string();
    let (_, list) = t.get("/api/v1/account/sessions", &gina).await;
    assert_eq!(list["sessions"][0]["device_kind"], "android");
    assert_eq!(list["sessions"][0]["device_name"], "Pixel 8");
    assert_eq!(list["sessions"][0]["is_current"], true);

    // Existing accounts sign in even while closed, unless disabled.
    let uid = body["user"]["id"].as_str().unwrap().to_string();
    let (s, _) = t
        .call(
            "PATCH",
            &format!("/api/v1/admin/users/{uid}"),
            Some(&admin.access),
            Some(json!({"disabled": true})),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    let (s, err) = sign_in(&t).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    assert_eq!(err["error"]["code"], "account_disabled");
}

/// Test app wired to the Google mock (code flow enabled).
async fn google_app() -> TestApp {
    let base = mock_google().await;
    TestApp::with_config(move |c| {
        c.google = Some(GoogleConfig {
            client_id: "test-client".into(),
            client_secret: Some("shh".into()),
            redirect_uri: Some("http://localhost:4311/api/v1/auth/google/callback".into()),
        });
        c.google_tokeninfo_url = format!("{base}/tokeninfo");
        c.google_token_url = format!("{base}/token");
    })
    .await
}

/// `POST /account/google/link/start` → `(state, cookie)`.
async fn link_start(t: &TestApp, token: &str) -> (String, String) {
    let res = t
        .raw(
            Request::builder()
                .method("POST")
                .uri("/api/v1/account/google/link/start")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(res.status(), StatusCode::OK);
    let cookie = state_cookie(&res);
    let bytes = http_body_util::BodyExt::collect(res.into_body())
        .await
        .unwrap()
        .to_bytes();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    let url = reqwest::Url::parse(body["authorize_url"].as_str().unwrap()).unwrap();
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(params["code_challenge_method"], "S256");
    let state = params["state"].clone();
    assert_eq!(cookie, format!("cw_oauth_state={state}"));
    (state, cookie)
}

fn location(res: &axum::http::Response<Body>) -> String {
    res.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn browser_link_flow_links_without_signing_in() {
    let t = google_app().await;
    let ana = t.register("ana@example.com", "UTC").await;
    let bob = t.register("bob@example.com", "UTC").await;

    // Requires a session.
    let (s, _) = t
        .call("POST", "/api/v1/account/google/link/start", None, None)
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);

    // Success: back to the account page, no tokens, state cookie cleared.
    let (state, cookie) = link_start(&t, &ana.access).await;
    let res = callback(&t, "link-code", &state, Some(&cookie)).await;
    assert!(res.status().is_redirection(), "{:?}", res.status());
    assert_eq!(location(&res), "/#/cuenta?google_linked=1");
    assert!(
        res.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
    let (_, me) = t.get("/api/v1/auth/me", &ana.access).await;
    assert_eq!(me["auth_provider"], "both");
    // The state is single use.
    let res = callback(&t, "link-code", &state, Some(&cookie)).await;
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // Linking the same identity again is idempotent.
    let (state, cookie) = link_start(&t, &ana.access).await;
    let res = callback(&t, "link-code", &state, Some(&cookie)).await;
    assert_eq!(location(&res), "/#/cuenta?google_linked=1");

    // A Google account with another email: clean redirect, nothing linked,
    // the caller's session untouched.
    let (state, cookie) = link_start(&t, &bob.access).await;
    let res = callback(&t, "valid-code", &state, Some(&cookie)).await;
    assert!(res.status().is_redirection());
    assert_eq!(location(&res), "/#/cuenta?google_error=email_mismatch");
    let (s, me) = t.get("/api/v1/auth/me", &bob.access).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(me["auth_provider"], "email");
    assert!(
        t.state
            .store
            .find_user_by_google_sub("g-123")
            .await
            .unwrap()
            .is_none(),
        "no account created by a failed link"
    );

    // Cancelled at Google.
    let (state, cookie) = link_start(&t, &bob.access).await;
    let res = t
        .raw(
            Request::builder()
                .uri(format!(
                    "/api/v1/auth/google/callback?error=access_denied&state={state}"
                ))
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
    assert_eq!(location(&res), "/#/cuenta?google_error=cancelled");

    // Rejected code.
    let (state, cookie) = link_start(&t, &bob.access).await;
    let res = callback(&t, "bad", &state, Some(&cookie)).await;
    assert_eq!(location(&res), "/#/cuenta?google_error=google_failed");
}

#[tokio::test]
async fn start_accepts_redirect_uri_alias() {
    let t = google_app().await;
    for (param, expect) in [
        ("redirect_uri=/reports", "/reports#access_token="),
        ("redirect_to=/journal", "/journal#access_token="),
        ("redirect_uri=https://evil.com", "/#access_token="),
    ] {
        let res = t
            .raw(
                Request::builder()
                    .uri(format!("/api/v1/auth/google/start?{param}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
        assert!(res.status().is_redirection(), "{param}");
        let state: String = reqwest::Url::parse(&location(&res))
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == "state")
            .map(|(_, v)| v.into_owned())
            .unwrap();
        let cookie = state_cookie(&res);
        let res = callback(&t, "valid-code", &state, Some(&cookie)).await;
        let target = location(&res);
        assert!(target.starts_with(expect), "{param}: {target}");
    }
}
