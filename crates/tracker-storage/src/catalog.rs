//! Catalog CRUD (clients, projects, tasks, tags, quick activities) plus the
//! generic create / update / soft-delete / restore helpers reused by goals.

use chrono::Utc;
use tracker_core::api::{
    ClientInput, ClientPatch, ProjectInput, ProjectPatch, QuickActivityInput, QuickActivityPatch,
    TagInput, TagPatch, TaskInput, TaskPatch,
};
use tracker_core::models::{
    Catalog, Client, DEFAULT_PROJECT_COLOR, Project, QuickActivity, Tag, Task, normalize_icon,
};
use uuid::Uuid;

use crate::record::{Record, check_revision, commit_update, fetch, fetch_all, fetch_required};
use crate::{StorageError, StorageResult, Store};

impl Store {
    /// Inserts a brand-new record (revision 1). Rejects reused ids.
    pub(crate) async fn create_record<R: Record>(&self, mut rec: R) -> StorageResult<R> {
        let mut tx = self.begin().await?;
        if fetch::<R>(tx.conn(), rec.owner_id(), rec.entity_id())
            .await?
            .is_some()
        {
            return Err(StorageError::conflict(format!(
                "{} already exists",
                R::LABEL
            )));
        }
        rec.set_revision(0);
        commit_update(&mut tx, &mut rec, Utc::now(), None).await?;
        tx.commit().await?;
        Ok(rec)
    }

    /// Loads, applies `f`, validates and saves with a bumped revision.
    pub(crate) async fn update_record<R: Record>(
        &self,
        user_id: Uuid,
        id: Uuid,
        expected_revision: Option<i64>,
        f: impl FnOnce(&mut R) -> StorageResult<()> + Send,
    ) -> StorageResult<R> {
        let mut tx = self.begin().await?;
        let mut rec: R = fetch_required(tx.conn(), user_id, id).await?;
        if rec.deleted_at().is_some() {
            return Err(StorageError::NotFound(R::LABEL));
        }
        check_revision(&rec, expected_revision)?;
        f(&mut rec)?;
        commit_update(&mut tx, &mut rec, Utc::now(), None).await?;
        tx.commit().await?;
        Ok(rec)
    }

    /// Soft-deletes (`deleted = true`) or restores (`deleted = false`).
    pub(crate) async fn set_deleted<R: Record>(
        &self,
        user_id: Uuid,
        id: Uuid,
        deleted: bool,
    ) -> StorageResult<R> {
        let mut tx = self.begin().await?;
        let mut rec: R = fetch_required(tx.conn(), user_id, id).await?;
        if rec.deleted_at().is_some() == deleted {
            return Ok(rec);
        }
        let now = Utc::now();
        rec.set_deleted_at(deleted.then_some(now));
        commit_update(&mut tx, &mut rec, now, None).await?;
        tx.commit().await?;
        Ok(rec)
    }

    pub(crate) async fn list<R: Record>(&self, user_id: Uuid) -> StorageResult<Vec<R>> {
        let mut c = self.reader().await?;
        fetch_all(&mut c, user_id, false).await
    }

    /// Every non-deleted catalog item (archived ones included; UIs filter).
    pub async fn get_catalog(&self, user_id: Uuid) -> StorageResult<Catalog> {
        let mut c = self.reader().await?;
        load_catalog(&mut c, user_id).await
    }

    // ------------------------------------------------------------- clients

    pub async fn list_clients(&self, user_id: Uuid) -> StorageResult<Vec<Client>> {
        self.list(user_id).await
    }

    pub async fn create_client(&self, user_id: Uuid, input: ClientInput) -> StorageResult<Client> {
        self.create_record(Client {
            id: input.id.unwrap_or_else(Uuid::new_v4),
            user_id,
            name: input.name,
            archived: input.archived,
            revision: 0,
            updated_at: Utc::now(),
            deleted_at: None,
        })
        .await
    }

    pub async fn update_client(
        &self,
        user_id: Uuid,
        id: Uuid,
        p: ClientPatch,
    ) -> StorageResult<Client> {
        self.update_record(user_id, id, p.expected_revision, |c: &mut Client| {
            if let Some(v) = p.name {
                c.name = v;
            }
            if let Some(v) = p.archived {
                c.archived = v;
            }
            Ok(())
        })
        .await
    }

