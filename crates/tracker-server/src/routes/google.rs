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
use tracker_core::api::{AuthTokens, GoogleIdTokenRequest, GoogleLinkStart};
use tracker_core::models::{AuthProvider, User};
use tracker_storage::{GOOGLE_LINK_REQUIRED, GoogleSignIn, StorageError};
use uuid::Uuid;

use crate::AppState;
use crate::auth::{ApiJson, ApiQuery, AuthUser, Device, issue_tokens, random_token};
use crate::config::GoogleConfig;
use crate::error::{ApiError, ApiResult};
use crate::routes::ClientIp;
use crate::routes::auth::signup_policy;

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
async fn sign_in(s: &AppState, id: GoogleIdentity, device: &Device) -> ApiResult<AuthTokens> {
    let policy = signup_policy(s).await?;
    let outcome = s
        .store
        .upsert_google_user(
            &id.sub,
            &id.email,
            id.name.as_deref(),
            id.picture.as_deref(),
            policy,
        )
        .await?;
    match outcome {
        GoogleSignIn::SignedIn(user) => {
            if user.disabled_at.is_some() {
                return Err(ApiError::account_disabled());
            }
            issue_tokens(s, user, device, s.config.refresh_ttl).await
        }
        GoogleSignIn::EmailAccountExists => Err(ApiError::Conflict {
            message: GOOGLE_LINK_REQUIRED.into(),
            current: None,
        }),
        GoogleSignIn::SignupClosed => Err(ApiError::registration_closed()),
    }
}

/// Why linking a Google identity to an account failed.
#[derive(Debug)]
enum LinkError {
    /// The Google account's email is not the account's email.
    EmailMismatch,
    /// That Google account already belongs to another user.
    GoogleInUse,
    /// This account is linked to a different Google account.
    AlreadyLinked,
    /// The account no longer exists or is disabled.
    AccountUnavailable,
    Other(ApiError),
}

impl LinkError {
    /// Stable slug for `/#/cuenta?google_error=<slug>`.
    fn slug(&self) -> &'static str {
        match self {
            Self::EmailMismatch => "email_mismatch",
            Self::GoogleInUse => "google_in_use",
            Self::AlreadyLinked => "already_linked",
            Self::AccountUnavailable => "account_unavailable",
            Self::Other(_) => "link_failed",
        }
    }
}

impl From<LinkError> for ApiError {
    fn from(e: LinkError) -> Self {
        match e {
            LinkError::EmailMismatch => {
                ApiError::conflict("the Google account email does not match this account")
            }
            LinkError::GoogleInUse => {
                ApiError::conflict("this Google account is linked to another user")
            }
            LinkError::AlreadyLinked => {
                ApiError::conflict("this account is already linked to a different Google account")
            }
            LinkError::AccountUnavailable => ApiError::account_disabled(),
            LinkError::Other(e) => e,
        }
    }
}

impl From<StorageError> for LinkError {
    fn from(e: StorageError) -> Self {
        Self::Other(e.into())
    }
}

/// Links a verified Google identity to account `uid` (same email required;
/// idempotent when already linked to that identity).
async fn link_google_account(
    s: &AppState,
    uid: Uuid,
    identity: &GoogleIdentity,
) -> Result<User, LinkError> {
    let user = match s.store.get_user(uid).await {
        Ok(u) if u.disabled_at.is_none() => u,
        Ok(_) | Err(StorageError::NotFound(_)) => return Err(LinkError::AccountUnavailable),
        Err(e) => return Err(e.into()),
    };
    if !user.email.eq_ignore_ascii_case(identity.email.trim()) {
        return Err(LinkError::EmailMismatch);
    }
    match s.store.find_user_by_google_sub(&identity.sub).await? {
        Some(owner) if owner.id == uid => return Ok(owner),
        Some(_) => return Err(LinkError::GoogleInUse),
        None => {}
    }
    if matches!(
        user.auth_provider,
        AuthProvider::Google | AuthProvider::Both
    ) {
        return Err(LinkError::AlreadyLinked);
    }
    match s
        .store
        .link_google(uid, &identity.sub, identity.picture.as_deref())
        .await
    {
        Ok(user) => Ok(user),
        // Lost a race with another link of the same identity/account.
        Err(StorageError::Conflict { .. }) => Err(LinkError::GoogleInUse),
        Err(e) => Err(e.into()),
    }
}

