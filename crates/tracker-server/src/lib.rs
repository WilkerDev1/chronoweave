//! # tracker-server
//!
//! Single-binary Axum server: REST API, per-user SSE, delta sync, Wear OS
//! compact endpoints and (optionally) the web SPA. Storage is one SQLite file.
//!
//! Use [`build_app`] to obtain the router (integration tests drive it with
//! `tower::ServiceExt::oneshot`).

pub mod auth;
pub mod config;
pub mod error;
pub mod routes;

use std::sync::Arc;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::http::{HeaderValue, Method, Request, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{delete, get, patch, post};
use tower_http::compression::CompressionLayer;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;
use tracker_storage::Store;

pub use config::{Config, GoogleConfig, SupabaseConfig};
use error::ApiError;
use routes::{
    account as acc, admin as adm, auth as a, catalog as c, entries as e, google as g,
    insights as i, pomodoro as p, supabase as sb,
};

/// 25 MiB attachment + multipart overhead.
const UPLOAD_BODY_LIMIT: usize = 26 * 1024 * 1024;
/// Default JSON body limit. Backups (attachments inlined as base64) use
/// [`Config::max_restore_bytes`] instead (default 64 MiB).
const JSON_BODY_LIMIT: usize = 8 * 1024 * 1024;

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub config: Arc<Config>,
    pub http: reqwest::Client,
    pub limiter: Arc<auth::RateLimiter>,
    /// Cached JWKS of the Supabase issuer.
    pub supabase_jwks: Arc<routes::supabase::JwksCache>,
}

impl AppState {
    /// Fails (instead of panicking) when the HTTP client for Google cannot
    /// be initialised, e.g. without a usable TLS backend.
    pub fn new(store: Store, config: Config) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .connect_timeout(std::time::Duration::from_secs(5))
            .user_agent(concat!("chronoweave-server/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("cannot initialise the HTTP client: {e}"))?;
        Ok(Self {
            store,
            config: Arc::new(config),
            http,
            limiter: Arc::new(auth::RateLimiter::default()),
            supabase_jwks: Arc::default(),
        })
    }
}

async fn health(axum::extract::State(s): axum::extract::State<AppState>) -> impl IntoResponse {
    match s.store.ping().await {
        Ok(()) => (
            StatusCode::OK,
            axum::Json(serde_json::json!({ "status": "ok", "version": env!("CARGO_PKG_VERSION") })),
        ),
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            axum::Json(serde_json::json!({ "status": "degraded" })),
        ),
    }
}

async fn api_not_found() -> ApiError {
    ApiError::NotFound("no such API route".into())
}

