//! Timers, time entries, trash, description autocomplete, project journal and
//! attachments.

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Multipart, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use tracker_core::api::{
    DescriptionSuggestion, EntryInput, EntryPatch, EntryQuery, JournalQuery, ProjectJournal,
    SplitEntryRequest, SplitEntryResponse, StartTimerRequest, StartTimerResponse,
    TimerActionRequest,
};
use tracker_core::attachments::{AttachmentMeta, MAX_ATTACHMENT_BYTES, is_inline_safe};
use tracker_core::models::TimeEntry;
use uuid::Uuid;

use crate::AppState;
use crate::auth::{ApiJson, ApiPath, ApiQuery, AuthUser};
use crate::error::{ApiError, ApiResult};

/// Parses an optional JSON body (empty body → `T::default()`).
pub fn optional_json<T: DeserializeOwned + Default>(body: &Bytes) -> ApiResult<T> {
    if body.iter().all(u8::is_ascii_whitespace) {
        return Ok(T::default());
    }
    serde_json::from_slice(body)
        .map_err(|e| ApiError::BadRequest(format!("invalid JSON body: {e}")))
}

// ------------------------------------------------------------------ timers

pub async fn list_timers(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<Vec<TimeEntry>>> {
    Ok(Json(s.store.list_active_timers(uid).await?))
}

pub async fn start_timer(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<StartTimerResponse>)> {
    let req: StartTimerRequest = optional_json(&body)?;
    Ok((
        StatusCode::CREATED,
        Json(s.store.start_timer(uid, req).await?),
    ))
}

pub async fn pause_timer(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
    body: Bytes,
) -> ApiResult<Json<TimeEntry>> {
    let req: TimerActionRequest = optional_json(&body)?;
    Ok(Json(s.store.pause_timer(uid, id, req.at).await?))
}

pub async fn resume_timer(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
    body: Bytes,
) -> ApiResult<Json<TimeEntry>> {
    let req: TimerActionRequest = optional_json(&body)?;
    Ok(Json(s.store.resume_timer(uid, id, req.at).await?))
}

pub async fn stop_timer(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
    body: Bytes,
) -> ApiResult<Json<TimeEntry>> {
    let req: TimerActionRequest = optional_json(&body)?;
    Ok(Json(s.store.stop_timer(uid, id, req.at).await?))
}

// ----------------------------------------------------------------- entries

pub async fn list_entries(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiQuery(q): ApiQuery<EntryQuery>,
) -> ApiResult<Json<Vec<TimeEntry>>> {
    Ok(Json(s.store.list_entries(uid, q).await?))
}

pub async fn create_entry(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiJson(input): ApiJson<EntryInput>,
) -> ApiResult<(StatusCode, Json<TimeEntry>)> {
    Ok((
        StatusCode::CREATED,
        Json(s.store.create_entry(uid, input).await?),
    ))
}

pub async fn get_entry(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<Json<TimeEntry>> {
    Ok(Json(s.store.get_entry(uid, id).await?))
}

pub async fn update_entry(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
    ApiJson(patch): ApiJson<EntryPatch>,
) -> ApiResult<Json<TimeEntry>> {
    Ok(Json(s.store.update_entry(uid, id, patch).await?))
}

pub async fn delete_entry(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<Json<TimeEntry>> {
    Ok(Json(s.store.delete_entry(uid, id).await?))
}

/// «Dividir aquí»: splits a completed entry at `split_at`.
pub async fn split_entry(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
    ApiJson(req): ApiJson<SplitEntryRequest>,
) -> ApiResult<Json<SplitEntryResponse>> {
    Ok(Json(s.store.split_entry(uid, id, req.split_at).await?))
}

pub async fn restore_entry(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<Json<TimeEntry>> {
    Ok(Json(s.store.restore_entry(uid, id).await?))
}

pub async fn trash(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<Vec<TimeEntry>>> {
    Ok(Json(s.store.list_trash(uid).await?))
}

#[derive(Debug, Default, Deserialize)]
pub struct DescriptionQuery {
    q: Option<String>,
    limit: Option<u32>,
}

pub async fn descriptions(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiQuery(q): ApiQuery<DescriptionQuery>,
) -> ApiResult<Json<Vec<DescriptionSuggestion>>> {
    Ok(Json(
        s.store
            .description_suggestions(uid, q.q.as_deref(), q.limit.unwrap_or(20))
            .await?,
    ))
}

pub async fn project_journal(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
    ApiQuery(q): ApiQuery<JournalQuery>,
) -> ApiResult<Json<ProjectJournal>> {
    Ok(Json(s.store.get_project_journal(uid, id, q).await?))
}

// ------------------------------------------------------------- attachments

/// `GET /entries/{id}/attachments` — the entry's active attachments.
pub async fn list_attachments(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(entry_id): ApiPath<Uuid>,
) -> ApiResult<Json<Vec<AttachmentMeta>>> {
    Ok(Json(s.store.list_entry_attachments(uid, entry_id).await?))
}

/// `multipart/form-data` upload; the first part with a filename (prefer `file`) is stored.
pub async fn upload_attachment(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(entry_id): ApiPath<Uuid>,
    mut multipart: Multipart,
) -> ApiResult<(StatusCode, Json<AttachmentMeta>)> {
    while let Some(field) = multipart.next_field().await? {
        let Some(name) = field.file_name().map(str::to_string) else {
            continue;
        };
        let data = field.bytes().await?;
        if data.len() > MAX_ATTACHMENT_BYTES {
            return Err(ApiError::PayloadTooLarge(
                "attachments are limited to 25 MiB".into(),
            ));
        }
        let meta = s
            .store
            .add_attachment(uid, entry_id, &name, data.to_vec())
            .await?;
        return Ok((StatusCode::CREATED, Json(meta)));
    }
    Err(ApiError::validation(
        "file",
        "multipart body must contain a file part",
    ))
}

/// RFC 5987 percent-encoding for `filename*`.
fn encode_rfc5987(name: &str) -> String {
    let mut out = String::with_capacity(name.len() * 3);
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn content_disposition(mime: &str, name: &str) -> String {
    let disposition = if is_inline_safe(mime) {
        "inline"
    } else {
        "attachment"
    };
    let ascii: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!(
        "{disposition}; filename=\"{ascii}\"; filename*=UTF-8''{}",
        encode_rfc5987(name)
    )
}

pub async fn download_attachment(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<Response> {
    let (meta, data) = s.store.get_attachment_content(uid, id).await?;
    Ok((
        [
            (header::CONTENT_TYPE, meta.mime_type.clone()),
            (
                header::CONTENT_DISPOSITION,
                content_disposition(&meta.mime_type, &meta.name),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".into()),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; sandbox".into(),
            ),
            (header::CACHE_CONTROL, "private, max-age=3600".into()),
            (header::ETAG, format!("\"{}\"", meta.sha256)),
        ],
        Body::from(data),
    )
        .into_response())
}

pub async fn delete_attachment(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<Json<AttachmentMeta>> {
    Ok(Json(s.store.delete_attachment(uid, id).await?))
}

pub async fn restore_attachment(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
    ApiPath(id): ApiPath<Uuid>,
) -> ApiResult<Json<AttachmentMeta>> {
    Ok(Json(s.store.restore_attachment(uid, id).await?))
}

#[cfg(test)]
mod tests {
    use super::content_disposition;

    #[test]
    fn disposition_is_safe() {
        assert_eq!(
            content_disposition("image/png", "a b.png"),
            "inline; filename=\"a b.png\"; filename*=UTF-8''a%20b.png"
        );
        let d = content_disposition("application/octet-stream", "ñ\"x.html");
        assert!(d.starts_with("attachment; filename=\"__x.html\""));
        assert!(d.ends_with("%C3%B1%22x.html"));
    }
}
