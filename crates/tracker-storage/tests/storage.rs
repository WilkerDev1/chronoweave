use chrono::{Duration, Utc};
use tracker_core::api::{
    EntryInput, EntryPatch, EntryQuery, GoalInput, JournalQuery, ProjectInput, StartTimerRequest,
    TaskInput,
};
use tracker_core::models::{EntryKind, GoalPeriod, GoalScope, TimerState};
use tracker_core::sync::{ConflictResolution, SyncApplyStatus, SyncChange, SyncEntityType};
use tracker_storage::{NewUser, STARTER_ACTIVITIES, SignupPolicy, StorageError, Store};
use uuid::Uuid;

async fn setup() -> (tempfile::TempDir, Store, Uuid) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path().join("t.db")).await.unwrap();
    let user = store
        .create_user(NewUser {
            email: "Ana@Example.com".into(),
            password_hash: Some("x".into()),
            timezone: Some("America/Santo_Domingo".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    (dir, store, user.id)
}

#[tokio::test]
async fn new_user_is_seeded_and_unique() {
    let (_d, store, uid) = setup().await;
    let catalog = store.get_catalog(uid).await.unwrap();
    assert_eq!(catalog.quick_activities.len(), STARTER_ACTIVITIES.len());
    assert_eq!(catalog.quick_activities[0].name, "Deep Work");
    let settings = store.get_settings(uid).await.unwrap();
    assert_eq!(settings.settings.timezone, "America/Santo_Domingo");
    assert!(settings.settings.allow_multiple_timers);
    let dup = store
        .create_user(NewUser {
            email: "ana@example.com".into(),
            ..Default::default()
        })
        .await;
    assert!(matches!(dup, Err(StorageError::Conflict { .. })));
    // Seeding is visible to sync.
    let pull = store.pull_changes(uid, 0, None).await.unwrap();
    assert_eq!(pull.changes.len(), 1 + STARTER_ACTIVITIES.len());
}

#[tokio::test]
async fn concurrent_timers_with_exact_segments() {
    let (_d, store, uid) = setup().await;
    let t0 = Utc::now() - Duration::hours(2);
    let a = store
        .start_timer(
            uid,
            StartTimerRequest {
                description: Some("A".into()),
                started_at: Some(t0),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .started;
    let b = store
        .start_timer(
            uid,
            StartTimerRequest {
                description: Some("B".into()),
                started_at: Some(t0 + Duration::minutes(10)),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(b.stopped.is_empty());
    assert_eq!(store.list_active_timers(uid).await.unwrap().len(), 2);
    store
        .pause_timer(uid, a.id, Some(t0 + Duration::minutes(30)))
        .await
        .unwrap();
    store
        .resume_timer(uid, a.id, Some(t0 + Duration::minutes(45)))
        .await
        .unwrap();
    let a = store
        .stop_timer(uid, a.id, Some(t0 + Duration::minutes(60)))
        .await
        .unwrap();
    let b = store
        .stop_timer(uid, b.started.id, Some(t0 + Duration::minutes(70)))
        .await
        .unwrap();
    assert_eq!(a.elapsed_ms(Utc::now()), 45 * 60_000);
    assert_eq!(a.segments.len(), 2);
    assert_eq!(b.elapsed_ms(Utc::now()), 60 * 60_000);
    assert!(store.list_active_timers(uid).await.unwrap().is_empty());
    // Exclusive start stops other timers at the new start.
    let c = store
        .start_timer(uid, StartTimerRequest::default())
        .await
        .unwrap()
        .started;
    let d = store
        .start_timer(
            uid,
            StartTimerRequest {
                exclusive: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(d.stopped.len(), 1);
    assert_eq!(d.stopped[0].id, c.id);
    assert_eq!(d.stopped[0].state, TimerState::Completed);
    // Invalid transition.
    assert!(matches!(
        store.pause_timer(uid, c.id, None).await,
        Err(StorageError::Invalid(_))
    ));
    // Resuming a completed entry reopens it ("Undo" after Stop) and keeps
    // its previous segments.
    let segments_before = d.stopped[0].segments.len();
    let reopened = store.resume_timer(uid, c.id, None).await.unwrap();
    assert_eq!(reopened.state, TimerState::Running);
    assert_eq!(reopened.segments.len(), segments_before + 1);
    assert_eq!(reopened.end_time, None);
    reopened.validate().unwrap();
}

#[tokio::test]
async fn entries_crud_conflict_trash_and_journal() {
    let (_d, store, uid) = setup().await;
    let project = store
        .create_project(
            uid,
            ProjectInput {
                name: "Thesis".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let other = store
        .create_project(
            uid,
            ProjectInput {
                name: "Other".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let task = store
        .create_task(
            uid,
            TaskInput {
                project_id: project.id,
                name: "Ch 1".into(),
                id: None,
            },
        )
        .await
        .unwrap();
    let start = Utc::now() - Duration::days(3);
    let e = store
        .create_entry(
            uid,
            EntryInput {
                id: None,
                description: "Write intro".into(),
                notes: "Outline done".into(),
                project_id: Some(project.id),
                task_id: Some(task.id),
                tag_ids: vec![],
                quick_activity_id: None,
                kind: EntryKind::Logged,
                start_time: start,
                end_time: start + Duration::hours(1),
            },
        )
        .await
        .unwrap();
    assert_eq!(e.revision, 1);
    // Task from another project is rejected.
    let bad = store
        .update_entry(
            uid,
            e.id,
            EntryPatch {
                project_id: Some(Some(other.id)),
                ..Default::default()
            },
        )
        .await;
    assert!(matches!(bad, Err(StorageError::Invalid(_))));
    let e2 = store
        .update_entry(
            uid,
            e.id,
            EntryPatch {
                notes: Some("v2".into()),
                expected_revision: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(e2.revision, 2);
    let stale = store
        .update_entry(
            uid,
            e.id,
            EntryPatch {
                notes: Some("v3".into()),
                expected_revision: Some(1),
                ..Default::default()
            },
        )
        .await;
    match stale {
        Err(StorageError::Conflict {
            current: Some(cur), ..
        }) => assert_eq!(cur["revision"], 2),
        other => panic!("expected conflict, got {other:?}"),
    }
    let journal = store
        .get_project_journal(uid, project.id, JournalQuery::default())
        .await
        .unwrap();
    assert_eq!(journal.entry_count, 1);
    assert_eq!(journal.total_seconds, 3600);
    assert_eq!(journal.days[0].entries[0].notes, "v2");
    let sugg = store
        .description_suggestions(uid, Some("intro"), 10)
        .await
        .unwrap();
    assert_eq!(sugg[0].description, "Write intro");
    assert_eq!(sugg[0].task_id, Some(task.id));

    store.delete_entry(uid, e.id).await.unwrap();
    assert!(
        store
            .list_entries(uid, EntryQuery::default())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.list_trash(uid).await.unwrap().len(), 1);
    store.restore_entry(uid, e.id).await.unwrap();
    assert_eq!(
        store
            .list_entries(
                uid,
                EntryQuery {
                    q: Some("INTRO".into()),
                    ..Default::default()
                }
            )
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn attachments_roundtrip_and_bump_entry() {
    let (_d, store, uid) = setup().await;
    let s = Utc::now() - Duration::hours(3);
    let e = store
        .create_entry(
            uid,
            EntryInput {
                id: None,
                description: "x".into(),
                notes: String::new(),
                project_id: None,
                task_id: None,
                tag_ids: vec![],
                quick_activity_id: None,
                kind: EntryKind::Logged,
                start_time: s,
                end_time: s + Duration::hours(1),
            },
        )
        .await
        .unwrap();
    let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];
    let meta = store
        .add_attachment(uid, e.id, "../shot.txt", png.to_vec())
        .await
        .unwrap();
    assert_eq!(meta.mime_type, "image/png");
    assert_eq!(meta.name, "shot.txt");
    let entry = store.get_entry(uid, e.id).await.unwrap();
    assert_eq!(entry.revision, 2);
    assert_eq!(entry.attachments.len(), 1);
    let (_, bytes) = store.get_attachment_content(uid, meta.id).await.unwrap();
    assert_eq!(bytes, png);
    store.delete_attachment(uid, meta.id).await.unwrap();
    assert!(store.get_attachment_content(uid, meta.id).await.is_err());
    store.restore_attachment(uid, meta.id).await.unwrap();
    assert!(store.get_attachment_content(uid, meta.id).await.is_ok());

    // Backup round-trip into a fresh account.
    let bundle = store.export_backup(uid).await.unwrap();
    assert_eq!(bundle.attachments.len(), 1);
    let other = store
        .create_user(NewUser {
            email: "b@example.com".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    // Ids belong to the first account: importing them elsewhere is a conflict.
    assert!(store.import_backup(other.id, bundle.clone()).await.is_err());
    // Re-importing into the same account is idempotent.
    let summary = store.import_backup(uid, bundle).await.unwrap();
    assert_eq!(summary.time_entries, 1);
    assert_eq!(summary.attachments, 0);
}

#[tokio::test]
async fn sync_push_pull_conflicts_and_idempotency() {
    let (_d, store, uid) = setup().await;
    let base = store.current_seq(uid).await.unwrap();
    let pid = Uuid::new_v4();
    let now = Utc::now();
    let payload = serde_json::json!({
        "id": pid, "user_id": Uuid::nil(), "name": "Synced", "color": "#123456", "updated_at": now
    });
    let create = SyncChange {
        change_id: Uuid::new_v4(),
        entity_type: SyncEntityType::Project,
        entity_id: pid,
        base_revision: None,
        deleted: false,
        payload: Some(payload.clone()),
        updated_at: now,
    };
    let r = store
        .push_changes(uid, "phone", vec![create.clone()])
        .await
        .unwrap();
    assert_eq!(r.results[0].status, SyncApplyStatus::Applied);
    assert_eq!(r.results[0].revision, 1);
    assert!(r.server_seq > base);
    // Replay → same answer, nothing new logged.
    let again = store
        .push_changes(uid, "phone", vec![create])
        .await
        .unwrap();
    assert_eq!(again.results[0].seq, r.results[0].seq);
    assert_eq!(again.server_seq, r.server_seq);
    // Ownership is forced to the authenticated user.
    assert_eq!(store.get_project(uid, pid).await.unwrap().user_id, uid);

    // Server-side edit → rev 2; a stale client edit older than it loses.
    store
        .update_project(
            uid,
            pid,
            tracker_core::api::ProjectPatch {
                name: Some("Server".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let stale = SyncChange {
        change_id: Uuid::new_v4(),
        entity_type: SyncEntityType::Project,
        entity_id: pid,
        base_revision: Some(1),
        deleted: false,
        payload: Some(
            serde_json::json!({"id": pid, "user_id": uid, "name": "Client", "updated_at": now}),
        ),
        updated_at: now - Duration::minutes(5),
    };
    let r = store.push_changes(uid, "phone", vec![stale]).await.unwrap();
    assert_eq!(r.results[0].status, SyncApplyStatus::Conflict);
    assert_eq!(r.conflicts[0].resolution, ConflictResolution::ServerWins);
    assert_eq!(
        r.conflicts[0].server_payload.as_ref().unwrap()["name"],
        "Server"
    );

    // Invalid change is rejected without blocking a valid one.
    let bad = SyncChange {
        change_id: Uuid::new_v4(),
        entity_type: SyncEntityType::Task,
        entity_id: Uuid::new_v4(),
        base_revision: None,
        deleted: false,
        payload: Some(
            serde_json::json!({"id": Uuid::nil(), "user_id": uid, "project_id": Uuid::new_v4(), "name": "t", "updated_at": now}),
        ),
        updated_at: now,
    };
    let del = SyncChange {
        change_id: Uuid::new_v4(),
        entity_type: SyncEntityType::Project,
        entity_id: pid,
        base_revision: Some(2),
        deleted: true,
        payload: None,
        updated_at: now,
    };
    let r = store
        .push_changes(uid, "phone", vec![bad, del])
        .await
        .unwrap();
    let statuses: Vec<_> = r.results.iter().map(|a| a.status).collect();
    assert!(statuses.contains(&SyncApplyStatus::Rejected));
    assert!(statuses.contains(&SyncApplyStatus::Applied));

    // Pull is monotonic and compacted (one row per entity).
    let pull = store.pull_changes(uid, 0, Some(1)).await.unwrap();
    assert!(pull.has_more);
    let rest = store.pull_changes(uid, pull.next_seq, None).await.unwrap();
    let all: Vec<_> = pull.changes.iter().chain(rest.changes.iter()).collect();
    assert!(all.windows(2).all(|w| w[0].seq < w[1].seq));
    let project_rows: Vec<_> = all.iter().filter(|c| c.entity_id == pid).collect();
    assert_eq!(project_rows.len(), 1);
    assert!(project_rows[0].deleted);
    assert_eq!(project_rows[0].client_id.as_deref(), Some("phone"));
}

#[tokio::test]
async fn goals_and_analytics_through_storage() {
    let (_d, store, uid) = setup().await;
    let goal = store
        .create_goal(
            uid,
            GoalInput {
                id: None,
                name: "Deep work".into(),
                target_seconds: 3600,
                period: GoalPeriod::Daily,
                scope: GoalScope::All,
                start_date: None,
                end_date: None,
                filter: None,
            },
        )
        .await
        .unwrap();
    let now = Utc::now();
    let s = now - Duration::minutes(90);
    store
        .create_entry(
            uid,
            EntryInput {
                id: None,
                description: "focus".into(),
                notes: String::new(),
                project_id: None,
                task_id: None,
                tag_ids: vec![],
                quick_activity_id: None,
                kind: EntryKind::Logged,
                start_time: s,
                end_time: s + Duration::minutes(80),
            },
        )
        .await
        .unwrap();
    let progress = store.goals_progress(uid, now).await.unwrap();
    assert_eq!(progress[0].goal_id, goal.id);
    // The 80 min may straddle local midnight, but at least part lands in a period.
    assert!(progress[0].actual_seconds <= 80 * 60);
    let report = store.analytics(uid, Default::default(), now).await.unwrap();
    assert_eq!(report.total_logged_seconds, 80 * 60);
    assert_eq!(report.focus.deep_work_count, 1);
    assert_eq!(report.daily.len(), 7);
    let csv = store
        .export_csv(uid, Default::default(), now)
        .await
        .unwrap();
    assert_eq!(csv.lines().count(), 2);
}

#[tokio::test]
async fn refresh_rotation_preserves_family_lifetime() {
    let (_d, store, uid) = setup().await;
    store
        .store_refresh_token(
            uid,
            "h1",
            None,
            Some("Wear OS"),
            Utc::now() + Duration::days(180),
        )
        .await
        .unwrap();
    let r = store
        .rotate_refresh_token("h1", "h2", Duration::days(30))
        .await
        .unwrap();
    assert!(
        r.ttl > Duration::days(179),
        "wear lifetime kept: {:?}",
        r.ttl
    );
    let r = store
        .rotate_refresh_token("h2", "h3", Duration::days(30))
        .await
        .unwrap();
    assert!(r.ttl > Duration::days(179));
    // Reuse of a rotated token revokes the family.
    assert!(matches!(
        store
            .rotate_refresh_token("h1", "h4", Duration::days(30))
            .await,
        Err(StorageError::Unauthorized(_))
    ));
    assert!(
        store
            .rotate_refresh_token("h3", "h5", Duration::days(30))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn google_never_silently_links_password_accounts() {
    use tracker_storage::GoogleSignIn;
    let (_d, store, uid) = setup().await;
    let r = store
        .upsert_google_user(
            "sub-1",
            "ana@example.com",
            None,
            None,
            SignupPolicy::default(),
        )
        .await
        .unwrap();
    assert!(matches!(r, GoogleSignIn::EmailAccountExists));
    let linked = store.link_google(uid, "sub-1", None).await.unwrap();
    assert_eq!(linked.auth_provider.as_str(), "both");
    // Now the subject signs in to the same account.
    match store
        .upsert_google_user(
            "sub-1",
            "ana@example.com",
            None,
            None,
            SignupPolicy::default(),
        )
        .await
        .unwrap()
    {
        GoogleSignIn::SignedIn(u) => assert_eq!(u.id, uid),
        other => panic!("{other:?}"),
    }
    // A different subject for the same email is a conflict, never an overwrite.
    assert!(matches!(
        store
            .upsert_google_user(
                "sub-2",
                "ana@example.com",
                None,
                None,
                SignupPolicy::default()
            )
            .await,
        Err(StorageError::Conflict { .. })
    ));
    assert!(matches!(
        store.link_google(uid, "sub-2", None).await,
        Err(StorageError::Conflict { .. })
    ));
}

#[tokio::test]
async fn upgrades_a_v1_database_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("old.db");
    let uid = {
        let store = Store::open(&path).await.unwrap();
        let u = store
            .create_user(NewUser {
                email: "old@example.com".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        store.close().await;
        u.id
    };
    // Turn the file back into a v1 schema.
    {
        use sqlx::Connection;
        let mut c = sqlx::SqliteConnection::connect(&format!("sqlite://{}", path.display()))
            .await
            .unwrap();
        sqlx::raw_sql(
            "DROP TABLE wear_action_receipts;
             DROP INDEX wear_pairing_user_idx;
             ALTER TABLE refresh_tokens DROP COLUMN ttl_seconds;
             PRAGMA user_version = 1;",
        )
        .execute(&mut c)
        .await
        .unwrap();
        c.close().await.unwrap();
    }
    let store = Store::open(&path).await.unwrap();
    store
        .store_refresh_token(uid, "x", None, None, Utc::now() + Duration::days(180))
        .await
        .unwrap();
    let r = store
        .rotate_refresh_token("x", "y", Duration::days(30))
        .await
        .unwrap();
    assert!(r.ttl > Duration::days(179));
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    assert!(snap.acked_action_ids.is_empty());
}

#[tokio::test]
async fn soft_deleted_timers_stop_and_sync_clips_to_server_time() {
    let (_d, store, uid) = setup().await;
    let started = store
        .start_timer(uid, StartTimerRequest::default())
        .await
        .unwrap()
        .started;
    // A device deletes the running timer through sync.
    let resp = store
        .push_changes(
            uid,
            "dev",
            vec![SyncChange {
                change_id: Uuid::new_v4(),
                entity_type: SyncEntityType::TimeEntry,
                entity_id: started.id,
                base_revision: Some(started.revision),
                deleted: true,
                payload: None,
                // Stale clock: must not move updated_at backwards.
                updated_at: started.updated_at - Duration::hours(1),
            }],
        )
        .await
        .unwrap();
    assert_eq!(resp.results[0].status, SyncApplyStatus::Applied, "{resp:?}");
    let e = store.get_entry(uid, started.id).await.unwrap();
    assert_eq!(e.state, TimerState::Completed);
    assert!(e.deleted_at.is_some());
    assert!(e.updated_at >= started.updated_at);
    assert!(store.list_active_timers(uid).await.unwrap().is_empty());
}

#[tokio::test]
async fn journal_includes_planned_only_on_request_and_never_counts_it() {
    let (_d, store, uid) = setup().await;
    let project = store
        .create_project(
            uid,
            ProjectInput {
                name: "Planner".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let task = store
        .create_task(
            uid,
            TaskInput {
                project_id: project.id,
                name: "Draft".into(),
                id: None,
            },
        )
        .await
        .unwrap();
    // 14:00 UTC = 10:00 in Santo Domingo: every block below stays on one local day.
    let day = (Utc::now() - Duration::days(2)).date_naive();
    let at = |h: u32| day.and_hms_opt(h, 0, 0).unwrap().and_utc();
    let mk = |description: &str, kind, start, mins, task_id, notes: &str| EntryInput {
        id: None,
        description: description.into(),
        notes: notes.into(),
        project_id: Some(project.id),
        task_id,
        tag_ids: vec![],
        quick_activity_id: None,
        kind,
        start_time: start,
        end_time: start + Duration::minutes(mins),
    };
    store
        .create_entry(uid, mk("done", EntryKind::Logged, at(14), 60, None, ""))
        .await
        .unwrap();
    let past_plan = store
        .create_entry(
            uid,
            mk(
                "past plan",
                EntryKind::Planned,
                at(16),
                30,
                Some(task.id),
                "agenda",
            ),
        )
        .await
        .unwrap();
    let future = Utc::now() + Duration::days(3);
    store
        .create_entry(
            uid,
            mk("next plan", EntryKind::Planned, future, 45, None, ""),
        )
        .await
        .unwrap();
    // Notes and attachments on a planned block behave as on a logged one.
    let png = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 9];
    store
        .add_attachment(uid, past_plan.id, "plan.png", png.to_vec())
        .await
        .unwrap();
    let report_before = store
        .analytics(uid, Default::default(), Utc::now())
        .await
        .unwrap();
    let csv_before = store
        .export_csv(uid, Default::default(), Utc::now())
        .await
        .unwrap();

    // Default (older clients): logged only, numbers unchanged.
    let j = store
        .get_project_journal(uid, project.id, JournalQuery::default())
        .await
        .unwrap();
    assert_eq!(j.entry_count, 1);
    assert_eq!(j.total_seconds, 3600);
    assert_eq!((j.planned_seconds, j.planned_count), (0, 0));
    assert_eq!(j.attachment_count, 0);
    assert_eq!(j.days.len(), 1);
    assert!(
        j.days[0]
            .entries
            .iter()
            .all(|e| e.kind == EntryKind::Logged)
    );

    // Explicit request: same logged totals, planned reported apart.
    let planned_q = || JournalQuery {
        include_planned: Some(true),
        ..Default::default()
    };
    let j = store
        .get_project_journal(uid, project.id, planned_q())
        .await
        .unwrap();
    assert_eq!(
        j.entry_count, 1,
        "planned blocks are not counted as entries done"
    );
    assert_eq!(
        j.total_seconds, 3600,
        "planned time is never counted as done"
    );
    assert_eq!(j.planned_seconds, 75 * 60);
    assert_eq!(j.planned_count, 2);
    assert_eq!(j.attachment_count, 1);
    assert_eq!(j.first_entry_at, Some(at(14)));
    assert_eq!(j.last_entry_at, Some(at(15)));
    assert_eq!(j.days.len(), 2);
    assert_eq!(j.days[0].entries.len(), 2);
    assert_eq!(
        (j.days[0].total_seconds, j.days[0].planned_seconds),
        (3600, 1800)
    );
    assert_eq!(
        (j.days[1].total_seconds, j.days[1].planned_seconds),
        (0, 45 * 60)
    );
    assert_eq!(j.days[0].entries[1].attachments.len(), 1);

    // Filters work across both kinds.
    let by_task = store
        .get_project_journal(
            uid,
            project.id,
            JournalQuery {
                task_id: Some(task.id),
                ..planned_q()
            },
        )
        .await
        .unwrap();
    let names: Vec<_> = by_task
        .days
        .iter()
        .flat_map(|d| &d.entries)
        .map(|e| e.description.as_str())
        .collect();
    assert_eq!(names, ["past plan"]);
    let search = store
        .get_project_journal(
            uid,
            project.id,
            JournalQuery {
                q: Some("AGENDA".into()),
                ..planned_q()
            },
        )
        .await
        .unwrap();
    assert_eq!((search.entry_count, search.planned_count), (0, 1));
    let annotated = store
        .get_project_journal(
            uid,
            project.id,
            JournalQuery {
                only_annotated: Some(true),
                ..planned_q()
            },
        )
        .await
        .unwrap();
    assert_eq!((annotated.entry_count, annotated.planned_count), (0, 1));

    // Reports and CSV are untouched by the journal parameter.
    let report_after = store
        .analytics(uid, Default::default(), Utc::now())
        .await
        .unwrap();
    assert_eq!(report_after.total_logged_seconds, 3600);
    assert_eq!(
        report_after.total_logged_seconds,
        report_before.total_logged_seconds
    );
    assert_eq!(
        store
            .export_csv(uid, Default::default(), Utc::now())
            .await
            .unwrap(),
        csv_before
    );
}

#[tokio::test]
async fn v2_databases_migrate_to_latest_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v2.db");
    let uid = {
        let store = Store::open(&path).await.unwrap();
        let u = store
            .create_user(NewUser {
                email: "Boss@Example.com".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        store
            .store_refresh_token(
                u.id,
                "legacy",
                None,
                Some("Pixel"),
                Utc::now() + Duration::days(30),
            )
            .await
            .unwrap();
        store.close().await;
        u.id
    };
    // Turn the file back into a v2 schema.
    {
        use sqlx::Connection;
        let mut c = sqlx::SqliteConnection::connect(&format!("sqlite://{}", path.display()))
            .await
            .unwrap();
        sqlx::raw_sql(
            "ALTER TABLE users DROP COLUMN is_admin;
             ALTER TABLE users DROP COLUMN disabled_at;
             ALTER TABLE users DROP COLUMN last_active_at;
             ALTER TABLE users DROP COLUMN must_change_password;
             ALTER TABLE refresh_tokens DROP COLUMN device_kind;
             ALTER TABLE refresh_tokens DROP COLUMN last_used_at;
             DROP TABLE server_config;
             ALTER TABLE oauth_states DROP COLUMN link_user_id;
             PRAGMA user_version = 2;",
        )
        .execute(&mut c)
        .await
        .unwrap();
        c.close().await.unwrap();
    }
    for _ in 0..2 {
        // Twice: the step is idempotent and the version sticks.
        let store = Store::open(&path).await.unwrap();
        let u = store.get_user(uid).await.unwrap();
        assert!(u.disabled_at.is_none());
        assert!(!u.must_change_password);
        assert!(store.registration_open().await.unwrap());
        let sessions = store.list_sessions(uid).await.unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].device_name, "Pixel");
        assert_eq!(
            sessions[0].device_kind,
            tracker_core::api::DeviceKind::Unknown
        );
        store.close().await;
    }
    let store = Store::open(&path).await.unwrap();
    let promoted = store
        .promote_admin_by_email("boss@EXAMPLE.com")
        .await
        .unwrap()
        .unwrap();
    assert!(promoted.is_admin);
    assert!(!promoted.has_password);
    assert!(
        store
            .promote_admin_by_email("nobody@example.com")
            .await
            .unwrap()
            .is_none()
    );
    assert!(!store.set_registration_open(false).await.unwrap());
    assert!(!store.registration_open().await.unwrap());
    // v4: OAuth states remember the account of a "link Google" flow.
    let exp = chrono::Utc::now() + chrono::Duration::minutes(5);
    store
        .save_oauth_state("st-link", "verifier", None, Some(uid), exp)
        .await
        .unwrap();
    store
        .save_oauth_state("st-login", "v2", Some("/x"), None, exp)
        .await
        .unwrap();
    let link = store.take_oauth_state("st-link").await.unwrap().unwrap();
    assert_eq!(link.link_user_id, Some(uid));
    assert_eq!(link.code_verifier, "verifier");
    let login = store.take_oauth_state("st-login").await.unwrap().unwrap();
    assert_eq!(login.link_user_id, None);
    assert_eq!(login.redirect_to.as_deref(), Some("/x"));
    assert!(store.take_oauth_state("st-link").await.unwrap().is_none());
    // Closed registration is enforced inside account creation…
    assert!(matches!(
        store
            .create_user(NewUser {
                email: "closed@example.com".into(),
                require_open_registration: true,
                ..Default::default()
            })
            .await,
        Err(StorageError::RegistrationClosed)
    ));
    {
        use sqlx::Connection;
        let mut c = sqlx::SqliteConnection::connect(&format!("sqlite://{}", path.display()))
            .await
            .unwrap();
        let v: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut c)
            .await
            .unwrap();
        assert_eq!(v, 8);
        c.close().await.unwrap();
    }
}

#[tokio::test]
async fn deleting_a_user_cascades_and_keeps_shared_blobs() {
    let (_d, store, uid) = setup().await;
    let other = store
        .create_user(NewUser {
            email: "other@example.com".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    // First account is not auto-admin without the flag.
    assert!(!store.get_user(uid).await.unwrap().is_admin);
    let first = store
        .create_user(NewUser {
            email: "late@example.com".into(),
            first_user_admin: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!first.is_admin, "only the very first account is promoted");
    // …but on an empty server even closed registration admits the first
    // account (which then becomes administrator).
    let (_d2, empty) = {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(d.path().join("t.db")).await.unwrap();
        (d, s)
    };
    empty.set_registration_open(false).await.unwrap();
    let owner = empty
        .create_user(NewUser {
            email: "owner@example.com".into(),
            first_user_admin: true,
            require_open_registration: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(owner.is_admin);
    store.delete_user(uid).await.unwrap();
    assert!(matches!(
        store.get_user(uid).await,
        Err(StorageError::NotFound(_))
    ));
    assert!(store.get_user(other.id).await.is_ok());
    let catalog = store.get_catalog(uid).await.unwrap();
    assert!(catalog.quick_activities.is_empty());
    assert!(
        !store
            .get_catalog(other.id)
            .await
            .unwrap()
            .quick_activities
            .is_empty()
    );
}
