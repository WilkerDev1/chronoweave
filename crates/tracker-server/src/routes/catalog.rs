//! `GET /catalog` and CRUD for clients, projects, tasks, tags and quick activities.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use tracker_core::models::Catalog;
use uuid::Uuid;

use crate::AppState;
use crate::auth::{ApiJson, ApiPath, AuthUser};
use crate::error::ApiResult;

pub async fn catalog(
    State(s): State<AppState>,
    AuthUser(uid): AuthUser,
) -> ApiResult<Json<Catalog>> {
    Ok(Json(s.store.get_catalog(uid).await?))
}

macro_rules! crud {
    ($name:ident, $input:ty, $patch:ty, $out:ty, $list:ident, $create:ident, $update:ident, $delete:ident) => {
        pub mod $name {
            use super::*;

            pub async fn list(
                State(s): State<AppState>,
                AuthUser(uid): AuthUser,
            ) -> ApiResult<Json<Vec<$out>>> {
                Ok(Json(s.store.$list(uid).await?))
            }

            pub async fn create(
                State(s): State<AppState>,
                AuthUser(uid): AuthUser,
                ApiJson(input): ApiJson<$input>,
            ) -> ApiResult<(StatusCode, Json<$out>)> {
                Ok((
                    StatusCode::CREATED,
                    Json(s.store.$create(uid, input).await?),
                ))
            }

            pub async fn update(
                State(s): State<AppState>,
                AuthUser(uid): AuthUser,
                ApiPath(id): ApiPath<Uuid>,
                ApiJson(patch): ApiJson<$patch>,
            ) -> ApiResult<Json<$out>> {
                Ok(Json(s.store.$update(uid, id, patch).await?))
            }

            pub async fn delete(
                State(s): State<AppState>,
                AuthUser(uid): AuthUser,
                ApiPath(id): ApiPath<Uuid>,
            ) -> ApiResult<Json<$out>> {
                Ok(Json(s.store.$delete(uid, id).await?))
            }
        }
    };
}

use tracker_core::api::{
    ClientInput, ClientPatch, ProjectInput, ProjectPatch, QuickActivityInput, QuickActivityPatch,
    TagInput, TagPatch, TaskInput, TaskPatch,
};
use tracker_core::models::{Client, Project, QuickActivity, Tag, Task};

crud!(
    clients,
    ClientInput,
    ClientPatch,
    Client,
    list_clients,
    create_client,
    update_client,
    delete_client
);
crud!(
    projects,
    ProjectInput,
    ProjectPatch,
    Project,
    list_projects,
    create_project,
    update_project,
    delete_project
);
crud!(
    tasks,
    TaskInput,
    TaskPatch,
    Task,
    list_tasks,
    create_task,
    update_task,
    delete_task
);
crud!(
    tags, TagInput, TagPatch, Tag, list_tags, create_tag, update_tag, delete_tag
);
crud!(
    quick_activities,
    QuickActivityInput,
    QuickActivityPatch,
    QuickActivity,
    list_quick_activities,
    create_quick_activity,
    update_quick_activity,
    delete_quick_activity
);
