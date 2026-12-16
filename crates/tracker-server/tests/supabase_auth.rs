//! Supabase Auth (GoTrue) token exchange against an in-process mock JWKS
//! endpoint, with freshly generated ES256 (P-256) and RS256 keys. No private
//! key is stored in the repository: RSA keys come from `openssl genpkey` at
//! run time (ring cannot generate them), and the RS256 signing checks are
//! skipped with a note when `openssl` is not installed.

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::Utc;
use common::TestApp;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair, RsaKeyPair};
use serde_json::{Value, json};
use tracker_server::SupabaseConfig;

const PROJECT: &str = "https://proj.supabase.co";
const ISSUER: &str = "https://proj.supabase.co/auth/v1";
const EXCHANGE: &str = "/api/v1/auth/supabase/exchange";

/// Reads one DER element at the start of `der`: `(tag, contents, rest)`.
fn der_element(der: &[u8]) -> (u8, &[u8], &[u8]) {
    let tag = der[0];
    let (len, hdr) = match der[1] {
        l if l < 0x80 => (l as usize, 2),
        l => {
            let n = (l & 0x7f) as usize;
            let len = der[2..2 + n]
                .iter()
                .fold(0usize, |acc, b| (acc << 8) | *b as usize);
            (len, 2 + n)
        }
    };
    (tag, &der[hdr..hdr + len], &der[hdr + len..])
}

/// PKCS#1 `RSAPrivateKey` inside a PKCS#8 `PrivateKeyInfo`
/// (`SEQUENCE { version, AlgorithmIdentifier, OCTET STRING { key } }`).
fn pkcs8_to_pkcs1(pkcs8: &[u8]) -> Vec<u8> {
    let (tag, info, _) = der_element(pkcs8);
    assert_eq!(tag, 0x30);
    let (_, _, rest) = der_element(info); // version
    let (_, _, rest) = der_element(rest); // algorithm
    let (tag, key, _) = der_element(rest);
    assert_eq!(tag, 0x04);
    key.to_vec()
}

/// A fresh 2048-bit RSA key as PKCS#8 DER, or `None` without `openssl`.
fn generate_rsa_pkcs8() -> Option<Vec<u8>> {
    let out = std::process::Command::new("openssl")
        .args([
            "genpkey",
            "-algorithm",
            "RSA",
            "-pkeyopt",
            "rsa_keygen_bits:2048",
            "-outform",
            "DER",
        ])
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    (out.status.success() && !out.stdout.is_empty()).then_some(out.stdout)
}

/// A signing key and its public JWK.
struct TestKey {
    kid: String,
    alg: Algorithm,
    encoding: EncodingKey,
    jwk: Value,
}

impl TestKey {
    fn es256(kid: &str) -> Self {
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .unwrap();
        // Uncompressed point: 0x04 || X || Y.
        let point = pair.public_key().as_ref();
        assert_eq!(point.len(), 65);
        Self {
            kid: kid.into(),
            alg: Algorithm::ES256,
            encoding: EncodingKey::from_ec_der(pkcs8.as_ref()),
            // Shaped like Supabase's published JWK.
            jwk: json!({
                "alg": "ES256", "crv": "P-256", "ext": true, "key_ops": ["verify"],
                "kid": kid, "kty": "EC", "use": "sig",
                "x": URL_SAFE_NO_PAD.encode(&point[1..33]),
                "y": URL_SAFE_NO_PAD.encode(&point[33..65]),
            }),
        }
    }

    /// A runtime-generated RS256 key (`None` when `openssl` is missing).
    fn rs256(kid: &str) -> Option<Self> {
        let pkcs8 = generate_rsa_pkcs8()?;
        let pair = RsaKeyPair::from_pkcs8(&pkcs8).unwrap();
        let public = ring::rsa::PublicKeyComponents::<Vec<u8>>::from(pair.public_key());
        Some(Self {
            kid: kid.into(),
            alg: Algorithm::RS256,
            encoding: EncodingKey::from_rsa_der(&pkcs8_to_pkcs1(&pkcs8)),
            jwk: json!({
                "alg": "RS256", "kid": kid, "kty": "RSA", "use": "sig",
                "n": URL_SAFE_NO_PAD.encode(&public.n),
                "e": URL_SAFE_NO_PAD.encode(&public.e),
            }),
        })
    }

