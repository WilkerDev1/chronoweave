//! Combined goal scopes (`Goal.filter`): validation of references, PATCH and
//! sync semantics for older clients, unique-time progress, backups and the
//! watch snapshot.

use chrono::{Duration, Utc};
use tracker_core::api::{
    EntryInput, GoalInput, GoalPatch, ProjectInput, TagInput, TaskInput, WearAction,
    WearActionRequest,
};
use tracker_core::models::{EntryKind, Goal, GoalFilter, GoalPeriod, GoalScope, TagMatch};
use tracker_core::sync::{SyncApplyStatus, SyncChange, SyncEntityType};
use tracker_storage::{NewUser, StorageError, Store};
use uuid::Uuid;

async fn setup() -> (tempfile::TempDir, Store, Uuid) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path().join("t.db")).await.unwrap();
    let user = store
        .create_user(NewUser {
            email: "goals@example.com".into(),
            password_hash: Some("x".into()),
            timezone: Some("UTC".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    (dir, store, user.id)
}

struct Cat {
    p: Uuid,
    q: Uuid,
    t: Uuid,
    a: Uuid,
    b: Uuid,
}

async fn catalog(store: &Store, uid: Uuid) -> Cat {
    let project = |name: &str| ProjectInput {
        id: None,
        name: name.into(),
        client_id: None,
        color: None,
        icon: None,
        pinned: false,
    };
    let p = store
        .create_project(uid, project("Tesis"))
        .await
        .unwrap()
        .id;
    let q = store.create_project(uid, project("Casa")).await.unwrap().id;
    let t = store
        .create_task(
            uid,
            TaskInput {
                id: None,
                project_id: p,
                name: "Capítulo 1".into(),
            },
        )
        .await
        .unwrap()
        .id;
    let tag = |name: &str| TagInput {
        id: None,
        name: name.into(),
        color: None,
        icon: None,
    };
    let a = store.create_tag(uid, tag("deep")).await.unwrap().id;
    let b = store.create_tag(uid, tag("lectura")).await.unwrap().id;
    Cat { p, q, t, a, b }
}

fn input(scope: GoalScope, filter: Option<GoalFilter>) -> GoalInput {
    GoalInput {
        id: None,
        name: "Meta".into(),
        target_seconds: 3 * 3600,
        period: GoalPeriod::Daily,
        scope,
        filter,
        start_date: None,
        end_date: None,
    }
}

fn filter(project: Option<Uuid>, task: Option<Uuid>, tags: Vec<Uuid>) -> GoalFilter {
    GoalFilter {
        project_id: project,
        task_id: task,
        tag_ids: tags,
        tag_match: TagMatch::Any,
    }
}

async fn log(store: &Store, uid: Uuid, project: Option<Uuid>, tags: Vec<Uuid>, mins: (i64, i64)) {
    let base = Utc::now() - Duration::hours(3);
    store
        .create_entry(
            uid,
            EntryInput {
                id: None,
                description: "x".into(),
                notes: String::new(),
                project_id: project,
                task_id: None,
                tag_ids: tags,
                quick_activity_id: None,
                kind: EntryKind::Logged,
                start_time: base + Duration::minutes(mins.0),
                end_time: base + Duration::minutes(mins.1),
            },
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn combined_filter_is_stored_normalized_and_refs_are_checked() {
    let (_d, store, uid) = setup().await;
    let c = catalog(&store, uid).await;
    let g = store
        .create_goal(
            uid,
            input(
                GoalScope::All,
                Some(filter(Some(c.p), None, vec![c.a, c.b])),
            ),
        )
        .await
        .unwrap();
    assert_eq!(
        g.scope,
        GoalScope::Project(c.p),
        "fallback for older clients"
    );
    assert_eq!(g.filter.as_ref().unwrap().tag_ids, vec![c.a, c.b]);
    let listed = store.list_goals(uid).await.unwrap();
    assert_eq!(listed[0].filter, g.filter);

    // A single-scope filter collapses into `scope`.
    let single = store
        .create_goal(
            uid,
            input(GoalScope::All, Some(filter(None, None, vec![c.b]))),
        )
        .await
        .unwrap();
    assert_eq!((single.scope, single.filter), (GoalScope::Tag(c.b), None));

    // Every referenced id is validated: unknown tag, foreign project, a
    // task outside the project.
    let unknown = store
        .create_goal(
            uid,
            input(
                GoalScope::All,
                Some(filter(Some(c.p), None, vec![c.a, Uuid::new_v4()])),
            ),
        )
        .await;
    assert!(matches!(unknown, Err(StorageError::Invalid(_))));
    let mismatch = store
        .create_goal(
            uid,
            input(
                GoalScope::All,
                Some(filter(Some(c.q), Some(c.t), vec![c.a])),
            ),
        )
        .await;
    assert!(matches!(mismatch, Err(StorageError::Invalid(_))));
    let ok = store
        .create_goal(
            uid,
            input(
                GoalScope::All,
                Some(filter(Some(c.p), Some(c.t), vec![c.a])),
            ),
        )
        .await
        .unwrap();
    assert_eq!(ok.scope, GoalScope::Task(c.t));
    let other = store
        .create_user(NewUser {
            email: "other@example.com".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    let foreign = store
        .create_goal(
            other.id,
            input(GoalScope::All, Some(filter(Some(c.p), None, vec![c.a]))),
        )
        .await;
    assert!(foreign.is_err());
}

#[tokio::test]
async fn patch_keeps_or_replaces_the_filter() {
    let (_d, store, uid) = setup().await;
    let c = catalog(&store, uid).await;
    let g = store
        .create_goal(
            uid,
            input(GoalScope::All, Some(filter(Some(c.p), None, vec![c.a]))),
        )
        .await
        .unwrap();
    // An older client echoes the fallback scope while renaming.
    let renamed = store
        .update_goal(
            uid,
            g.id,
            GoalPatch {
                name: Some("Tesis profunda".into()),
                scope: Some(GoalScope::Project(c.p)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(renamed.filter, g.filter);
    // A different scope replaces the combined one.
    let moved = store
        .update_goal(
            uid,
            g.id,
            GoalPatch {
                scope: Some(GoalScope::Project(c.q)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!((moved.scope, moved.filter), (GoalScope::Project(c.q), None));
    // An explicit filter wins and `{}` means all time.
    let multi = store
        .update_goal(
            uid,
            g.id,
            GoalPatch {
                filter: Some(GoalFilter {
                    tag_ids: vec![c.a, c.b],
                    tag_match: TagMatch::All,
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(multi.scope, GoalScope::Tag(c.a));
    assert_eq!(multi.filter.as_ref().unwrap().tag_match, TagMatch::All);
    let cleared = store
        .update_goal(
            uid,
            g.id,
            GoalPatch {
                filter: Some(GoalFilter::default()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!((cleared.scope, cleared.filter), (GoalScope::All, None));
}

#[tokio::test]
async fn legacy_sync_push_without_filter_preserves_it() {
    let (_d, store, uid) = setup().await;
    let c = catalog(&store, uid).await;
    let g = store
        .create_goal(
            uid,
            input(
                GoalScope::All,
                Some(filter(Some(c.p), None, vec![c.a, c.b])),
            ),
        )
        .await
        .unwrap();
    // What an older client knows of the goal: everything but `filter`.
    let mut legacy = serde_json::to_value(&g).unwrap();
    legacy.as_object_mut().unwrap().remove("filter");
    legacy["name"] = "Renombrada".into();
    let push = |payload: serde_json::Value, rev: i64| SyncChange {
        change_id: Uuid::new_v4(),
        entity_type: SyncEntityType::Goal,
        entity_id: g.id,
        base_revision: Some(rev),
        deleted: false,
        payload: Some(payload),
        updated_at: Utc::now(),
    };
    let r = store
        .push_changes(uid, "old-phone", vec![push(legacy.clone(), g.revision)])
        .await
        .unwrap();
    assert_eq!(r.results[0].status, SyncApplyStatus::Applied);
    let after: Goal = store
        .list_goals(uid)
        .await
        .unwrap()
        .into_iter()
        .find(|x| x.id == g.id)
        .unwrap();
    assert_eq!(after.name, "Renombrada");
    assert_eq!(after.filter, g.filter, "combined filter survives");
    assert_eq!(after.scope, GoalScope::Project(c.p));

    // An older client choosing another scope drops the filter.
    legacy["scope"] = serde_json::json!({"type": "tag", "id": c.b});
    let r = store
        .push_changes(uid, "old-phone", vec![push(legacy, after.revision)])
        .await
        .unwrap();
    assert_eq!(r.results[0].status, SyncApplyStatus::Applied);
    let after = store.list_goals(uid).await.unwrap();
    let after = after.iter().find(|x| x.id == g.id).unwrap();
    assert_eq!(
        (after.scope, after.filter.clone()),
        (GoalScope::Tag(c.b), None)
    );

    // A sync payload referencing a foreign tag is rejected.
    let mut bad = serde_json::to_value(after).unwrap();
    bad["filter"] = serde_json::json!({"tag_ids": [c.a, Uuid::new_v4()]});
    let r = store
        .push_changes(uid, "phone", vec![push(bad, after.revision)])
        .await
        .unwrap();
    assert_eq!(r.results[0].status, SyncApplyStatus::Rejected);
}

#[tokio::test]
async fn progress_is_unique_time_and_backup_round_trips_the_filter() {
    let (_d, store, uid) = setup().await;
    let c = catalog(&store, uid).await;
    let g = store
        .create_goal(
            uid,
            input(
                GoalScope::All,
                Some(filter(Some(c.p), None, vec![c.a, c.b])),
            ),
        )
        .await
        .unwrap();
    let all = store
        .create_goal(uid, input(GoalScope::All, None))
        .await
        .unwrap();
    // Two simultaneous matching timers (0-60 min) + an unmatched one.
    log(&store, uid, Some(c.p), vec![c.a], (0, 60)).await;
    log(&store, uid, Some(c.p), vec![c.b], (0, 60)).await;
    log(&store, uid, Some(c.q), vec![c.a], (30, 90)).await;
    let progress = store.goals_progress(uid, Utc::now()).await.unwrap();
    let of = |id: Uuid| progress.iter().find(|p| p.goal_id == id).unwrap();
    assert_eq!(of(g.id).actual_seconds, 3600, "overlap counts once");
    assert_eq!(of(all.id).actual_seconds, 90 * 60);

    let bundle = store.export_backup(uid).await.unwrap();
    let json = serde_json::to_string(&bundle).unwrap();
    let parsed: tracker_core::analytics::BackupBundle = serde_json::from_str(&json).unwrap();
    let exported = parsed.goals.iter().find(|x| x.id == g.id).unwrap();
    assert_eq!(exported.filter, g.filter);
    let summary = store.import_backup(uid, parsed).await.unwrap();
    assert_eq!(summary.goals, 2);
    let listed = store.list_goals(uid).await.unwrap();
    assert_eq!(
        listed.iter().find(|x| x.id == g.id).unwrap().filter,
        g.filter
    );
}

#[tokio::test]
async fn wear_snapshot_carries_combined_scope_and_start_accepts_it() {
    let (_d, store, uid) = setup().await;
    let c = catalog(&store, uid).await;
    // Fill the Quick Start catalog past its cap with names sorting first.
    for i in 0..14 {
        store
            .create_project(
                uid,
                ProjectInput {
                    id: None,
                    name: format!("A{i:02}"),
                    client_id: None,
                    color: None,
                    icon: None,
                    pinned: false,
                },
            )
            .await
            .unwrap();
    }
    let g = store
        .create_goal(
            uid,
            input(
                GoalScope::All,
                Some(filter(Some(c.p), None, vec![c.a, c.b])),
            ),
        )
        .await
        .unwrap();
    // A daily scoped goal never becomes the «today» target.
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    assert_eq!(snap.daily_goal_target_ms, None);
    let s = snap.goals_summary.iter().find(|x| x.id == g.id).unwrap();
    assert_eq!(s.scope, Some(GoalScope::Project(c.p)));
    assert_eq!(s.project_id, Some(c.p));
    assert_eq!(s.tag_ids.as_deref(), Some(&[c.a, c.b][..]));
    assert_eq!(s.tag_match, None);
    assert!(
        snap.projects.iter().any(|p| p.id == c.p),
        "goal project kept"
    );
    assert_eq!(snap.projects.len(), 12);
    let names: Vec<_> = snap
        .projects
        .iter()
        .map(|p| p.name.to_lowercase())
        .collect();
    assert!(names.windows(2).all(|w| w[0] <= w[1]), "still alphabetical");
    assert!(serde_json::to_string(&snap).unwrap().len() < 4095);

    // Launch the goal's scope from the watch: task + tags.
    let snap = store
        .wear_action(
            uid,
            WearActionRequest {
                action: WearAction::Start,
                client_action_id: Some("goal-start".into()),
                task_id: Some(c.t),
                tag_id: Some(c.a),
                tag_ids: Some(vec![c.a, c.b]),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let timer = snap
        .active_timers
        .iter()
        .find(|t| t.client_ref.as_deref() == Some("goal-start"))
        .unwrap();
    assert_eq!(timer.project_id, Some(c.p), "project implied by the task");
    assert_eq!(timer.tag_ids.as_deref(), Some(&[c.a, c.b][..]));
    let entry = store.get_entry(uid, timer.entry_id).await.unwrap();
    assert_eq!(entry.task_id, Some(c.t));
    // A task outside the given project is refused; task_id is start-only.
    let bad = store
        .wear_action(
            uid,
            WearActionRequest {
                action: WearAction::Start,
                project_id: Some(c.q),
                task_id: Some(c.t),
                ..Default::default()
            },
        )
        .await;
    assert!(bad.is_err());
    let bad = store
        .wear_action(
            uid,
            WearActionRequest {
                action: WearAction::Pause,
                entry_id: Some(timer.entry_id),
                tag_ids: Some(vec![c.a]),
                ..Default::default()
            },
        )
        .await;
    assert!(bad.is_err());
}

#[tokio::test]
async fn wear_snapshot_sheds_filters_to_fit_the_budget() {
    let (_d, store, uid) = setup().await;
    let c = catalog(&store, uid).await;
    let mut tags = vec![c.a, c.b];
    for i in 0..10 {
        tags.push(
            store
                .create_tag(
                    uid,
                    TagInput {
                        id: None,
                        name: format!("t{i}"),
                        color: None,
                        icon: None,
                    },
                )
                .await
                .unwrap()
                .id,
        );
    }
    for i in 0..5 {
        let mut gi = input(GoalScope::All, Some(filter(Some(c.p), None, tags.clone())));
        gi.name = format!("Meta {i}");
        store.create_goal(uid, gi).await.unwrap();
    }
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    assert_eq!(snap.goals_summary.len(), 5);
    assert!(serde_json::to_string(&snap).unwrap().len() < 4095);
    // `scope` stays for every goal; the first goals keep the detail.
    assert!(snap.goals_summary.iter().all(|g| g.scope.is_some()));
    assert!(snap.goals_summary[0].tag_ids.is_some());
    assert!(snap.goals_summary[4].tag_ids.is_none());
}
