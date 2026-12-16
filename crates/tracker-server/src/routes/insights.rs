//! Goals, reports, settings, backup, sync, SSE events and Wear OS endpoints.

use std::convert::Infallible;
use std::time::Duration as StdDuration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use chrono::Utc;
use futures_util::{Stream, StreamExt};
use serde::Deserialize;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;
use tracker_core::analytics::{AnalyticsReport, BackupBundle, ImportSummary};
use tracker_core::api::{
    GoalInput, GoalPatch, ReportAttachmentsPage, ReportAttachmentsQuery, ReportQuery,
    SettingsUpdate, WearActionRequest, WearSnapshot,
};
use tracker_core::models::{Goal, GoalProgress, SettingsRecord};
use tracker_core::sync::{SyncPullRequest, SyncPullResponse, SyncPushRequest, SyncPushResponse};
use uuid::Uuid;

use crate::AppState;
use crate::auth::{
    ApiJson, ApiPath, ApiQuery, AuthUser, authenticate, bearer, require_password_ready,
};
use crate::error::{ApiError, ApiResult};

// ------------------------------------------------------------------- goals

pub async fn list_goals(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<Vec<Goal>>> {
    Ok(Json(s.store.list_goals(uid).await?))
}

pub async fn create_goal(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(input): ApiJson<GoalInput>,
) -> ApiResult<(StatusCode, Json<Goal>)> {
    Ok((
        StatusCode::CREATED,
        Json(s.store.create_goal(uid, input).await?),
    ))
}

pub async fn update_goal(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
    ApiJson(patch): ApiJson<GoalPatch>,
) -> ApiResult<Json<Goal>> {
    Ok(Json(s.store.update_goal(uid, id, patch).await?))
}

pub async fn delete_goal(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<Json<Goal>> {
    Ok(Json(s.store.delete_goal(uid, id).await?))
}

pub async fn goals_progress(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<Vec<GoalProgress>>> {
    Ok(Json(s.store.goals_progress(uid, Utc::now()).await?))
}

// ----------------------------------------------------------------- reports

pub async fn analytics(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiQuery(q): ApiQuery<ReportQuery>,
) -> ApiResult<Json<AnalyticsReport>> {
    Ok(Json(s.store.analytics(uid, q, Utc::now()).await?))
}

/// «Evidencias / Multimedia»: attachments of the filtered report, paginated.
pub async fn report_attachments(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiQuery(q): ApiQuery<ReportAttachmentsQuery>,
) -> ApiResult<Json<ReportAttachmentsPage>> {
    Ok(Json(s.store.report_attachments(uid, q, Utc::now()).await?))
}

pub async fn export_csv(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiQuery(q): ApiQuery<ReportQuery>,
) -> ApiResult<Response> {
    let csv = s.store.export_csv(uid, q, Utc::now()).await?;
    let filename = format!("tracker-{}.csv", Utc::now().format("%Y%m%d"));
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        // UTF-8 BOM so spreadsheet apps detect the encoding.
        format!("\u{feff}{csv}"),
    )
        .into_response())
}

// ---------------------------------------------------------------- settings

pub async fn get_settings(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<SettingsRecord>> {
    Ok(Json(s.store.get_settings(uid).await?))
}

pub async fn put_settings(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(update): ApiJson<SettingsUpdate>,
) -> ApiResult<Json<SettingsRecord>> {
    Ok(Json(
        s.store
            .put_settings(uid, update.settings, update.expected_revision)
            .await?,
    ))
}

// ------------------------------------------------------------------ backup

pub async fn backup(State(s): State<AppState>, AuthUser(uid): AuthUser) -> ApiResult<Response> {
    let bundle = s.store.export_backup(uid).await?;
    let filename = format!("tracker-backup-{}.json", Utc::now().format("%Y%m%d-%H%M%S"));
    Ok((
        [(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )],
        Json(bundle),
    )
        .into_response())
}

pub async fn restore_backup(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(bundle): ApiJson<BackupBundle>,
) -> ApiResult<Json<ImportSummary>> {
    Ok(Json(s.store.import_backup(uid, bundle).await?))
}

// -------------------------------------------------------------------- sync

pub async fn sync_pull(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(req): ApiJson<SyncPullRequest>,
) -> ApiResult<Json<SyncPullResponse>> {
    Ok(Json(
        s.store.pull_changes(uid, req.since_seq, req.limit).await?,
    ))
}

pub async fn sync_push(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(req): ApiJson<SyncPushRequest>,
) -> ApiResult<Json<SyncPushResponse>> {
    Ok(Json(
        s.store
            .push_changes(uid, &req.client_id, req.changes)
            .await?,
    ))
}

// ------------------------------------------------------------------ events

#[derive(Debug, Default, Deserialize)]
pub struct EventsQuery {
    token: Option<String>,
}

/// Per-user server-sent events. `EventSource` cannot set headers, so the
/// access token may also be passed as `?token=` (it is never logged: the
/// trace layer records only the path).
pub async fn events(
    State(s): State<AppState>,
    headers: HeaderMap,
    ApiQuery(q): ApiQuery<EventsQuery>,
) -> ApiResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let token = bearer(&headers)
        .map(str::to_string)
        .or(q.token)
        .ok_or_else(|| ApiError::unauthorized("missing token"))?;
    let session = require_password_ready(authenticate(&s, &token).await?)?;
    let uid = session.user_id;
    // Subscribe before reading the cursor: a change committed in between is
    // then delivered (possibly also covered by `seq`) instead of being lost.
    let rx = s.store.subscribe();
    let seq = s.store.current_seq(uid).await?;
    let ready = futures_util::stream::once(async move {
        Ok(Event::default()
            .event("ready")
            .data(format!("{{\"seq\":{seq}}}")))
    });
    let changes = BroadcastStream::new(rx).filter_map(move |msg| async move {
        match msg {
            Ok(n) if n.user_id == uid => Some(Ok(Event::default()
                .event("change")
                .id(n.seq.to_string())
                .json_data(&n)
                .unwrap_or_default())),
            Ok(_) => None,
            // The client fell behind: tell it to pull from its last seq.
            Err(BroadcastStreamRecvError::Lagged(_)) => {
                Some(Ok(Event::default().event("resync").data("{}")))
            }
        }
    });
    // The access token is only checked once, at connect time: re-check the
    // account and session periodically and end the stream once the account
    // is disabled or deleted, or the session revoked.
    let store = s.store.clone();
    let every = s.config.events_session_check;
    let revoked = async move {
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
        loop {
            tick.tick().await;
            match store.check_session_active(uid, session.sid).await {
                Ok(true) => {}
                Ok(false) => break,
                // Transient storage failure: keep the stream, retry later.
                Err(e) => tracing::warn!(error = %e, "SSE session check failed"),
            }
        }
    };
    let stream = ready.chain(changes).take_until(revoked);
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(StdDuration::from_secs(20))
            .text("ping"),
    ))
}

// -------------------------------------------------------------------- wear

pub async fn wear_snapshot(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<WearSnapshot>> {
    Ok(Json(s.store.wear_snapshot(uid, Utc::now()).await?))
}

/// `POST /wear/action`. The idempotency key may be sent as the
/// `Idempotency-Key` header and/or the `client_action_id` body field (they
/// must agree when both are present).
pub async fn wear_action(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    headers: HeaderMap,
    ApiJson(mut req): ApiJson<WearActionRequest>,
) -> ApiResult<Json<WearSnapshot>> {
    let header_key = match headers.get("idempotency-key") {
        Some(v) => Some(
            v.to_str()
                .map_err(|_| ApiError::validation("Idempotency-Key", "must be ASCII"))?
                .trim()
                .to_string(),
        ),
        None => None,
    };
    match (header_key, req.client_action_id.as_deref().map(str::trim)) {
        (Some(h), Some(b)) if h != b => {
            return Err(ApiError::validation(
                "client_action_id",
                "does not match the Idempotency-Key header",
            ));
        }
        (Some(h), None) => req.client_action_id = Some(h),
        _ => {}
    }
    Ok(Json(s.store.wear_action(uid, req).await?))
}