    fn sign(&self, claims: &Value) -> String {
        let mut header = Header::new(self.alg);
        header.kid = Some(self.kid.clone());
        encode(&header, claims, &self.encoding).unwrap()
    }
}

#[derive(Clone, Default)]
struct Jwks {
    doc: Arc<Mutex<Value>>,
    fetches: Arc<AtomicUsize>,
}

impl Jwks {
    fn publish(&self, keys: &[&TestKey]) {
        *self.doc.lock().unwrap() =
            json!({ "keys": keys.iter().map(|k| k.jwk.clone()).collect::<Vec<_>>() });
    }
    fn fetches(&self) -> usize {
        self.fetches.load(Ordering::SeqCst)
    }
}

async fn serve_jwks(State(j): State<Jwks>) -> axum::Json<Value> {
    j.fetches.fetch_add(1, Ordering::SeqCst);
    axum::Json(j.doc.lock().unwrap().clone())
}

/// Mock issuer serving `/auth/v1/.well-known/jwks.json`; returns its JWKS URL.
async fn mock_jwks(jwks: Jwks) -> String {
    let app = Router::new()
        .route("/auth/v1/.well-known/jwks.json", get(serve_jwks))
        .with_state(jwks);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}/auth/v1/.well-known/jwks.json")
}

async fn app_with(jwks: &Jwks, tweak: impl FnOnce(&mut SupabaseConfig)) -> TestApp {
    let url = mock_jwks(jwks.clone()).await;
    let mut sb = SupabaseConfig::new(PROJECT, "anon-key");
    sb.jwks_url = url;
    tweak(&mut sb);
    TestApp::with_config(move |c| c.supabase = Some(sb)).await
}

/// Claims of a Google sign-in through Supabase (verified email).
fn google_claims(sub: &str, email: &str) -> Value {
    let now = Utc::now().timestamp();
    json!({
        "aud": "authenticated", "iss": ISSUER, "sub": sub, "email": email,
        "exp": now + 3600, "iat": now, "role": "authenticated", "aal": "aal1",
        "session_id": "5e5e5e5e-0000-4000-8000-000000000000", "is_anonymous": false,
        "phone": "",
        "app_metadata": { "provider": "google", "providers": ["google"] },
        "user_metadata": {
            "full_name": "Gina Supa", "avatar_url": "https://example.com/g.png",
            "email": email, "email_verified": true, "iss": "https://accounts.google.com",
            "sub": "1234567890",
        },
        "amr": [{ "method": "oauth", "timestamp": now }],
    })
}

/// Claims of an email/password Supabase user whose email is not confirmed.
fn unverified_claims(sub: &str, email: &str) -> Value {
    let mut c = google_claims(sub, email);
    c["app_metadata"] = json!({ "provider": "email", "providers": ["email"] });
    c["user_metadata"] = json!({ "email": email, "email_verified": false });
    c["amr"] = json!([{ "method": "password", "timestamp": 1 }]);
    c
}

async fn exchange(t: &TestApp, token: &str) -> (StatusCode, Value) {
    t.call(
        "POST",
        EXCHANGE,
        None,
        Some(
            json!({ "access_token": token, "device_name": "Pixel", "device_kind": "android",
                     "timezone": "Europe/Madrid" }),
        ),
    )
    .await
}

fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or_default()
}

