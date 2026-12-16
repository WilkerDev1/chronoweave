//! Guided Pomodoro (`/api/v1/pomodoro`). The focus block is a normal timer;
//! breaks are never logged. See `tracker_storage::pomodoro` for the rules.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use tracker_core::api::{PomodoroStateResponse, StartPomodoroRequest, StartPomodoroResponse};

use crate::AppState;
use crate::auth::{ApiJson, AuthUser};
use crate::error::ApiResult;

/// `GET /pomodoro` — the current session (due work resolved first).
pub async fn get_pomodoro(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<PomodoroStateResponse>> {
    Ok(Json(PomodoroStateResponse {
        session: s.store.get_pomodoro(uid).await?,
    }))
}

/// `POST /pomodoro/start` — `201 { session, started, stopped }`. A retry with
/// the same `block_id` answers the original block (`stopped: []`); another
/// running focus block answers `409` with that session as `error.current`.
pub async fn start_pomodoro(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(req): ApiJson<StartPomodoroRequest>,
) -> ApiResult<(StatusCode, Json<StartPomodoroResponse>)> {
    Ok((
        StatusCode::CREATED,
        Json(s.store.start_pomodoro(uid, req).await?),
    ))
}

/// `POST /pomodoro/break` — short break after blocks 1..n-1, long after the last.
pub async fn start_break(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<PomodoroStateResponse>> {
    Ok(Json(PomodoroStateResponse {
        session: s.store.pomodoro_break(uid).await?,
    }))
}

/// `POST /pomodoro/skip` — skip the pending or running break.
pub async fn skip_break(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<PomodoroStateResponse>> {
    Ok(Json(PomodoroStateResponse {
        session: s.store.pomodoro_skip(uid).await?,
    }))
}

/// `POST /pomodoro/reset` — back to block 1; logged entries are kept.
pub async fn reset(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<PomodoroStateResponse>> {
    Ok(Json(PomodoroStateResponse {
        session: s.store.pomodoro_reset(uid).await?,
    }))
}
