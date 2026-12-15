//! Google sign-in: browser Authorization Code + PKCE flow, and direct ID-token
//! exchange for native apps (Tauri desktop/Android, Wear OS companion).
//!
//! ID tokens are verified with Google's `tokeninfo` endpoint (signature checked
//! by Google) and then locally for audience, issuer, expiry and verified email.

use std::time::Duration as StdDuration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Redirect, Response};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{Duration, Utc};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tracker_core::api::{AuthTokens, GoogleIdTokenRequest};
use tracker_core::models::User;
use tracker_storage::{GOOGLE_LINK_REQUIRED, GoogleSignIn};

use crate::AppState;
use crate::auth::{ApiJson, ApiQuery, AuthUser, issue_tokens, random_token};
use crate::config::GoogleConfig;
use crate::error::{ApiError, ApiResult};
use crate::routes::ClientIp;

/// Cookie binding the OAuth `state` to the browser that started the flow
/// (login-CSRF protection).
pub const OAUTH_STATE_COOKIE: &str = "cw_oauth_state";
const OAUTH_STATE_TTL_SECS: i64 = 600;
const COOKIE_PATH: &str = "/api/v1/auth/google";
/// `/auth/google/start` redirects per client IP.
const START_MAX: usize = 30;
const START_WINDOW: StdDuration = StdDuration::from_secs(10 * 60);

/// Generic upstream failure; details (which include URLs) are only logged.
fn upstream_error(context: &str, e: impl std::fmt::Display) -> ApiError {
    tracing::warn!(error = %e, "{context}");
    ApiError::BadGateway("upstream identity provider error".into())
}