#[tokio::test]
async fn providers_advertise_supabase_only_when_configured() {
    let t = TestApp::new().await;
    let (s, body) = t.call("GET", "/api/v1/auth/providers", None, None).await;
    assert_eq!(s, StatusCode::OK);
    assert!(body.get("supabase").is_none(), "{body}");
    assert_eq!(body["google"], false);
    let (s, body) = exchange(&t, "x.y.z").await;
    assert_eq!(s, StatusCode::NOT_IMPLEMENTED, "{body}");

    let jwks = Jwks::default();
    let t = app_with(&jwks, |_| {}).await;
    let (_, body) = t.call("GET", "/api/v1/auth/providers", None, None).await;
    assert_eq!(
        body["supabase"],
        json!({ "url": PROJECT, "anon_key": "anon-key", "google": true })
    );
    assert_eq!(body["google"], true);
    assert_eq!(body["email"], true);

    let t = app_with(&jwks, |sb| sb.google_enabled = false).await;
    let (_, body) = t.call("GET", "/api/v1/auth/providers", None, None).await;
    assert_eq!(body["supabase"]["google"], false);
    assert_eq!(body["google"], false);
}

#[tokio::test]
async fn es256_token_signs_up_first_admin_and_tokens_work_everywhere() {
    let jwks = Jwks::default();
    let key = TestKey::es256("es-key-1");
    jwks.publish(&[&key]);
    let t = app_with(&jwks, |_| {}).await;

    let token = key.sign(&google_claims("sb-user-1", "Gina@Example.com"));
    let (s, body) = exchange(&t, &token).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["token_type"], "Bearer");
    let user = &body["user"];
    assert_eq!(user["email"], "gina@example.com");
    assert_eq!(user["display_name"], "Gina Supa");
    assert_eq!(user["avatar_url"], "https://example.com/g.png");
    assert_eq!(user["auth_provider"], "google");
    assert_eq!(user["is_admin"], true, "first account of an empty server");
    assert_eq!(user["has_password"], false);
    let uid = user["id"].as_str().unwrap().to_string();
    let access = body["access_token"].as_str().unwrap().to_string();
    let refresh = body["refresh_token"].as_str().unwrap().to_string();

    // ChronoWeave tokens work across the API, including Wear OS.
    let (s, b) = t.get("/api/v1/projects", &access).await;
    assert_eq!(s, StatusCode::OK, "{b}");
    let (s, b) = t.get("/api/v1/wear/snapshot", &access).await;
    assert_eq!(s, StatusCode::OK, "{b}");
    let (s, pair) = t
        .call("POST", "/api/v1/auth/wear-pair/create", Some(&access), None)
        .await;
    assert_eq!(s, StatusCode::CREATED, "{pair}");
    let (s, watch) = t
        .call(
            "POST",
            "/api/v1/auth/wear-pair/exchange",
            None,
            Some(json!({ "code": pair["code"] })),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{watch}");
    assert_eq!(watch["user"]["id"], uid.as_str());
    let (s, b) = t
        .call(
            "POST",
            "/api/v1/auth/refresh",
            None,
            Some(json!({ "refresh_token": refresh })),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{b}");
    let (s, sessions) = t.get("/api/v1/account/sessions", &access).await;
    assert_eq!(s, StatusCode::OK);
    assert!(sessions.to_string().contains("Pixel"), "{sessions}");

    // Signing in again with the same subject returns the same account.
    let again = key.sign(&google_claims("sb-user-1", "gina@example.com"));
    let (s, body) = exchange(&t, &again).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["id"], uid.as_str());
    assert_eq!(body["user"]["is_admin"], true);

    // A second Supabase user is a regular account.
    let other = key.sign(&google_claims("sb-user-2", "otto@example.com"));
    let (s, body) = exchange(&t, &other).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_ne!(body["user"]["id"], uid.as_str());
    assert_eq!(body["user"]["is_admin"], false);
    assert_eq!(jwks.fetches(), 1, "the JWKS is cached");
}

#[tokio::test]
async fn rs256_tokens_are_accepted() {
    let jwks = Jwks::default();
    let Some(rsa) = TestKey::rs256("rsa-1") else {
        eprintln!("skipping RS256 signing: `openssl` is not installed");
        return;
    };
    let ec = TestKey::es256("ec-1");
    jwks.publish(&[&ec, &rsa]);
    let t = app_with(&jwks, |_| {}).await;
    let (s, body) = exchange(&t, &rsa.sign(&google_claims("rs-sub", "rs@example.com"))).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    let (s, body) = exchange(&t, &ec.sign(&google_claims("rs-sub", "rs@example.com"))).await;
    assert_eq!(s, StatusCode::OK, "{body}");
}

