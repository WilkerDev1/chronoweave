//! Runtime configuration from environment variables.

use std::path::{Path, PathBuf};

use chrono::Duration;
use rand::RngCore;

/// Webview origins of the Tauri apps: Linux/macOS, then Android (and its
/// `useHttpsScheme` variant).
const NATIVE_APP_ORIGINS: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

#[derive(Debug, Clone)]
pub struct GoogleConfig {
    pub client_id: String,
    pub client_secret: Option<String>,
    pub redirect_uri: Option<String>,
}

impl GoogleConfig {
    /// The browser Authorization Code + PKCE flow needs the secret and redirect URI.
    pub fn code_flow_enabled(&self) -> bool {
        self.client_secret.is_some() && self.redirect_uri.is_some()
    }
}

/// Supabase Auth (GoTrue) — or any OIDC-style issuer publishing a JWKS with
/// ES256/RS256 keys — whose access tokens are exchanged for ChronoWeave
/// sessions at `POST /auth/supabase/exchange`.
#[derive(Debug, Clone)]
pub struct SupabaseConfig {
    /// Project URL without trailing `/` (`SUPABASE_URL`).
    pub url: String,
    /// Public anon key advertised to clients (`SUPABASE_ANON_KEY`).
    pub anon_key: String,
    /// `SUPABASE_JWKS_URL` (default `{url}/auth/v1/.well-known/jwks.json`).
    pub jwks_url: String,
    /// Expected `iss` (`SUPABASE_ISSUER`, default `{url}/auth/v1`).
    pub issuer: String,
    /// Expected `aud` (`SUPABASE_AUDIENCE`, default `authenticated`).
    pub audience: String,
    /// Google sign-in is offered through Supabase (`SUPABASE_GOOGLE_ENABLED`,
    /// default `true`).
    pub google_enabled: bool,
    /// How long a fetched JWKS is trusted before it is fetched again.
    pub jwks_ttl: std::time::Duration,
    /// Minimum time between JWKS fetches forced by an unknown `kid`, so
    /// tokens with random key ids cannot make the server hammer the issuer.
    pub jwks_refresh_cooldown: std::time::Duration,
}