/// `POST /auth/google/link` — a signed-in user links a Google identity
/// (verified ID token, native clients) to their account.
pub async fn link(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(req): ApiJson<GoogleIdTokenRequest>,
) -> ApiResult<Json<User>> {
    let identity = verify_id_token(&s, req.id_token.trim()).await?;
    Ok(Json(link_google_account(&s, uid, &identity).await?))
}

/// `POST /auth/google/id-token` — native clients send a Google ID token.
pub async fn id_token(
    State(s): State<AppState>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<GoogleIdTokenRequest>,
) -> ApiResult<Json<AuthTokens>> {
    let identity = verify_id_token(&s, req.id_token.trim()).await?;
    let device = Device::resolve(
        req.device_name.as_deref(),
        req.device_kind.as_deref(),
        &headers,
    );
    Ok(Json(sign_in(&s, identity, &device).await?))
}

#[derive(Debug, Deserialize)]
pub struct StartQuery {
    /// Post-login SPA path (relative only); `redirect_uri` is accepted too.
    #[serde(alias = "redirect_uri")]
    redirect_to: Option<String>,
}

/// Where the browser lands after a link flow.
const LINK_DONE_TARGET: &str = "/#/cuenta?google_linked=1";
const LINK_ERROR_TARGET: &str = "/#/cuenta?google_error=";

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