fn api_router(config: &Config) -> Router<AppState> {
    Router::new()
        // auth
        .route("/auth/providers", get(a::providers))
        .route("/auth/register", post(a::register))
        .route("/auth/login", post(a::login))
        .route("/auth/refresh", post(a::refresh))
        .route("/auth/logout", post(a::logout))
        .route("/auth/me", get(a::me))
        .route("/auth/google/start", get(g::start))
        .route("/auth/google/callback", get(g::callback))
        .route("/auth/google/id-token", post(g::id_token))
        .route("/auth/google/link", post(g::link))
        .route("/auth/supabase/exchange", post(sb::exchange))
        .route("/auth/wear-pair/create", post(a::wear_pair_create))
        .route("/auth/wear-pair/exchange", post(a::wear_pair_exchange))
        .route("/wear/pair", post(a::wear_pair_exchange))
        // account (self-service)
        .route("/account", delete(acc::delete_account))
        .route("/account/profile", patch(acc::update_profile))
        .route("/account/password", post(acc::change_password))
        .route("/account/google/link/start", post(g::link_start))
        .route("/account/google/unlink", post(acc::unlink_google))
        .route("/account/sessions", get(acc::sessions))
        .route(
            "/account/sessions/revoke-others",
            post(acc::revoke_other_sessions),
        )
        .route("/account/sessions/{id}", delete(acc::revoke_session))
        // administration (metadata and aggregates only)
        .route("/admin/overview", get(adm::overview))
        .route("/admin/config", patch(adm::update_config))
        .route("/admin/users", get(adm::users))
        .route(
            "/admin/users/{id}",
            patch(adm::update_user).delete(adm::delete_user),
        )
        .route(
            "/admin/users/{id}/reset-password",
            post(adm::reset_password),
        )
        // catalog
        .route("/catalog", get(c::catalog))
        .route("/clients", get(c::clients::list).post(c::clients::create))
        .route(
            "/clients/{id}",
            patch(c::clients::update).delete(c::clients::delete),
        )
        .route(
            "/projects",
            get(c::projects::list).post(c::projects::create),
        )
        .route(
            "/projects/{id}",
            patch(c::projects::update).delete(c::projects::delete),
        )
        .route("/projects/{id}/journal", get(e::project_journal))
        .route("/tasks", get(c::tasks::list).post(c::tasks::create))
        .route(
            "/tasks/{id}",
            patch(c::tasks::update).delete(c::tasks::delete),
        )
        .route("/tags", get(c::tags::list).post(c::tags::create))
        .route("/tags/{id}", patch(c::tags::update).delete(c::tags::delete))
        .route(
            "/quick-activities",
            get(c::quick_activities::list).post(c::quick_activities::create),
        )
        .route(
            "/quick-activities/{id}",
            patch(c::quick_activities::update).delete(c::quick_activities::delete),
        )
        // timers
        .route("/timers", get(e::list_timers))
        .route("/timers/start", post(e::start_timer))
        .route("/timers/{id}/pause", post(e::pause_timer))
        .route("/timers/{id}/resume", post(e::resume_timer))
        .route("/timers/{id}/stop", post(e::stop_timer))
        // pomodoro (the focus block is a normal timer; breaks are not logged)
        .route("/pomodoro", get(p::get_pomodoro))
        .route("/pomodoro/start", post(p::start_pomodoro))
        .route("/pomodoro/break", post(p::start_break))
        .route("/pomodoro/skip", post(p::skip_break))
        .route("/pomodoro/reset", post(p::reset))
        // entries
        .route("/entries", get(e::list_entries).post(e::create_entry))
        .route(
            "/entries/{id}",
            get(e::get_entry)
                .patch(e::update_entry)
                .delete(e::delete_entry),
        )
        .route("/entries/{id}/restore", post(e::restore_entry))
        .route("/entries/{id}/split", post(e::split_entry))
        .route(
            "/entries/{id}/attachments",
            get(e::list_attachments)
                .post(e::upload_attachment)
                .layer(DefaultBodyLimit::max(UPLOAD_BODY_LIMIT)),
        )
        .route("/trash", get(e::trash))
        .route("/descriptions", get(e::descriptions))
        // attachments
        .route(
            "/attachments/{id}",
            axum::routing::delete(e::delete_attachment),
        )
        .route("/attachments/{id}/content", get(e::download_attachment))
        .route("/attachments/{id}/restore", post(e::restore_attachment))
        // goals
        .route("/goals", get(i::list_goals).post(i::create_goal))
        .route("/goals/progress", get(i::goals_progress))
        .route("/goals/{id}", patch(i::update_goal).delete(i::delete_goal))
        // reports & settings
        .route("/reports/analytics", get(i::analytics))
        .route("/reports/export.csv", get(i::export_csv))
        .route("/reports/attachments", get(i::report_attachments))
        .route("/settings", get(i::get_settings).put(i::put_settings))
        // backup & sync
        .route("/backup", get(i::backup))
        .route(
            "/backup/restore",
            post(i::restore_backup).layer(DefaultBodyLimit::max(config.max_restore_bytes)),
        )
        .route("/sync/pull", post(i::sync_pull))
        .route("/sync/push", post(i::sync_push))
        .route("/events", get(i::events))
        // wear os
        .route("/wear/snapshot", get(i::wear_snapshot))
        .route("/wear/action", post(i::wear_action))
        .fallback(api_not_found)
}

fn cors(config: &Config) -> CorsLayer {
    let base = CorsLayer::new()
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            header::HeaderName::from_static("idempotency-key"),
        ])
        .max_age(std::time::Duration::from_secs(3600));
    match &config.cors_origins {
        Some(origins) => {
            let list: Vec<HeaderValue> = origins
                .iter()
                .filter_map(|o| HeaderValue::from_str(o).ok())
                .collect();
            base.allow_origin(AllowOrigin::list(list))
        }
        None => base.allow_origin(Any),
    }
}

/// Grants the administrator role to the `CHRONOWEAVE_ADMIN_EMAIL` account
/// if it exists (run at startup). Password and Google sign-ups never grant
/// it by email; Supabase sign-in does only for a verified email (see
/// `routes::supabase::exchange`). Returns whether an account was promoted
/// or already admin.
pub async fn bootstrap_admin(state: &AppState) -> Result<bool, String> {
    let Some(email) = state.config.admin_email.as_deref() else {
        return Ok(false);
    };
    let user = state
        .store
        .promote_admin_by_email(email)
        .await
        .map_err(|e| format!("cannot promote {email}: {e}"))?;
    Ok(user.is_some())
}

/// How often due Pomodoro blocks and breaks are closed.
pub const POMODORO_SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(1);

/// Resolves due Pomodoro sessions now (startup: the server may have been
/// down when they expired) and then every [`POMODORO_SWEEP_INTERVAL`] until
/// the store closes.
pub fn spawn_pomodoro_sweeper(state: &AppState) -> tokio::task::JoinHandle<()> {
    state.store.spawn_pomodoro_sweeper(POMODORO_SWEEP_INTERVAL)
}

/// Builds the complete application router.
pub fn build_app(state: AppState) -> Router {
    let mut app = Router::new()
        .route("/health", get(health))
        .nest("/api/v1", api_router(&state.config))
        .layer(DefaultBodyLimit::max(JSON_BODY_LIMIT));
    if let Some(dir) = &state.config.web_dir {
        let index = dir.join("index.html");
        app = app.fallback_service(ServeDir::new(dir).fallback(ServeFile::new(index)));
    }
    let trace = TraceLayer::new_for_http().make_span_with(|req: &Request<_>| {
        // Only the path: query strings may carry `?token=`.
        tracing::info_span!("http", method = %req.method(), path = %req.uri().path())
    });
    app.layer(CompressionLayer::new())
        .layer(cors(&state.config))
        .layer(trace)
        .with_state(state)
}
