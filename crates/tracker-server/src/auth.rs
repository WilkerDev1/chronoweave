//! JWT access tokens, opaque rotating refresh tokens, Argon2id passwords,
//! request extractors and a small in-memory failure limiter.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration as StdDuration, Instant};

use argon2::Argon2;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use axum::extract::{FromRequest, FromRequestParts};
use axum::http::request::Parts;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{Duration, Utc};
use jsonwebtoken::{Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, encode};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use tracker_core::api::AuthTokens;
use tracker_core::models::User;
use uuid::Uuid;

use crate::AppState;
use crate::error::{ApiError, ApiResult};

pub const MIN_PASSWORD_LEN: usize = 8;
pub const MAX_PASSWORD_LEN: usize = 1024;

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: Uuid,
    pub iat: i64,
    pub exp: i64,
    pub typ: String,
}

/// JSON body extractor whose rejections use the API error envelope.
#[derive(FromRequest)]
#[from_request(via(axum::Json), rejection(ApiError))]
pub struct ApiJson<T>(pub T);

/// Query extractor with JSON errors.
#[derive(FromRequestParts)]
#[from_request(via(axum::extract::Query), rejection(ApiError))]
pub struct ApiQuery<T>(pub T);

/// Path extractor with JSON errors.
#[derive(FromRequestParts)]
#[from_request(via(axum::extract::Path), rejection(ApiError))]
pub struct ApiPath<T>(pub T);

/// Authenticated caller (from `Authorization: Bearer <access token>`).
#[derive(Debug, Clone, Copy)]
pub struct AuthUser(pub Uuid);

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token =
            bearer(&parts.headers).ok_or_else(|| ApiError::unauthorized("missing bearer token"))?;
        Ok(AuthUser(verify_access_token(state, token)?))
    }
}

pub fn bearer(headers: &axum::http::HeaderMap) -> Option<&str> {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.strip_prefix("Bearer ")
                .or_else(|| v.strip_prefix("bearer "))
        })
        .map(str::trim)
        .filter(|t| !t.is_empty())
}

pub fn verify_access_token(state: &AppState, token: &str) -> ApiResult<Uuid> {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.leeway = 30;
    let data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(&state.config.jwt_secret),
        &validation,
    )
    .map_err(|_| ApiError::unauthorized("invalid or expired access token"))?;
    if data.claims.typ != "access" {
        return Err(ApiError::unauthorized("wrong token type"));
    }
    Ok(data.claims.sub)
}

pub fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

pub fn sha256_b64(input: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(input))
}

/// Refresh tokens are stored only as SHA-256 hashes.
pub fn hash_refresh_token(token: &str) -> String {
    sha256_b64(token.as_bytes())
}

/// Pairing codes are peppered with the server secret so a database leak
/// alone does not reveal active codes.
pub fn hash_pairing_code(state: &AppState, code: &str) -> String {
    let mut h = Sha256::new();
    h.update(&state.config.jwt_secret);
    h.update(b":wear-pair:");
    h.update(code.as_bytes());
    URL_SAFE_NO_PAD.encode(h.finalize())
}

/// Issues an access JWT plus a new refresh token (persisted hashed).
pub async fn issue_tokens(
    state: &AppState,
    user: User,
    device_name: Option<&str>,
    refresh_ttl: Duration,
) -> ApiResult<AuthTokens> {
    let refresh = random_token(32);
    state
        .store
        .store_refresh_token(
            user.id,
            &hash_refresh_token(&refresh),
            None,
            device_name,
            Utc::now() + refresh_ttl,
        )
        .await?;
    Ok(AuthTokens {
        access_token: access_token(state, user.id)?,
        refresh_token: refresh,
        token_type: "Bearer".into(),
        expires_in: state.config.access_ttl.num_seconds(),
        user,
    })
}

pub fn access_token(state: &AppState, user_id: Uuid) -> ApiResult<String> {
    let now = Utc::now();
    let claims = Claims {
        sub: user_id,
        iat: now.timestamp(),
        exp: (now + state.config.access_ttl).timestamp(),
        typ: "access".into(),
    };
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(&state.config.jwt_secret),
    )
    .map_err(|e| ApiError::Internal(format!("token signing failed: {e}")))
}

pub fn validate_password(password: &str) -> ApiResult<()> {
    let len = password.chars().count();
    if len < MIN_PASSWORD_LEN {
        return Err(ApiError::validation(
            "password",
            format!("must be at least {MIN_PASSWORD_LEN} characters"),
        ));
    }
    if password.len() > MAX_PASSWORD_LEN {
        return Err(ApiError::validation("password", "is too long"));
    }
    Ok(())
}

/// Concurrent Argon2id computations (each uses ~19 MiB): bounds memory on
/// small hosts (the CT runs with `MemoryMax=448M`).
pub const ARGON2_MAX_CONCURRENCY: usize = 4;
static ARGON2_PERMITS: Semaphore = Semaphore::const_new(ARGON2_MAX_CONCURRENCY);

/// Hash verified when the account is unknown or has no password, so a failed
/// login always costs one Argon2id verification (no timing oracle).
static DUMMY_HASH: OnceLock<String> = OnceLock::new();

fn argon2_hash(password: &[u8]) -> ApiResult<String> {
    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);
    let salt = SaltString::encode_b64(&salt).map_err(|e| ApiError::Internal(e.to_string()))?;
    Argon2::default()
        .hash_password(password, &salt)
        .map(|h| h.to_string())
        .map_err(|e| ApiError::Internal(e.to_string()))
}

fn dummy_hash() -> &'static str {
    DUMMY_HASH.get_or_init(|| {
        argon2_hash(random_token(24).as_bytes()).unwrap_or_else(|_| {
            // Unreachable in practice; any parseable PHC string works.
            "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$ZHVtbXlkdW1teWR1bW15ZHVtbXlkdW1teWR1bW15ZHU".into()
        })
    })
}