    pub async fn delete_client(&self, user_id: Uuid, id: Uuid) -> StorageResult<Client> {
        self.set_deleted(user_id, id, true).await
    }

    // ------------------------------------------------------------ projects

    pub async fn list_projects(&self, user_id: Uuid) -> StorageResult<Vec<Project>> {
        self.list(user_id).await
    }

    pub async fn get_project(&self, user_id: Uuid, id: Uuid) -> StorageResult<Project> {
        let mut c = self.reader().await?;
        fetch_required(&mut c, user_id, id).await
    }

    pub async fn create_project(
        &self,
        user_id: Uuid,
        input: ProjectInput,
    ) -> StorageResult<Project> {
        self.create_record(Project {
            id: input.id.unwrap_or_else(Uuid::new_v4),
            user_id,
            client_id: input.client_id,
            name: input.name,
            color: input.color.unwrap_or_else(|| DEFAULT_PROJECT_COLOR.into()),
            icon: normalize_icon("icon", input.icon.as_deref())?,
            pinned: input.pinned,
            archived: false,
            revision: 0,
            updated_at: Utc::now(),
            deleted_at: None,
        })
        .await
    }

    pub async fn update_project(
        &self,
        user_id: Uuid,
        id: Uuid,
        p: ProjectPatch,
    ) -> StorageResult<Project> {
        self.update_record(user_id, id, p.expected_revision, |r: &mut Project| {
            if let Some(v) = p.name {
                r.name = v;
            }
            if let Some(v) = p.client_id {
                r.client_id = v;
            }
            if let Some(v) = p.color {
                r.color = v;
            }
            if let Some(v) = p.icon {
                r.icon = normalize_icon("icon", v.as_deref())?;
            }
            if let Some(v) = p.pinned {
                r.pinned = v;
            }
            if let Some(v) = p.archived {
                r.archived = v;
            }
            Ok(())
        })
        .await
    }

    pub async fn delete_project(&self, user_id: Uuid, id: Uuid) -> StorageResult<Project> {
        self.set_deleted(user_id, id, true).await
    }

    // --------------------------------------------------------------- tasks

    pub async fn list_tasks(&self, user_id: Uuid) -> StorageResult<Vec<Task>> {
        self.list(user_id).await
    }

    pub async fn create_task(&self, user_id: Uuid, input: TaskInput) -> StorageResult<Task> {
        self.create_record(Task {
            id: input.id.unwrap_or_else(Uuid::new_v4),
            user_id,
            project_id: input.project_id,
            name: input.name,
            completed: false,
            archived: false,
            revision: 0,
            updated_at: Utc::now(),
            deleted_at: None,
        })
        .await
    }

    pub async fn update_task(&self, user_id: Uuid, id: Uuid, p: TaskPatch) -> StorageResult<Task> {
        self.update_record(user_id, id, p.expected_revision, |r: &mut Task| {
            if let Some(v) = p.name {
                r.name = v;
            }
            if let Some(v) = p.project_id {
                r.project_id = v;
            }
            if let Some(v) = p.completed {
                r.completed = v;
            }
            if let Some(v) = p.archived {
                r.archived = v;
            }
            Ok(())
        })
        .await
    }

    pub async fn delete_task(&self, user_id: Uuid, id: Uuid) -> StorageResult<Task> {
        self.set_deleted(user_id, id, true).await
    }

    // ---------------------------------------------------------------- tags

    pub async fn list_tags(&self, user_id: Uuid) -> StorageResult<Vec<Tag>> {
        self.list(user_id).await
    }

    pub async fn create_tag(&self, user_id: Uuid, input: TagInput) -> StorageResult<Tag> {
        self.create_record(Tag {
            id: input.id.unwrap_or_else(Uuid::new_v4),
            user_id,
            name: input.name,
            color: input.color,
            icon: normalize_icon("icon", input.icon.as_deref())?,
            archived: false,
            revision: 0,
            updated_at: Utc::now(),
            deleted_at: None,
        })
        .await
    }