/// App whose `CHRONOWEAVE_ADMIN_EMAIL` is `Boss@Example.com` (any case matches).
async fn app_with_admin_email(jwks: &Jwks) -> TestApp {
    let url = mock_jwks(jwks.clone()).await;
    let mut sb = SupabaseConfig::new(PROJECT, "anon-key");
    sb.jwks_url = url;
    TestApp::with_config(move |c| {
        c.supabase = Some(sb);
        c.admin_email = Some("Boss@Example.com".into());
    })
    .await
}

#[tokio::test]
async fn verified_admin_email_is_promoted_but_unverified_never_is() {
    let jwks = Jwks::default();
    let key = TestKey::es256("k");
    jwks.publish(&[&key]);

    // New account, with another user already on the server.
    let t = app_with_admin_email(&jwks).await;
    let first = t.register("first@example.com", "UTC").await;
    let (s, body) = exchange(&t, &key.sign(&google_claims("boss-g", "boss@EXAMPLE.com"))).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["is_admin"], true, "verified admin email");
    let access = body["access_token"].as_str().unwrap().to_string();
    assert_eq!(
        t.get("/api/v1/admin/overview", &access).await.0,
        StatusCode::OK
    );
    let (_, me) = t.get("/api/v1/auth/me", &first.access).await;
    assert_eq!(me["is_admin"], false, "the other user is untouched");
    // Signing in again keeps the role.
    let (s, body) = exchange(&t, &key.sign(&google_claims("boss-g", "boss@example.com"))).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["is_admin"], true);

    // An existing (password) account is promoted when the verified identity
    // links to it.
    let t = app_with_admin_email(&jwks).await;
    t.register("first@example.com", "UTC").await;
    let local = t.register("boss@example.com", "UTC").await;
    let (_, me) = t.get("/api/v1/auth/me", &local.access).await;
    assert_eq!(me["is_admin"], false, "password sign-up grants nothing");
    let (s, body) = exchange(&t, &key.sign(&google_claims("boss-g", "boss@example.com"))).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["id"], local.user_id.as_str());
    assert_eq!(body["user"]["is_admin"], true);

    // Unverified: anyone can type the admin's address, so nothing is granted,
    // neither at sign-up nor on later sign-ins.
    let t = app_with_admin_email(&jwks).await;
    t.register("first@example.com", "UTC").await;
    for _ in 0..2 {
        let (s, body) = exchange(
            &t,
            &key.sign(&unverified_claims("boss-pw", "boss@example.com")),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{body}");
        assert_eq!(body["user"]["is_admin"], false, "{body}");
        let access = body["access_token"].as_str().unwrap().to_string();
        assert_eq!(
            t.get("/api/v1/admin/overview", &access).await.0,
            StatusCode::FORBIDDEN
        );
    }
}