#[derive(Debug, Clone)]
pub struct GoogleIdentity {
    pub sub: String,
    pub email: String,
    pub name: Option<String>,
    pub picture: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenInfo {
    aud: Option<String>,
    iss: Option<String>,
    sub: Option<String>,
    email: Option<String>,
    /// Google returns booleans as strings here ("true").
    email_verified: Option<serde_json::Value>,
    exp: Option<serde_json::Value>,
    name: Option<String>,
    picture: Option<String>,
}

fn google(s: &AppState) -> ApiResult<&GoogleConfig> {
    s.config
        .google
        .as_ref()
        .ok_or_else(|| ApiError::NotConfigured("Google sign-in is not configured".into()))
}

fn truthy(v: &Option<serde_json::Value>) -> bool {
    match v {
        Some(serde_json::Value::Bool(b)) => *b,
        Some(serde_json::Value::String(s)) => s == "true",
        _ => false,
    }
}

fn as_i64(v: &Option<serde_json::Value>) -> Option<i64> {
    match v {
        Some(serde_json::Value::Number(n)) => n.as_i64(),
        Some(serde_json::Value::String(s)) => s.parse().ok(),
        _ => None,
    }
}

/// Verifies a Google ID token and returns the identity it asserts.
pub async fn verify_id_token(s: &AppState, id_token: &str) -> ApiResult<GoogleIdentity> {
    let cfg = google(s)?;
    if id_token.is_empty() || id_token.len() > 8192 {
        return Err(ApiError::validation("id_token", "malformed"));
    }
    let resp = s
        .http
        .get(&s.config.google_tokeninfo_url)
        .query(&[("id_token", id_token)])
        .send()
        .await
        .map_err(|e| upstream_error("tokeninfo request failed", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(ApiError::unauthorized("Google rejected the ID token"));
    }
    let info: TokenInfo = resp
        .json()
        .await
        .map_err(|e| upstream_error("bad tokeninfo response", e.without_url()))?;
    if info.aud.as_deref() != Some(cfg.client_id.as_str()) {
        return Err(ApiError::unauthorized("ID token audience mismatch"));
    }
    if !matches!(
        info.iss.as_deref(),
        Some("accounts.google.com" | "https://accounts.google.com")
    ) {
        return Err(ApiError::unauthorized("ID token issuer mismatch"));
    }
    if as_i64(&info.exp).is_none_or(|exp| exp < Utc::now().timestamp()) {
        return Err(ApiError::unauthorized("ID token expired"));
    }
    if !truthy(&info.email_verified) {
        return Err(ApiError::unauthorized("Google email is not verified"));
    }
    match (info.sub, info.email) {
        (Some(sub), Some(email)) if !sub.is_empty() => Ok(GoogleIdentity {
            sub,
            email,
            name: info.name,
            picture: info.picture,
        }),
        _ => Err(ApiError::unauthorized("ID token lacks subject or email")),
    }
}

/// Signs in (or signs up) with a verified identity. Never links Google to an
/// existing password account: that requires [`link`] while signed in.
async fn sign_in(s: &AppState, id: GoogleIdentity, device: Option<&str>) -> ApiResult<AuthTokens> {
    let outcome = s
        .store
        .upsert_google_user(
            &id.sub,
            &id.email,
            id.name.as_deref(),
            id.picture.as_deref(),
        )
        .await?;
    match outcome {
        GoogleSignIn::SignedIn(user) => issue_tokens(s, user, device, s.config.refresh_ttl).await,
        GoogleSignIn::EmailAccountExists => Err(ApiError::Conflict {
            message: GOOGLE_LINK_REQUIRED.into(),
            current: None,
        }),
    }
}

/// `POST /auth/google/link` — a signed-in user links a Google identity
/// (verified ID token) to their account.
pub async fn link(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(req): ApiJson<GoogleIdTokenRequest>,
) -> ApiResult<Json<User>> {
    let identity = verify_id_token(&s, req.id_token.trim()).await?;
    let user = s.store.get_user(uid).await?;
    if !user.email.eq_ignore_ascii_case(identity.email.trim()) {
        return Err(ApiError::Conflict {
            message: "the Google account email does not match this account".into(),
            current: None,
        });
    }
    Ok(Json(
        s.store
            .link_google(uid, &identity.sub, identity.picture.as_deref())
            .await?,
    ))
}

/// `POST /auth/google/id-token` — native clients send a Google ID token.
pub async fn id_token(
    State(s): State<AppState>,
    ApiJson(req): ApiJson<GoogleIdTokenRequest>,
) -> ApiResult<Json<AuthTokens>> {
    let identity = verify_id_token(&s, req.id_token.trim()).await?;
    Ok(Json(
        sign_in(&s, identity, req.device_name.as_deref()).await?,
    ))
}

#[derive(Debug, Deserialize)]
pub struct StartQuery {
    redirect_to: Option<String>,
}

/// Only same-origin relative paths are allowed as post-login redirects.
/// Control characters, whitespace and `#` are rejected too, so the value is
/// always a valid `Location` header (and the token fragment stays ours).
fn safe_redirect(target: Option<&str>) -> String {
    match target {
        Some(t)
            if t.starts_with('/')
                && !t.starts_with("//")
                && t.len() <= 2048
                && t.is_ascii()
                && !t.contains('\\')
                && !t.contains("://")
                && !t.contains('#')
                && !t.chars().any(|c| c.is_control() || c.is_whitespace())
                && HeaderValue::from_str(t).is_ok() =>
        {
            t.into()
        }
        _ => "/".into(),
    }
}

fn state_cookie(s: &AppState, value: &str, max_age: i64) -> ApiResult<HeaderValue> {
    let secure = if s.config.secure_cookies() {
        "; Secure"
    } else {
        ""
    };
    HeaderValue::from_str(&format!(
        "{OAUTH_STATE_COOKIE}={value}; Path={COOKIE_PATH}; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}"
    ))
    .map_err(|e| ApiError::Internal(e.to_string()))
}

fn cookie_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.trim())
}