/// Starts a PKCE flow: stores the state (bound to `link_user_id` for a
/// link flow) and returns `(google_authorize_url, state_cookie)`.
async fn begin_flow(
    s: &AppState,
    redirect_to: Option<&str>,
    link_user_id: Option<Uuid>,
) -> ApiResult<(String, HeaderValue)> {
    let cfg = google(s)?;
    let (Some(_), Some(redirect_uri)) = (&cfg.client_secret, &cfg.redirect_uri) else {
        return Err(ApiError::NotConfigured(
            "GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI are required".into(),
        ));
    };
    let state = random_token(32);
    let verifier = random_token(48);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    s.store
        .save_oauth_state(
            &state,
            &verifier,
            redirect_to,
            link_user_id,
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
    Ok((url.into(), state_cookie(s, &state, OAUTH_STATE_TTL_SECS)?))
}

/// `GET /auth/google/start` — redirects the browser to Google with PKCE.
pub async fn start(
    State(s): State<AppState>,
    ip: ClientIp,
    ApiQuery(q): ApiQuery<StartQuery>,
) -> ApiResult<Response> {
    google(&s)?;
    if !s.limiter.check_and_record(
        &format!("google-start:{}", ip.key()),
        START_MAX,
        START_WINDOW,
    ) {
        return Err(ApiError::TooManyRequests);
    }
    let redirect_to = safe_redirect(q.redirect_to.as_deref());
    let (url, cookie) = begin_flow(&s, Some(&redirect_to), None).await?;
    let mut resp = Redirect::to(&url).into_response();
    resp.headers_mut().append(header::SET_COOKIE, cookie);
    Ok(resp)
}

/// `POST /account/google/link/start` — the signed-in browser user links
/// Google through the redirect flow. Returns Google's authorization URL and
/// sets the state cookie; the callback then links (never signs in) and
/// redirects to `/#/cuenta?google_linked=1` or `?google_error=<slug>`.
pub async fn link_start(State(s): State<AppState>, AuthUser(uid): AuthUser) -> ApiResult<Response> {
    google(&s)?;
    if !s
        .limiter
        .check_and_record(&format!("google-link-start:{uid}"), START_MAX, START_WINDOW)
    {
        return Err(ApiError::TooManyRequests);
    }
    let (authorize_url, cookie) = begin_flow(&s, None, Some(uid)).await?;
    let mut resp = Json(GoogleLinkStart { authorize_url }).into_response();
    resp.headers_mut().append(header::SET_COOKIE, cookie);
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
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

/// Exchanges an authorization code (with its PKCE verifier) for a verified
/// Google identity.
async fn exchange_code(s: &AppState, code: &str, verifier: &str) -> ApiResult<GoogleIdentity> {
    let cfg = google(s)?;
    let (Some(secret), Some(redirect_uri)) = (&cfg.client_secret, &cfg.redirect_uri) else {
        return Err(ApiError::NotConfigured(
            "Google code flow is not configured".into(),
        ));
    };
    let resp = s
        .http
        .post(&s.config.google_token_url)
        .form(&[
            ("code", code),
            ("client_id", cfg.client_id.as_str()),
            ("client_secret", secret.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
            ("code_verifier", verifier),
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
    verify_id_token(s, &id_token).await
}

/// Redirect that also clears the state cookie.
fn redirect_clearing_state(s: &AppState, target: &str) -> ApiResult<Response> {
    let mut resp = Redirect::to(target).into_response();
    resp.headers_mut()
        .append(header::SET_COOKIE, state_cookie(s, "", 0)?);
    Ok(resp)
}

/// Completes a link flow started by account `uid`. Outcomes are always a
/// redirect back to the account page: the browser never sees raw JSON and
/// the current session is left untouched.
async fn link_callback(
    s: &AppState,
    uid: Uuid,
    q: CallbackQuery,
    verifier: &str,
) -> ApiResult<Response> {
    let outcome = match (q.error, q.code) {
        (None, Some(code)) => match exchange_code(s, &code, verifier).await {
            Ok(identity) => link_google_account(s, uid, &identity)
                .await
                .map(|_| ())
                .map_err(|e| e.slug()),
            Err(e) => {
                tracing::info!(user = %uid, error = ?e, "Google link: identity not verified");
                Err("google_failed")
            }
        },
        _ => Err("cancelled"),
    };
    let target = match outcome {
        Ok(()) => {
            tracing::info!(user = %uid, "Google account linked");
            LINK_DONE_TARGET.to_string()
        }
        Err(slug) => format!("{LINK_ERROR_TARGET}{slug}"),
    };
    redirect_clearing_state(s, &target)
}

/// `GET /auth/google/callback` — exchanges the code (with the PKCE verifier),
/// signs in and redirects to the SPA with tokens in the URL fragment (never
/// sent to servers or logged in access logs). For a link flow (started with
/// `POST /account/google/link/start`) it links instead and redirects to the
/// account page.
pub async fn callback(
    State(s): State<AppState>,
    headers: HeaderMap,
    ApiQuery(q): ApiQuery<CallbackQuery>,
) -> ApiResult<Response> {
    google(&s)?;
    let Some(state) = q.state.clone() else {
        return Err(if q.error.is_some() {
            ApiError::unauthorized("Google sign-in was cancelled or failed")
        } else {
            ApiError::BadRequest("missing code or state".into())
        });
    };
    // The state must come back to the same browser that started the flow.
    if !cookie_value(&headers, OAUTH_STATE_COOKIE).is_some_and(|c| same(c, &state)) {
        return Err(ApiError::unauthorized(
            "sign-in state does not match this browser; start again",
        ));
    }
    let flow = s
        .store
        .take_oauth_state(&state)
        .await?
        .ok_or_else(|| ApiError::unauthorized("unknown or expired state"))?;
    if let Some(uid) = flow.link_user_id {
        return link_callback(&s, uid, q, &flow.code_verifier).await;
    }
    if q.error.is_some() {
        return Err(ApiError::unauthorized(
            "Google sign-in was cancelled or failed",
        ));
    }
    let Some(code) = q.code else {
        return Err(ApiError::BadRequest("missing code or state".into()));
    };
    let identity = exchange_code(&s, &code, &flow.code_verifier).await?;
    let device = Device::resolve(None, Some("web"), &headers);
    let tokens = sign_in(&s, identity, &device).await?;
    let target = safe_redirect(flow.redirect_to.as_deref());
    let fragment = format!(
        "access_token={}&refresh_token={}&token_type=Bearer&expires_in={}",
        tokens.access_token, tokens.refresh_token, tokens.expires_in
    );
    redirect_clearing_state(&s, &format!("{target}#{fragment}"))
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