    pub async fn update_tag(&self, user_id: Uuid, id: Uuid, p: TagPatch) -> StorageResult<Tag> {
        self.update_record(user_id, id, p.expected_revision, |r: &mut Tag| {
            if let Some(v) = p.name {
                r.name = v;
            }
            if let Some(v) = p.color {
                r.color = v;
            }
            if let Some(v) = p.icon {
                r.icon = normalize_icon("icon", v.as_deref())?;
            }
            if let Some(v) = p.archived {
                r.archived = v;
            }
            Ok(())
        })
        .await
    }

    pub async fn delete_tag(&self, user_id: Uuid, id: Uuid) -> StorageResult<Tag> {
        self.set_deleted(user_id, id, true).await
    }

    // --------------------------------------------------- quick activities

    pub async fn list_quick_activities(&self, user_id: Uuid) -> StorageResult<Vec<QuickActivity>> {
        self.list(user_id).await
    }

    pub async fn get_quick_activity(
        &self,
        user_id: Uuid,
        id: Uuid,
    ) -> StorageResult<QuickActivity> {
        let mut c = self.reader().await?;
        fetch_required(&mut c, user_id, id).await
    }

    pub async fn create_quick_activity(
        &self,
        user_id: Uuid,
        input: QuickActivityInput,
    ) -> StorageResult<QuickActivity> {
        let sort_order = match input.sort_order {
            Some(v) => v,
            None => {
                let mut c = self.reader().await?;
                let max: Option<i64> = sqlx::query_scalar(
                    "SELECT MAX(sort_order) FROM quick_activities WHERE user_id = ? AND deleted_at IS NULL",
                )
                .bind(user_id.to_string())
                .fetch_one(&mut *c)
                .await?;
                max.map_or(0, |m| m as i32 + 1)
            }
        };
        self.create_record(QuickActivity {
            id: input.id.unwrap_or_else(Uuid::new_v4),
            user_id,
            name: input.name,
            description: input.description,
            project_id: input.project_id,
            task_id: input.task_id,
            tag_ids: input.tag_ids,
            color: input.color.unwrap_or_else(|| DEFAULT_PROJECT_COLOR.into()),
            icon: normalize_icon("icon", input.icon.as_deref())?,
            sort_order,
            pinned_to_wear: input.pinned_to_wear,
            archived: false,
            revision: 0,
            updated_at: Utc::now(),
            deleted_at: None,
        })
        .await
    }

    pub async fn update_quick_activity(
        &self,
        user_id: Uuid,
        id: Uuid,
        p: QuickActivityPatch,
    ) -> StorageResult<QuickActivity> {
        self.update_record(user_id, id, p.expected_revision, |r: &mut QuickActivity| {
            if let Some(v) = p.name {
                r.name = v;
            }
            if let Some(v) = p.description {
                r.description = v;
            }
            if let Some(v) = p.project_id {
                r.project_id = v;
            }
            if let Some(v) = p.task_id {
                r.task_id = v;
            }
            if let Some(v) = p.tag_ids {
                r.tag_ids = v;
            }
            if let Some(v) = p.color {
                r.color = v;
            }
            if let Some(v) = p.icon {
                r.icon = normalize_icon("icon", v.as_deref())?;
            }
            if let Some(v) = p.sort_order {
                r.sort_order = v;
            }
            if let Some(v) = p.pinned_to_wear {
                r.pinned_to_wear = v;
            }
            if let Some(v) = p.archived {
                r.archived = v;
            }
            Ok(())
        })
        .await
    }

    pub async fn delete_quick_activity(
        &self,
        user_id: Uuid,
        id: Uuid,
    ) -> StorageResult<QuickActivity> {
        self.set_deleted(user_id, id, true).await
    }
}

/// Loads the catalog on an existing connection (callers that already hold a
/// reader must not acquire a second one: the pool could deadlock under load).
pub(crate) async fn load_catalog(
    conn: &mut sqlx::SqliteConnection,
    user_id: Uuid,
) -> StorageResult<Catalog> {
    Ok(Catalog {
        clients: fetch_all(&mut *conn, user_id, false).await?,
        projects: fetch_all(&mut *conn, user_id, false).await?,
        tasks: fetch_all(&mut *conn, user_id, false).await?,
        tags: fetch_all(&mut *conn, user_id, false).await?,
        quick_activities: fetch_all(&mut *conn, user_id, false).await?,
    })
}