async fn with_argon2<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> ApiResult<T> {
    let _permit = ARGON2_PERMITS
        .acquire()
        .await
        .map_err(|e| ApiError::Internal(e.to_string()))?;
    tokio::task::spawn_blocking(job)
        .await
        .map_err(|e| ApiError::Internal(e.to_string()))
}

/// Argon2id hash (blocking pool, at most [`ARGON2_MAX_CONCURRENCY`] at once).
pub async fn hash_password(password: String) -> ApiResult<String> {
    with_argon2(move || argon2_hash(password.as_bytes())).await?
}

fn argon2_verify(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash).is_ok_and(|parsed| {
        Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok()
    })
}

pub async fn verify_password(password: String, hash: String) -> bool {
    with_argon2(move || argon2_verify(&password, &hash))
        .await
        .unwrap_or(false)
}

/// Verifies against `hash`, or against a dummy hash when there is none, so
/// unknown accounts take as long as wrong passwords. `false` without a hash.
pub async fn verify_password_constant_time(password: String, hash: Option<String>) -> bool {
    with_argon2(move || match hash {
        Some(h) => argon2_verify(&password, &h),
        None => {
            let _ = argon2_verify(&password, dummy_hash());
            false
        }
    })
    .await
    .unwrap_or(false)
}

/// Keys tracked by a [`RateLimiter`] before the oldest are evicted.
pub const RATE_LIMITER_MAX_KEYS: usize = 10_000;

/// Sliding-window event counter (per key) for failed logins, pairing
/// attempts and rate-limited endpoints. Memory is bounded: past
/// [`RATE_LIMITER_MAX_KEYS`] keys, expired and then least recently used
/// keys are evicted, so spraying unique keys cannot exhaust RAM.
#[derive(Debug, Default)]
pub struct RateLimiter {
    failures: Mutex<HashMap<String, VecDeque<Instant>>>,
}

/// Longest window any caller uses; older events are always irrelevant.
const LIMITER_MAX_WINDOW: StdDuration = StdDuration::from_secs(3600);

impl RateLimiter {
    /// `true` when `key` already has `max` events within `window`.
    pub fn is_blocked(&self, key: &str, max: usize, window: StdDuration) -> bool {
        let mut map = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        let Some(q) = map.get_mut(key) else {
            return false;
        };
        while q.front().is_some_and(|t| t.elapsed() > window) {
            q.pop_front();
        }
        q.len() >= max
    }

    pub fn record_failure(&self, key: &str) {
        let mut map = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        if !map.contains_key(key) && map.len() >= RATE_LIMITER_MAX_KEYS {
            Self::evict(&mut map);
        }
        let q = map.entry(key.to_string()).or_default();
        q.push_back(Instant::now());
        // A single key never holds more than a window's worth of events.
        while q.len() > 1024 {
            q.pop_front();
        }
    }

    /// Records one event and returns `false` when the key is over `max`
    /// events within `window` (the event is then not recorded).
    pub fn check_and_record(&self, key: &str, max: usize, window: StdDuration) -> bool {
        if self.is_blocked(key, max, window) {
            return false;
        }
        self.record_failure(key);
        true
    }

    pub fn clear(&self, key: &str) {
        self.failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(key);
    }

    /// Number of tracked keys.
    pub fn len(&self) -> usize {
        self.failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn evict(map: &mut HashMap<String, VecDeque<Instant>>) {
        map.retain(|_, q| q.back().is_some_and(|t| t.elapsed() < LIMITER_MAX_WINDOW));
        let target = RATE_LIMITER_MAX_KEYS * 9 / 10;
        if map.len() <= target {
            return;
        }
        let mut by_age: Vec<(Instant, String)> = map
            .iter()
            .filter_map(|(k, q)| q.back().map(|t| (*t, k.clone())))
            .collect();
        by_age.sort_unstable_by_key(|(t, _)| *t);
        let excess = map.len() - target;
        for (_, k) in by_age.into_iter().take(excess) {
            map.remove(&k);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limiter_blocks_after_max() {
        let l = RateLimiter::default();
        for _ in 0..3 {
            assert!(!l.is_blocked("k", 3, StdDuration::from_secs(60)));
            l.record_failure("k");
        }
        assert!(l.is_blocked("k", 3, StdDuration::from_secs(60)));
        l.clear("k");
        assert!(!l.is_blocked("k", 3, StdDuration::from_secs(60)));
        assert!(l.check_and_record("r", 2, StdDuration::from_secs(60)));
        assert!(l.check_and_record("r", 2, StdDuration::from_secs(60)));
        assert!(!l.check_and_record("r", 2, StdDuration::from_secs(60)));
    }

    #[test]
    fn limiter_memory_is_bounded() {
        let l = RateLimiter::default();
        for i in 0..(RATE_LIMITER_MAX_KEYS + 500) {
            l.record_failure(&format!("spray-{i}"));
        }
        assert!(l.len() <= RATE_LIMITER_MAX_KEYS);
        // The newest keys survive eviction.
        assert!(l.is_blocked(
            &format!("spray-{}", RATE_LIMITER_MAX_KEYS + 499),
            1,
            StdDuration::from_secs(60)
        ));
    }

    #[tokio::test]
    async fn constant_time_verify_rejects_missing_hash() {
        assert!(!verify_password_constant_time("whatever-pass".into(), None).await);
        let h = hash_password("correct horse".into()).await.unwrap();
        assert!(verify_password_constant_time("correct horse".into(), Some(h.clone())).await);
        assert!(!verify_password_constant_time("wrong".into(), Some(h)).await);
    }
}