impl SupabaseConfig {
    /// Settings for project `url` with the default JWKS URL, issuer and audience.
    pub fn new(url: &str, anon_key: impl Into<String>) -> Self {
        let url = url.trim().trim_end_matches('/').to_string();
        Self {
            jwks_url: format!("{url}/auth/v1/.well-known/jwks.json"),
            issuer: format!("{url}/auth/v1"),
            audience: "authenticated".into(),
            anon_key: anon_key.into(),
            google_enabled: true,
            jwks_ttl: std::time::Duration::from_secs(15 * 60),
            jwks_refresh_cooldown: std::time::Duration::from_secs(30),
            url,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Config {
    pub bind: String,
    pub db_path: PathBuf,
    pub jwt_secret: Vec<u8>,
    pub web_dir: Option<PathBuf>,
    pub google: Option<GoogleConfig>,
    /// Allowed CORS origins; `None` = any origin (bearer tokens, no cookies).
    pub cors_origins: Option<Vec<String>>,
    /// Public origin (e.g. `https://chronoweave.example`), used as the default
    /// CORS origin and to decide whether cookies need `Secure`.
    pub public_url: Option<String>,
    /// Trust `X-Forwarded-For` from any peer (otherwise only from loopback,
    /// i.e. a local reverse proxy such as Caddy).
    pub trust_proxy: bool,
    /// Maximum `/backup/restore` body size in bytes.
    pub max_restore_bytes: usize,
    pub access_ttl: Duration,
    pub refresh_ttl: Duration,
    pub wear_refresh_ttl: Duration,
    pub wear_pair_ttl: Duration,
    pub google_auth_url: String,
    pub google_token_url: String,
    pub google_tokeninfo_url: String,
    /// `CHRONOWEAVE_ADMIN_EMAIL`: an existing account with this email (any
    /// case) is promoted to administrator at startup. Sign-ups never become
    /// administrator by email. When unset, the first account created on an
    /// empty server becomes one.
    pub admin_email: Option<String>,
    /// How often an open SSE stream re-checks that its account and session
    /// are still valid (default 20 s, the keep-alive interval).
    pub events_session_check: std::time::Duration,
    /// Supabase Auth, when `SUPABASE_URL` and `SUPABASE_ANON_KEY` are set.
    pub supabase: Option<SupabaseConfig>,
}

impl Config {
    /// Defaults suitable for tests: explicit DB path and secret, no Google.
    pub fn new(db_path: impl Into<PathBuf>, jwt_secret: Vec<u8>) -> Self {
        Self {
            bind: "0.0.0.0:4311".into(),
            db_path: db_path.into(),
            jwt_secret,
            web_dir: None,
            google: None,
            cors_origins: None,
            public_url: None,
            trust_proxy: false,
            max_restore_bytes: DEFAULT_MAX_RESTORE_MIB * 1024 * 1024,
            access_ttl: Duration::minutes(15),
            refresh_ttl: Duration::days(30),
            wear_refresh_ttl: Duration::days(180),
            wear_pair_ttl: Duration::minutes(5),
            google_auth_url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            google_token_url: "https://oauth2.googleapis.com/token".into(),
            google_tokeninfo_url: "https://oauth2.googleapis.com/tokeninfo".into(),
            admin_email: None,
            events_session_check: std::time::Duration::from_secs(20),
            supabase: None,
        }
    }

    /// Reads the configuration from the process environment. `CHRONOWEAVE_*`
    /// names are primary (the packaging contract); `TRACKER_*` names are
    /// accepted as fallbacks:
    ///
    /// | primary | fallback | meaning |
    /// |---|---|---|
    /// | `CHRONOWEAVE_BIND` | `TRACKER_BIND` | listen address |
    /// | `CHRONOWEAVE_DATABASE_URL` / `CHRONOWEAVE_DATA_DIR` | `TRACKER_DB_PATH` | SQLite file (`sqlite://` URL, or `$DATA_DIR/tracker.db`) |
    /// | `CHRONOWEAVE_WEB_DIR` | `TRACKER_WEB_DIR` | built web client |
    /// | `CHRONOWEAVE_JWT_SECRET` | `TRACKER_JWT_SECRET` | signing key (≥ 32 chars) |
    /// | `CHRONOWEAVE_PUBLIC_URL` | — | public origin (default CORS origin) |
    /// | `CHRONOWEAVE_CORS_ORIGINS` | `TRACKER_CORS_ORIGINS` | comma-separated origins (`*` = any) |
    /// | `CHRONOWEAVE_TRUST_PROXY` | `TRACKER_TRUST_PROXY` | trust `X-Forwarded-For` from any peer |
    /// | `CHRONOWEAVE_MAX_RESTORE_MIB` | `TRACKER_MAX_RESTORE_MIB` | restore body limit (default 64) |
    /// | `CHRONOWEAVE_ACCESS_TTL_MINUTES` | `TRACKER_ACCESS_TTL_MINUTES` | access token lifetime (1–1440) |
    /// | `CHRONOWEAVE_ADMIN_EMAIL` | — | existing account promoted to administrator at startup |
    /// | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | — | Google sign-in |
    /// | `SUPABASE_URL`, `SUPABASE_ANON_KEY` | — | Supabase Auth (both required) |
    /// | `SUPABASE_JWKS_URL`, `SUPABASE_ISSUER`, `SUPABASE_AUDIENCE` | — | overrides (defaults derived from `SUPABASE_URL`) |
    /// | `SUPABASE_GOOGLE_ENABLED` | — | advertise Google via Supabase (default `true`) |
    ///
    /// When no JWT secret is configured a random one is generated once and
    /// persisted next to the database (`jwt_secret`, mode 0600) so tokens
    /// survive restarts.
    pub fn from_env() -> Result<Self, String> {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    /// [`Config::from_env`] with an injectable variable source (tests).
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let var = |k: &str| {
            lookup(k)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let var2 = |primary: &str, fallback: &str| var(primary).or_else(|| var(fallback));

        let db_path = if let Some(url) = var("CHRONOWEAVE_DATABASE_URL") {
            sqlite_path_from_url(&url)?
        } else if let Some(dir) = var("CHRONOWEAVE_DATA_DIR") {
            PathBuf::from(dir).join("tracker.db")
        } else {
            PathBuf::from(var("TRACKER_DB_PATH").unwrap_or_else(|| "./data/tracker.db".into()))
        };
        let jwt_secret = match var2("CHRONOWEAVE_JWT_SECRET", "TRACKER_JWT_SECRET") {
            Some(s) if s.len() >= 32 => s.into_bytes(),
            Some(_) => return Err("CHRONOWEAVE_JWT_SECRET must be at least 32 characters".into()),
            None => load_or_create_secret(db_path.parent().unwrap_or(Path::new(".")))?,
        };
        let mut cfg = Self::new(db_path, jwt_secret);
        if let Some(b) = var2("CHRONOWEAVE_BIND", "TRACKER_BIND") {
            cfg.bind = b;
        }
        cfg.web_dir = var2("CHRONOWEAVE_WEB_DIR", "TRACKER_WEB_DIR").map(PathBuf::from);
        cfg.public_url = var("CHRONOWEAVE_PUBLIC_URL").map(|u| u.trim_end_matches('/').to_string());
        cfg.cors_origins = match var2("CHRONOWEAVE_CORS_ORIGINS", "TRACKER_CORS_ORIGINS") {
            Some(v) if v == "*" => None,
            Some(v) => Some(
                v.split(',')
                    .map(|s| s.trim().trim_end_matches('/').to_string())
                    .filter(|s| !s.is_empty())
                    .collect(),
            ),
            None => cfg
                .public_url
                .as_ref()
                .and_then(|u| origin_of(u))
                .map(|o| vec![o]),
        };
        // The desktop and Android apps call the API cross-origin from their own
        // webview; a restricted list must still let them in.
        if let Some(origins) = cfg.cors_origins.as_mut() {
            for native in NATIVE_APP_ORIGINS {
                if !origins.iter().any(|o| o == native) {
                    origins.push(native.to_string());
                }
            }
        }
        cfg.trust_proxy = var2("CHRONOWEAVE_TRUST_PROXY", "TRACKER_TRUST_PROXY").is_some_and(|v| {
            matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on")
        });
        if let Some(mib) = var2("CHRONOWEAVE_MAX_RESTORE_MIB", "TRACKER_MAX_RESTORE_MIB") {
            let mib: usize = mib
                .parse()
                .map_err(|_| "CHRONOWEAVE_MAX_RESTORE_MIB must be a whole number".to_string())?;
            cfg.max_restore_bytes = mib.clamp(1, MAX_RESTORE_MIB_CAP) * 1024 * 1024;
        }
        if let Some(mins) = var2(
            "CHRONOWEAVE_ACCESS_TTL_MINUTES",
            "TRACKER_ACCESS_TTL_MINUTES",
        )
        .and_then(|v| v.parse::<i64>().ok())
        {
            cfg.access_ttl = Duration::minutes(mins.clamp(1, 1440));
        }
        cfg.admin_email = var("CHRONOWEAVE_ADMIN_EMAIL").map(|e| e.to_lowercase());
        cfg.google = var("GOOGLE_CLIENT_ID").map(|client_id| GoogleConfig {
            client_id,
            client_secret: var("GOOGLE_CLIENT_SECRET"),
            redirect_uri: var("GOOGLE_REDIRECT_URI"),
        });
        if let (Some(url), Some(anon_key)) = (var("SUPABASE_URL"), var("SUPABASE_ANON_KEY")) {
            let mut sb = SupabaseConfig::new(&url, anon_key);
            if let Some(v) = var("SUPABASE_JWKS_URL") {
                sb.jwks_url = v;
            }
            if let Some(v) = var("SUPABASE_ISSUER") {
                sb.issuer = v.trim_end_matches('/').to_string();
            }
            if let Some(v) = var("SUPABASE_AUDIENCE") {
                sb.audience = v;
            }
            if let Some(v) = var("SUPABASE_GOOGLE_ENABLED") {
                sb.google_enabled = !matches!(
                    v.to_ascii_lowercase().as_str(),
                    "0" | "false" | "no" | "off"
                );
            }
            cfg.supabase = Some(sb);
        }
        Ok(cfg)
    }

    /// Whether `email` is the configured bootstrap administrator.
    pub fn is_admin_email(&self, email: &str) -> bool {
        self.admin_email
            .as_deref()
            .is_some_and(|a| a.eq_ignore_ascii_case(email.trim()))
    }

    /// Whether browser cookies must carry `Secure` (public origin is HTTPS).
    pub fn secure_cookies(&self) -> bool {
        let redirect_https = self
            .google
            .as_ref()
            .and_then(|g| g.redirect_uri.as_deref())
            .is_some_and(|u| u.starts_with("https://"));
        redirect_https
            || self
                .public_url
                .as_deref()
                .is_some_and(|u| u.starts_with("https://"))
    }
}

/// Default restore body limit (fits the 448 MiB `MemoryMax` of the CT).
pub const DEFAULT_MAX_RESTORE_MIB: usize = 64;
/// Upper bound accepted from the environment.
pub const MAX_RESTORE_MIB_CAP: usize = 1024;

/// `sqlite:///abs/path.db?mode=rwc`, `sqlite://rel.db`, `sqlite:path.db` or a
/// bare path → filesystem path (query parameters are ignored).
pub fn sqlite_path_from_url(url: &str) -> Result<PathBuf, String> {
    let rest = url
        .strip_prefix("sqlite://")
        .or_else(|| url.strip_prefix("sqlite:"))
        .unwrap_or(url);
    let path = rest.split(['?', '#']).next().unwrap_or_default();
    if path.is_empty() || path == ":memory:" {
        return Err(format!(
            "CHRONOWEAVE_DATABASE_URL must point to a database file (got {url:?})"
        ));
    }
    Ok(PathBuf::from(path))
}

/// `https://host:port/path` → `https://host:port`.
fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let host = rest.split('/').next().filter(|h| !h.is_empty())?;
    Some(format!("{scheme}://{host}"))
}

fn load_or_create_secret(dir: &Path) -> Result<Vec<u8>, String> {
    let path = dir.join("jwt_secret");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let s = existing.trim();
        if s.len() >= 32 {
            return Ok(s.as_bytes().to_vec());
        }
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let mut bytes = [0u8; 48];
    rand::rng().fill_bytes(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    write_private(&path, &hex).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    tracing::info!(path = %path.display(), "generated a new JWT secret");
    Ok(hex.into_bytes())
}

#[cfg(unix)]
fn write_private(path: &Path, contents: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(contents.as_bytes())
}

#[cfg(not(unix))]
fn write_private(path: &Path, contents: &str) -> std::io::Result<()> {
    std::fs::write(path, contents)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn cfg(vars: &[(&str, &str)]) -> Result<Config, String> {
        let map: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Config::from_lookup(|k| map.get(k).cloned())
    }

    const SECRET: &str = "0123456789abcdef0123456789abcdef0123";

    #[test]
    fn database_url_forms() {
        assert_eq!(
            sqlite_path_from_url("sqlite:///var/lib/chronoweave/tracker.db?mode=rwc").unwrap(),
            PathBuf::from("/var/lib/chronoweave/tracker.db")
        );
        assert_eq!(
            sqlite_path_from_url("sqlite:data/t.db").unwrap(),
            PathBuf::from("data/t.db")
        );
        assert_eq!(
            sqlite_path_from_url("/tmp/x.db").unwrap(),
            PathBuf::from("/tmp/x.db")
        );
        assert!(sqlite_path_from_url("sqlite::memory:").is_err());
    }

    #[test]
    fn chronoweave_names_win_over_tracker_names() {
        let c = cfg(&[
            ("CHRONOWEAVE_BIND", "127.0.0.1:1"),
            ("TRACKER_BIND", "127.0.0.1:2"),
            (
                "CHRONOWEAVE_DATABASE_URL",
                "sqlite:///srv/cw/tracker.db?mode=rwc",
            ),
            ("CHRONOWEAVE_DATA_DIR", "/ignored"),
            ("CHRONOWEAVE_JWT_SECRET", SECRET),
            ("CHRONOWEAVE_PUBLIC_URL", "https://cw.example.ts.net/"),
            ("CHRONOWEAVE_ACCESS_TTL_MINUTES", "999999"),
            ("CHRONOWEAVE_MAX_RESTORE_MIB", "16"),
        ])
        .unwrap();
        assert_eq!(c.bind, "127.0.0.1:1");
        assert_eq!(c.db_path, PathBuf::from("/srv/cw/tracker.db"));
        assert_eq!(
            c.cors_origins,
            Some(vec![
                "https://cw.example.ts.net".to_string(),
                "tauri://localhost".to_string(),
                "http://tauri.localhost".to_string(),
                "https://tauri.localhost".to_string(),
            ])
        );
        assert_eq!(c.access_ttl, Duration::minutes(1440));
        assert_eq!(c.max_restore_bytes, 16 * 1024 * 1024);
        assert!(c.secure_cookies());
        assert!(!c.trust_proxy);

        let c = cfg(&[
            ("TRACKER_BIND", "127.0.0.1:2"),
            ("CHRONOWEAVE_DATA_DIR", "/srv/data"),
            ("TRACKER_JWT_SECRET", SECRET),
            ("TRACKER_CORS_ORIGINS", "*"),
            ("TRACKER_ACCESS_TTL_MINUTES", "0"),
            ("CHRONOWEAVE_TRUST_PROXY", "true"),
        ])
        .unwrap();
        assert_eq!(c.bind, "127.0.0.1:2");
        assert_eq!(c.db_path, PathBuf::from("/srv/data/tracker.db"));
        assert_eq!(c.cors_origins, None);
        assert_eq!(c.access_ttl, Duration::minutes(1));
        assert_eq!(c.max_restore_bytes, 64 * 1024 * 1024);
        assert!(c.trust_proxy);
        assert!(cfg(&[("CHRONOWEAVE_JWT_SECRET", "short")]).is_err());
    }

    #[test]
    fn supabase_needs_url_and_anon_key() {
        let base = [("CHRONOWEAVE_JWT_SECRET", SECRET)];
        assert!(cfg(&base).unwrap().supabase.is_none());
        let only_url = [base[0], ("SUPABASE_URL", "https://x.supabase.co")];
        assert!(cfg(&only_url).unwrap().supabase.is_none());
        let empty_key = [only_url[0], only_url[1], ("SUPABASE_ANON_KEY", "  ")];
        assert!(cfg(&empty_key).unwrap().supabase.is_none());

        let sb = cfg(&[
            base[0],
            ("SUPABASE_URL", "https://x.supabase.co/"),
            ("SUPABASE_ANON_KEY", "anon"),
        ])
        .unwrap()
        .supabase
        .unwrap();
        assert_eq!(sb.url, "https://x.supabase.co");
        assert_eq!(sb.anon_key, "anon");
        assert_eq!(
            sb.jwks_url,
            "https://x.supabase.co/auth/v1/.well-known/jwks.json"
        );
        assert_eq!(sb.issuer, "https://x.supabase.co/auth/v1");
        assert_eq!(sb.audience, "authenticated");
        assert!(sb.google_enabled);

        let sb = cfg(&[
            base[0],
            ("SUPABASE_URL", "https://auth.example.com"),
            ("SUPABASE_ANON_KEY", "anon"),
            ("SUPABASE_JWKS_URL", "https://auth.example.com/jwks"),
            ("SUPABASE_ISSUER", "https://auth.example.com/"),
            ("SUPABASE_AUDIENCE", "chronoweave"),
            ("SUPABASE_GOOGLE_ENABLED", "false"),
        ])
        .unwrap()
        .supabase
        .unwrap();
        assert_eq!(sb.jwks_url, "https://auth.example.com/jwks");
        assert_eq!(sb.issuer, "https://auth.example.com");
        assert_eq!(sb.audience, "chronoweave");
        assert!(!sb.google_enabled);
    }
}
