//! Supabase Auth (GoTrue) sign-in: the client signs in with the Supabase SDK
//! (Google, email, magic link…) and exchanges the resulting access token for
//! ChronoWeave tokens at `POST /auth/supabase/exchange`.
//!
//! Access tokens are verified locally against the issuer's JWKS (asymmetric
//! `ES256` / `RS256` keys only; shared-secret `HS256` and `none` are refused),
//! then for issuer, audience, expiry and subject. The JWKS is cached for
//! [`SupabaseConfig::jwks_ttl`] and fetched again once when a token names an
//! unknown `kid` (key rotation), at most every
//! [`SupabaseConfig::jwks_refresh_cooldown`]. Any GoTrue-compatible issuer
//! (self-hosted GoTrue, Pocket ID, Authentik…) works by changing env vars.

use std::time::{Duration as StdDuration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use jsonwebtoken::jwk::{AlgorithmParameters, EllipticCurve, Jwk, KeyAlgorithm};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::{Mutex, RwLock};
use tracker_core::api::{AuthTokens, SupabaseExchangeRequest};
use tracker_core::models::{AuthProvider, validate_display_name};
use tracker_storage::SupabaseSignIn;

use crate::AppState;
use crate::auth::{ApiJson, Device, issue_tokens};
use crate::config::SupabaseConfig;
use crate::error::{ApiError, ApiResult};
use crate::routes::ClientIp;
use crate::routes::auth::signup_policy;

/// Failed exchanges per client IP and window (like password login).
const EXCHANGE_MAX_FAILURES: usize = 50;
const EXCHANGE_WINDOW: StdDuration = StdDuration::from_secs(15 * 60);
/// Longest accepted access token.
const MAX_TOKEN_LEN: usize = 16 * 1024;
/// Largest JWKS document accepted from the issuer.
const MAX_JWKS_BYTES: usize = 256 * 1024;
/// Allowed clock skew for `exp` / `nbf`.
const LEEWAY_SECS: u64 = 60;
/// Sign-in methods (`amr`) that prove control of the email inbox.
const EMAIL_PROVING_METHODS: [&str; 5] = [
    "magiclink",
    "email/signup",
    "email_change",
    "invite",
    "recovery",
];
/// OAuth providers that only hand out verified email addresses.
const VERIFIED_EMAIL_PROVIDERS: [&str; 2] = ["google", "apple"];

/// Cached JWKS of the Supabase issuer.
#[derive(Default)]
pub struct JwksCache {
    state: RwLock<JwksState>,
    /// Single-flight: one fetch at a time.
    fetch: Mutex<()>,
}

#[derive(Default)]
struct JwksState {
    keys: Vec<Jwk>,
    /// Last successful fetch.
    fetched_at: Option<Instant>,
    /// Last fetch attempt (successful or not).
    attempted_at: Option<Instant>,
    /// Successful and failed fetches so far (diagnostics and tests).
    fetches: u64,
}

impl JwksCache {
    /// Number of JWKS fetches attempted so far.
    pub async fn fetch_count(&self) -> u64 {
        self.state.read().await.fetches
    }
}

/// Identity asserted by a verified Supabase access token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SupabaseIdentity {
    pub sub: String,
    pub email: String,
    pub email_verified: bool,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    /// `app_metadata.provider` (`google`, `email`…).
    pub provider: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Claims {
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    email_verified: Option<Value>,
    #[serde(default)]
    is_anonymous: Option<bool>,
    #[serde(default)]
    app_metadata: Option<Value>,
    #[serde(default)]
    user_metadata: Option<Value>,
    /// GoTrue: `[{"method": "password", "timestamp": …}]`; RFC 8176: strings.
    #[serde(default)]
    amr: Option<Value>,
}

fn supabase(s: &AppState) -> ApiResult<&SupabaseConfig> {
    s.config
        .supabase
        .as_ref()
        .ok_or_else(|| ApiError::NotConfigured("Supabase sign-in is not configured".into()))
}

fn upstream_error(context: &str, e: impl std::fmt::Display) -> ApiError {
    tracing::warn!(error = %e, "{context}");
    ApiError::BadGateway("upstream identity provider error".into())
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn str_field<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a str> {
    v.and_then(|v| v.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Whether the token vouches for the email address: an explicit
/// `email_verified` claim (top level or `user_metadata`), a provider that
/// only returns verified emails, or a sign-in method that went through the
/// inbox (magic link, email OTP, confirmation/invite/recovery link).
fn email_verified(claims: &Claims) -> bool {
    if truthy(claims.email_verified.as_ref())
        || truthy(
            claims
                .user_metadata
                .as_ref()
                .and_then(|m| m.get("email_verified")),
        )
    {
        return true;
    }
    let provider = str_field(claims.app_metadata.as_ref(), "provider");
    if provider.is_some_and(|p| VERIFIED_EMAIL_PROVIDERS.contains(&p)) {
        return true;
    }
    let methods: Vec<&str> = match &claims.amr {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|i| {
                i.as_str()
                    .or_else(|| i.get("method").and_then(Value::as_str))
            })
            .collect(),
        _ => Vec::new(),
    };
    methods.iter().any(|m| {
        EMAIL_PROVING_METHODS.contains(m)
            // `otp` is also used for phone codes: only an email OTP counts.
            || (*m == "otp" && provider == Some("email"))
    })
}

fn identity_from(claims: Claims) -> ApiResult<SupabaseIdentity> {
    if claims.is_anonymous == Some(true) {
        return Err(ApiError::unauthorized(
            "anonymous Supabase users cannot sign in",
        ));
    }
    let sub = claims.sub.trim().to_string();
    if sub.is_empty() || sub.len() > 255 {
        return Err(ApiError::unauthorized("token lacks a subject"));
    }
    let email = match claims.email.as_deref().map(str::trim) {
        Some(e) if tracker_core::models::normalize_email(e).is_ok() => e.to_string(),
        _ => return Err(ApiError::unauthorized("token lacks a valid email")),
    };
    let verified = email_verified(&claims);
    let meta = claims.user_metadata.as_ref();
    let name = str_field(meta, "full_name")
        .or_else(|| str_field(meta, "name"))
        .and_then(|n| validate_display_name(n).ok());
    let avatar_url = str_field(meta, "avatar_url")
        .or_else(|| str_field(meta, "picture"))
        .filter(|u| {
            u.starts_with("https://") && u.len() <= 2048 && !u.contains(char::is_whitespace)
        })
        .map(str::to_string);
    Ok(SupabaseIdentity {
        sub,
        email,
        email_verified: verified,
        name,
        avatar_url,
        provider: str_field(claims.app_metadata.as_ref(), "provider").map(str::to_string),
    })
}

/// Usable verification keys of a JWKS document (others are skipped).
fn parse_jwks(body: &[u8]) -> Result<Vec<Jwk>, String> {
    #[derive(Deserialize)]
    struct RawSet {
        keys: Vec<Value>,
    }
    let raw: RawSet = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    Ok(raw
        .keys
        .into_iter()
        .filter_map(|k| serde_json::from_value::<Jwk>(k).ok())
        .filter(|k| match &k.algorithm {
            AlgorithmParameters::EllipticCurve(p) => p.curve == EllipticCurve::P256,
            AlgorithmParameters::RSA(_) => true,
            _ => false,
        })
        .collect())
}

/// Picks the key for `kid` (or the only key when the token names none).
fn select_key(keys: &[Jwk], kid: Option<&str>) -> Option<Jwk> {
    match kid {
        Some(kid) => keys
            .iter()
            .find(|k| k.common.key_id.as_deref() == Some(kid))
            .cloned(),
        None if keys.len() == 1 => keys.first().cloned(),
        None => None,
    }
}

/// Fetches the JWKS unless a fetch is not allowed yet. `force` (unknown
/// `kid`) still respects the cooldown; a stale cache is always refreshed
/// once the cooldown since the last attempt has passed.
async fn refresh_jwks(s: &AppState, cfg: &SupabaseConfig, started: Instant) -> ApiResult<()> {
    let cache = &s.supabase_jwks;
    let _single = cache.fetch.lock().await;
    {
        let st = cache.state.read().await;
        // Another request fetched while we waited for the lock.
        if st.attempted_at.is_some_and(|t| t >= started) {
            return Ok(());
        }
        if st
            .attempted_at
            .is_some_and(|t| t.elapsed() < cfg.jwks_refresh_cooldown)
        {
            return Ok(());
        }
    }
    let result = fetch_jwks(s, cfg).await;
    let mut st = cache.state.write().await;
    st.attempted_at = Some(Instant::now());
    st.fetches += 1;
    match result {
        Ok(keys) => {
            st.keys = keys;
            st.fetched_at = Some(Instant::now());
            Ok(())
        }
        // Keep serving the previous keys while the issuer is unreachable.
        Err(e) if !st.keys.is_empty() => {
            tracing::warn!(error = ?e, "JWKS refresh failed; keeping cached keys");
            Ok(())
        }
        Err(e) => Err(e),
    }
}

async fn fetch_jwks(s: &AppState, cfg: &SupabaseConfig) -> ApiResult<Vec<Jwk>> {
    let resp = s
        .http
        .get(&cfg.jwks_url)
        .send()
        .await
        .map_err(|e| upstream_error("JWKS request failed", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(upstream_error("JWKS request", resp.status()));
    }
    if resp
        .content_length()
        .is_some_and(|l| l > MAX_JWKS_BYTES as u64)
    {
        return Err(upstream_error("JWKS request", "document too large"));
    }
    let body = resp
        .bytes()
        .await
        .map_err(|e| upstream_error("JWKS body", e.without_url()))?;
    if body.len() > MAX_JWKS_BYTES {
        return Err(upstream_error("JWKS request", "document too large"));
    }
    parse_jwks(&body).map_err(|e| upstream_error("bad JWKS document", e))
}

/// Finds the verification key for `kid`, fetching the JWKS when the cache
/// is empty or stale, or once (subject to the cooldown) when `kid` is unknown.
async fn key_for(s: &AppState, cfg: &SupabaseConfig, kid: Option<&str>) -> ApiResult<Jwk> {
    let started = Instant::now();
    {
        let st = s.supabase_jwks.state.read().await;
        let fresh = st.fetched_at.is_some_and(|t| t.elapsed() < cfg.jwks_ttl);
        if fresh && let Some(k) = select_key(&st.keys, kid) {
            return Ok(k);
        }
    }
    refresh_jwks(s, cfg, started).await?;
    let st = s.supabase_jwks.state.read().await;
    if st.keys.is_empty() {
        return Err(ApiError::BadGateway(
            "upstream identity provider error".into(),
        ));
    }
    select_key(&st.keys, kid).ok_or_else(|| ApiError::unauthorized("unknown token signing key"))
}

/// Verifies a Supabase access token and returns the identity it asserts.
pub async fn verify_supabase_jwt(s: &AppState, token: &str) -> ApiResult<SupabaseIdentity> {
    let cfg = supabase(s)?;
    if token.is_empty() || token.len() > MAX_TOKEN_LEN {
        return Err(ApiError::unauthorized("malformed access token"));
    }
    let header =
        decode_header(token).map_err(|_| ApiError::unauthorized("malformed access token"))?;
    let alg = header.alg;
    if !matches!(alg, Algorithm::ES256 | Algorithm::RS256) {
        return Err(ApiError::unauthorized("unsupported token algorithm"));
    }
    let jwk = key_for(s, cfg, header.kid.as_deref()).await?;
    let key_matches = match (&jwk.algorithm, alg) {
        (AlgorithmParameters::EllipticCurve(p), Algorithm::ES256) => p.curve == EllipticCurve::P256,
        (AlgorithmParameters::RSA(_), Algorithm::RS256) => true,
        _ => false,
    } && match jwk.common.key_algorithm {
        None => true,
        Some(KeyAlgorithm::ES256) => alg == Algorithm::ES256,
        Some(KeyAlgorithm::RS256) => alg == Algorithm::RS256,
        Some(_) => false,
    };
    if !key_matches {
        return Err(ApiError::unauthorized(
            "token algorithm does not match its key",
        ));
    }
    let key = DecodingKey::from_jwk(&jwk)
        .map_err(|_| ApiError::unauthorized("unusable token signing key"))?;
    let mut validation = Validation::new(alg);
    validation.leeway = LEEWAY_SECS;
    validation.set_issuer(&[cfg.issuer.as_str()]);
    validation.set_audience(&[cfg.audience.as_str()]);
    validation.set_required_spec_claims(&["exp", "sub", "iss", "aud"]);
    let data = decode::<Claims>(token, &key, &validation).map_err(|e| {
        tracing::debug!(error = %e, "Supabase token rejected");
        ApiError::unauthorized("invalid or expired access token")
    })?;
    identity_from(data.claims)
}

/// `POST /auth/supabase/exchange` — trades a Supabase access token for
/// ChronoWeave tokens (signing in, linking a verified email to an existing
/// account, or signing up when registration allows it).
///
/// The administrator role goes to the first account of an empty server
/// (atomically, as with every sign-up) and to the `CHRONOWEAVE_ADMIN_EMAIL`
/// account, but only when the token verified that email (Google, magic
/// link, confirmed sign-up…). An unverified address is just a claim: anyone
/// can sign up with the administrator's email, so it never promotes.
pub async fn exchange(
    State(s): State<AppState>,
    ip: ClientIp,
    headers: HeaderMap,
    ApiJson(req): ApiJson<SupabaseExchangeRequest>,
) -> ApiResult<Json<AuthTokens>> {
    supabase(&s)?;
    let key = format!("supabase-exchange-ip:{}", ip.key());
    if s.limiter
        .is_blocked(&key, EXCHANGE_MAX_FAILURES, EXCHANGE_WINDOW)
    {
        return Err(ApiError::TooManyRequests);
    }
    let identity = match verify_supabase_jwt(&s, req.access_token.trim()).await {
        Ok(id) => id,
        Err(e) => {
            if matches!(e, ApiError::Unauthorized(_)) {
                s.limiter.record_failure(&key);
            }
            return Err(e);
        }
    };
    let policy = signup_policy(&s).await?;
    let promote_if_verified_admin =
        identity.email_verified && s.config.is_admin_email(&identity.email);
    let auth_provider = match identity.provider.as_deref() {
        Some("google") => AuthProvider::Google,
        _ => AuthProvider::Email,
    };
    let user = s
        .store
        .sign_in_supabase(SupabaseSignIn {
            sub: identity.sub,
            email: identity.email,
            email_verified: identity.email_verified,
            display_name: identity.name,
            avatar_url: identity.avatar_url,
            timezone: req
                .timezone
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty()),
            auth_provider,
            policy,
            promote_if_verified_admin,
        })
        .await?;
    let device = Device::resolve(
        req.device_name.as_deref(),
        req.device_kind.as_deref(),
        &headers,
    );
    Ok(Json(
        issue_tokens(&s, user, &device, s.config.refresh_ttl).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn claims(v: Value) -> Claims {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn email_verification_signals() {
        let base = json!({"sub": "u", "email": "a@example.com"});
        assert!(!email_verified(&claims(base.clone())));
        let mut c = base.clone();
        c["email_verified"] = json!(true);
        assert!(email_verified(&claims(c)));
        let mut c = base.clone();
        c["user_metadata"] = json!({"email_verified": true});
        assert!(email_verified(&claims(c)));
        let mut c = base.clone();
        c["user_metadata"] = json!({"email_verified": false});
        c["app_metadata"] = json!({"provider": "email", "providers": ["email"]});
        c["amr"] = json!([{"method": "password", "timestamp": 1}]);
        assert!(!email_verified(&claims(c.clone())));
        c["amr"] = json!([{"method": "otp", "timestamp": 1}]);
        assert!(email_verified(&claims(c.clone())));
        c["amr"] = json!(["magiclink"]);
        assert!(email_verified(&claims(c)));
        let mut c = base.clone();
        c["app_metadata"] = json!({"provider": "phone"});
        c["amr"] = json!([{"method": "otp", "timestamp": 1}]);
        assert!(!email_verified(&claims(c)));
        let mut c = base;
        c["app_metadata"] = json!({"provider": "google"});
        assert!(email_verified(&claims(c)));
    }

    #[test]
    fn identity_requires_email_and_rejects_anonymous() {
        assert!(identity_from(claims(json!({"sub": "u"}))).is_err());
        assert!(identity_from(claims(json!({"sub": "u", "email": "nope"}))).is_err());
        assert!(identity_from(claims(json!({"sub": " ", "email": "a@example.com"}))).is_err());
        assert!(
            identity_from(claims(
                json!({"sub": "u", "email": "a@example.com", "is_anonymous": true})
            ))
            .is_err()
        );
        let id = identity_from(claims(json!({
            "sub": "u", "email": "a@example.com",
            "user_metadata": {"name": "Ana", "picture": "https://x/p.png"}
        })))
        .unwrap();
        assert_eq!(id.name.as_deref(), Some("Ana"));
        assert_eq!(id.avatar_url.as_deref(), Some("https://x/p.png"));
        let id = identity_from(claims(json!({
            "sub": "u", "email": "a@example.com",
            "user_metadata": {"avatar_url": "javascript:alert(1)"}
        })))
        .unwrap();
        assert_eq!(id.avatar_url, None);
    }

    #[test]
    fn jwks_parsing_skips_unusable_keys() {
        let doc = json!({"keys": [
            {"kty": "EC", "crv": "P-256", "kid": "ec", "alg": "ES256", "use": "sig",
             "key_ops": ["verify"], "ext": true,
             "x": "WKn-ZIGevcwGIyyrzFoZNBdaq9_TsqzGl96oc0CWuis",
             "y": "y77t-RvAHRKTsSGdIYUfweuOvwrvDD-Q3Hv5J0fSKbE"},
            {"kty": "oct", "kid": "hs", "k": "c2VjcmV0"},
            {"kty": "EC", "crv": "P-384", "kid": "p384",
             "x": "AAAA", "y": "AAAA"},
            {"kty": "weird"}
        ]});
        let keys = parse_jwks(doc.to_string().as_bytes()).unwrap();
        assert_eq!(keys.len(), 1);
        assert!(select_key(&keys, Some("ec")).is_some());
        assert!(select_key(&keys, None).is_some());
        assert!(select_key(&keys, Some("hs")).is_none());
    }
}