/// Constant-time string comparison.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// `GET /auth/google/start` — redirects the browser to Google with PKCE.
pub async fn start(
    State(s): State<AppState>,
    ip: ClientIp,
    ApiQuery(q): ApiQuery<StartQuery>,
) -> ApiResult<Response> {
    let cfg = google(&s)?;
    if !s.limiter.check_and_record(
        &format!("google-start:{}", ip.key()),
        START_MAX,
        START_WINDOW,
    ) {
        return Err(ApiError::TooManyRequests);
    }
    let (Some(_), Some(redirect_uri)) = (&cfg.client_secret, &cfg.redirect_uri) else {
        return Err(ApiError::NotConfigured(
            "GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI are required".into(),
        ));
    };
    let state = random_token(32);
    let verifier = random_token(48);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let redirect_to = safe_redirect(q.redirect_to.as_deref());
    s.store
        .save_oauth_state(
            &state,
            &verifier,
            Some(&redirect_to),
            Utc::now() + Duration::seconds(OAUTH_STATE_TTL_SECS),
        )
        .await?;
    let url = reqwest::Url::parse_with_params(
        &s.config.google_auth_url,
        &[
            ("client_id", cfg.client_id.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("response_type", "code"),
            ("scope", "openid email profile"),
            ("state", state.as_str()),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
            ("prompt", "select_account"),
        ],
    )
    .map_err(|e| ApiError::Internal(e.to_string()))?;
    let mut resp = Redirect::to(url.as_str()).into_response();
    resp.headers_mut().append(
        header::SET_COOKIE,
        state_cookie(&s, &state, OAUTH_STATE_TTL_SECS)?,
    );
    Ok(resp)
}

#[derive(Debug, Deserialize)]
pub struct CallbackQuery {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    id_token: Option<String>,
}

/// `GET /auth/google/callback` — exchanges the code (with the PKCE verifier),
/// signs in and redirects to the SPA with tokens in the URL fragment (never
/// sent to servers or logged in access logs).
pub async fn callback(
    State(s): State<AppState>,
    headers: HeaderMap,
    ApiQuery(q): ApiQuery<CallbackQuery>,
) -> ApiResult<Response> {
    let cfg = google(&s)?;
    if q.error.is_some() {
        return Err(ApiError::unauthorized(
            "Google sign-in was cancelled or failed",
        ));
    }
    let (Some(code), Some(state)) = (q.code, q.state) else {
        return Err(ApiError::BadRequest("missing code or state".into()));
    };
    // The state must come back to the same browser that started the flow.
    if !cookie_value(&headers, OAUTH_STATE_COOKIE).is_some_and(|c| same(c, &state)) {
        return Err(ApiError::unauthorized(
            "sign-in state does not match this browser; start again",
        ));
    }
    let (verifier, redirect_to) = s
        .store
        .take_oauth_state(&state)
        .await?
        .ok_or_else(|| ApiError::unauthorized("unknown or expired state"))?;
    let (Some(secret), Some(redirect_uri)) = (&cfg.client_secret, &cfg.redirect_uri) else {
        return Err(ApiError::NotConfigured(
            "Google code flow is not configured".into(),
        ));
    };
    let resp = s
        .http
        .post(&s.config.google_token_url)
        .form(&[
            ("code", code.as_str()),
            ("client_id", cfg.client_id.as_str()),
            ("client_secret", secret.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
            ("code_verifier", verifier.as_str()),
        ])
        .send()
        .await
        .map_err(|e| upstream_error("token exchange failed", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(ApiError::unauthorized(
            "Google rejected the authorization code",
        ));
    }
    let token: TokenResponse = resp
        .json()
        .await
        .map_err(|e| upstream_error("bad token response", e.without_url()))?;
    let id_token = token
        .id_token
        .ok_or_else(|| upstream_error("token response", "no id_token returned"))?;
    let identity = verify_id_token(&s, &id_token).await?;
    let tokens = sign_in(&s, identity, Some("web")).await?;
    let target = safe_redirect(redirect_to.as_deref());
    let fragment = format!(
        "access_token={}&refresh_token={}&token_type=Bearer&expires_in={}",
        tokens.access_token, tokens.refresh_token, tokens.expires_in
    );
    let mut resp = Redirect::to(&format!("{target}#{fragment}")).into_response();
    resp.headers_mut()
        .append(header::SET_COOKIE, state_cookie(&s, "", 0)?);
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::safe_redirect;

    #[test]
    fn only_relative_redirects() {
        assert_eq!(safe_redirect(Some("/reports?x=1")), "/reports?x=1");
        assert_eq!(safe_redirect(Some("//evil.com")), "/");
        assert_eq!(safe_redirect(Some("https://evil.com")), "/");
        assert_eq!(safe_redirect(Some("/\\evil.com")), "/");
        assert_eq!(safe_redirect(None), "/");
        assert_eq!(safe_redirect(Some("/a\r\nSet-Cookie: x=1")), "/");
        assert_eq!(safe_redirect(Some("/a\0b")), "/");
        assert_eq!(safe_redirect(Some("/a b")), "/");
        assert_eq!(safe_redirect(Some("/a#access_token=x")), "/");
        assert_eq!(safe_redirect(Some("/ok/é")), "/");
        // Every accepted value is a valid header value (Redirect::to never panics).
        for t in ["/", "/reports?x=1&y=2", "/a/b-c_d.e~f"] {
            assert!(axum::http::HeaderValue::from_str(&safe_redirect(Some(t))).is_ok());
        }
    }

    #[test]
    fn cookie_parsing_and_comparison() {
        let mut h = axum::http::HeaderMap::new();
        h.insert(
            axum::http::header::COOKIE,
            "a=1; cw_oauth_state=abc ; b=2".parse().unwrap(),
        );
        assert_eq!(super::cookie_value(&h, "cw_oauth_state"), Some("abc"));
        assert!(super::same("abc", "abc"));
        assert!(!super::same("abc", "abd"));
        assert!(!super::same("abc", "ab"));
    }
}