#[tokio::test]
async fn verified_email_links_existing_account_but_unverified_cannot_take_it_over() {
    let jwks = Jwks::default();
    let key = TestKey::es256("k");
    jwks.publish(&[&key]);
    let t = app_with(&jwks, |_| {}).await;

    let local = t.register("ana@example.com", "Europe/Madrid").await;
    let (s, project) = t
        .post(
            "/api/v1/projects",
            &local.access,
            json!({ "name": "Tesis" }),
        )
        .await;
    assert_eq!(s, StatusCode::CREATED, "{project}");

    // Unverified email: never linked to the existing account.
    let (s, body) = exchange(
        &t,
        &key.sign(&unverified_claims("evil-sub", "ana@example.com")),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{body}");
    assert_eq!(error_code(&body), "conflict");
    assert!(
        t.state
            .store
            .find_user_by_email("ana@example.com")
            .await
            .unwrap()
            .is_some()
    );

    // Verified email: linked, keeping data, password and role.
    let (s, body) = exchange(&t, &key.sign(&google_claims("ana-sub", "ANA@example.com"))).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["id"], local.user_id.as_str());
    assert_eq!(body["user"]["is_admin"], true, "role kept");
    assert_eq!(body["user"]["has_password"], true);
    assert_eq!(body["user"]["auth_provider"], "email", "provider kept");
    let access = body["access_token"].as_str().unwrap();
    let (_, projects) = t.get("/api/v1/projects", access).await;
    assert!(projects.to_string().contains("Tesis"), "{projects}");
    let (s, _) = t
        .call(
            "POST",
            "/api/v1/auth/login",
            None,
            Some(json!({ "email": "ana@example.com", "password": "correct horse battery" })),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "password sign-in still works");

    // Now linked by subject: the same identity signs in even if a later
    // token lacks the verification flag.
    let (s, body) = exchange(
        &t,
        &key.sign(&unverified_claims("ana-sub", "ana@example.com")),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["id"], local.user_id.as_str());

    // Another Supabase identity cannot replace the link.
    let (s, body) = exchange(
        &t,
        &key.sign(&google_claims("other-sub", "ana@example.com")),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{body}");
}

#[tokio::test]
async fn disabled_accounts_and_closed_registration() {
    let jwks = Jwks::default();
    let key = TestKey::es256("k");
    jwks.publish(&[&key]);
    let t = app_with(&jwks, |_| {}).await;

    let (s, admin) = exchange(
        &t,
        &key.sign(&google_claims("admin-sub", "boss@example.com")),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{admin}");
    let admin_access = admin["access_token"].as_str().unwrap().to_string();
    let (s, member) = exchange(&t, &key.sign(&google_claims("m-sub", "m@example.com"))).await;
    assert_eq!(s, StatusCode::OK, "{member}");
    let member_id = member["user"]["id"].as_str().unwrap();

    let (s, b) = t
        .call(
            "PATCH",
            &format!("/api/v1/admin/users/{member_id}"),
            Some(&admin_access),
            Some(json!({ "disabled": true })),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{b}");
    let (s, body) = exchange(&t, &key.sign(&google_claims("m-sub", "m@example.com"))).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(error_code(&body), "account_disabled");

    let (s, b) = t
        .call(
            "PATCH",
            "/api/v1/admin/config",
            Some(&admin_access),
            Some(json!({ "registration_open": false })),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{b}");
    let (s, body) = exchange(&t, &key.sign(&google_claims("new-sub", "new@example.com"))).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(error_code(&body), "registration_closed");
    assert!(
        t.state
            .store
            .find_user_by_email("new@example.com")
            .await
            .unwrap()
            .is_none()
    );
    // Existing accounts still sign in while registration is closed.
    let (s, body) = exchange(
        &t,
        &key.sign(&google_claims("admin-sub", "boss@example.com")),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(body["user"]["is_admin"], true);
}

#[tokio::test]
async fn invalid_tokens_are_rejected() {
    let jwks = Jwks::default();
    let key = TestKey::es256("k");
    jwks.publish(&[&key]);
    let t = app_with(&jwks, |_| {}).await;
    let good = google_claims("sub-1", "x@example.com");
    let now = Utc::now().timestamp();

    let mut cases: Vec<(&str, String)> = Vec::new();
    // Signed by another key under the published kid.
    cases.push(("bad signature", TestKey::es256("k").sign(&good)));
    let mut c = good.clone();
    c["exp"] = json!(now - 3600);
    cases.push(("expired", key.sign(&c)));
    let mut c = good.clone();
    c["iss"] = json!("https://evil.supabase.co/auth/v1");
    cases.push(("wrong issuer", key.sign(&c)));
    let mut c = good.clone();
    c["aud"] = json!("anon");
    cases.push(("wrong audience", key.sign(&c)));
    let mut c = good.clone();
    c.as_object_mut().unwrap().remove("email");
    cases.push(("no email", key.sign(&c)));
    let mut c = good.clone();
    c["sub"] = json!("");
    cases.push(("empty subject", key.sign(&c)));
    let mut c = good.clone();
    c["is_anonymous"] = json!(true);
    cases.push(("anonymous", key.sign(&c)));
    let enc = |v: Value| URL_SAFE_NO_PAD.encode(v.to_string());
    cases.push((
        "alg none",
        format!(
            "{}.{}.",
            enc(json!({"alg": "none", "kid": "k"})),
            enc(good.clone())
        ),
    ));
    let mut hs = Header::new(Algorithm::HS256);
    hs.kid = Some("k".into());
    cases.push((
        "HS256 with the anon key",
        encode(&hs, &good, &EncodingKey::from_secret(b"anon-key")).unwrap(),
    ));
    // ES256 header, RSA-sized signature (algorithm confusion attempt).
    cases.push((
        "header/key mismatch",
        format!(
            "{}.{}.{}",
            enc(json!({"alg": "ES256", "kid": "k", "typ": "JWT"})),
            enc(good.clone()),
            URL_SAFE_NO_PAD.encode([0x5a; 256])
        ),
    ));
    cases.push(("garbage", "not-a-jwt".into()));

    for (name, token) in cases {
        let (s, body) = exchange(&t, &token).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{name}: {body}");
    }
    assert_eq!(t.state.store.count_users().await.unwrap(), 0);
    // The valid token still works.
    let (s, body) = exchange(&t, &key.sign(&good)).await;
    assert_eq!(s, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn key_rotation_refreshes_the_jwks_once() {
    let jwks = Jwks::default();
    let old = TestKey::es256("old");
    jwks.publish(&[&old]);
    let t = app_with(&jwks, |sb| {
        sb.jwks_refresh_cooldown = std::time::Duration::ZERO;
    })
    .await;
    let (s, body) = exchange(&t, &old.sign(&google_claims("r", "r@example.com"))).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(jwks.fetches(), 1);

    // The issuer rotates to a new key: the unknown kid triggers one refresh.
    let new = TestKey::es256("new");
    jwks.publish(&[&new]);
    let (s, body) = exchange(&t, &new.sign(&google_claims("r", "r@example.com"))).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(jwks.fetches(), 2);
    let (s, _) = exchange(&t, &new.sign(&google_claims("r", "r@example.com"))).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(jwks.fetches(), 2, "known kid: served from cache");
    // The retired key no longer verifies.
    let (s, _) = exchange(&t, &old.sign(&google_claims("r", "r@example.com"))).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn unknown_kid_spam_does_not_hammer_the_issuer() {
    let jwks = Jwks::default();
    let key = TestKey::es256("real");
    jwks.publish(&[&key]);
    // Default cooldown (30 s).
    let t = app_with(&jwks, |_| {}).await;
    let (s, _) = exchange(&t, &key.sign(&google_claims("s", "s@example.com"))).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(jwks.fetches(), 1);
    for i in 0..10 {
        let fake = TestKey::es256(&format!("fake-{i}"));
        let (s, _) = exchange(&t, &fake.sign(&google_claims("s", "s@example.com"))).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(jwks.fetches(), 1, "refreshes are rate limited");
    assert_eq!(t.state.supabase_jwks.fetch_count().await, 1);
    let (s, _) = exchange(&t, &key.sign(&google_claims("s", "s@example.com"))).await;
    assert_eq!(s, StatusCode::OK);
}

#[tokio::test]
async fn unreachable_jwks_is_a_gateway_error() {
    let t = TestApp::with_config(|c| {
        let mut sb = SupabaseConfig::new(PROJECT, "anon-key");
        sb.jwks_url = "http://127.0.0.1:9/jwks.json".into();
        c.supabase = Some(sb);
    })
    .await;
    let key = TestKey::es256("k");
    let (s, body) = exchange(&t, &key.sign(&google_claims("u", "u@example.com"))).await;
    assert_eq!(s, StatusCode::BAD_GATEWAY, "{body}");
}
