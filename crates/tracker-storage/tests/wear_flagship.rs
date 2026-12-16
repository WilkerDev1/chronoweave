//! Wear OS flagship contract (W1): `assign` / `title` / `note`, offline
//! replays (`wear_caps` bit 1), bookmark instants and «El hilo del día».

use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use serde_json::{Value, json};
use tracker_core::api::{
    EntryInput, GoalInput, ProjectInput, StartPomodoroRequest, StartTimerRequest, TagInput,
    TaskInput, WEAR_CAPS, WearActionRequest, WearSnapshot,
};
use tracker_core::models::{EntryKind, GoalPeriod, GoalScope, PomodoroPhase, TimerState};
use tracker_storage::{NewUser, StorageError, Store};
use uuid::Uuid;

const MIN: i64 = 60_000;

async fn setup(tz: &str) -> (tempfile::TempDir, Store, Uuid) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path().join("t.db")).await.unwrap();
    let user = store
        .create_user(NewUser {
            email: format!("{}@example.com", Uuid::new_v4()),
            password_hash: Some("x".into()),
            timezone: Some(tz.into()),
            ..Default::default()
        })
        .await
        .unwrap();
    (dir, store, user.id)
}

async fn act(store: &Store, uid: Uuid, body: Value) -> Result<WearSnapshot, StorageError> {
    let req: WearActionRequest = serde_json::from_value(body).unwrap();
    store.wear_action(uid, req).await
}

fn timer(snap: &WearSnapshot, id: Uuid) -> &tracker_core::api::WearTimer {
    snap.active_timers.iter().find(|t| t.id == id).unwrap()
}

#[tokio::test]
async fn spec_edit_actions_classify_a_local_start_without_touching_time() {
    let (_d, store, uid) = setup("America/Santo_Domingo").await;
    let p1 = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
    let t2 = Uuid::parse_str("22222222-2222-4222-8222-222222222222").unwrap();
    store
        .create_project(
            uid,
            ProjectInput {
                id: Some(p1),
                name: "Planos".into(),
                color: Some("#FFAF91".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .create_tag(
            uid,
            TagInput {
                id: Some(t2),
                name: "obra".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let now = Utc::now().timestamp_millis();
    let snap = act(
        &store,
        uid,
        json!({"action": "start", "client_action_id": "s1", "client_ts_ms": now - MIN}),
    )
    .await
    .unwrap();
    assert_eq!(snap.wear_caps, WEAR_CAPS);
    let eid = snap.active_timers[0].id;
    let before = store.get_entry(uid, eid).await.unwrap();
    // Free timer: revision + empty list, no project.
    let t = timer(&snap, eid);
    assert_eq!(t.tag_ids.as_deref(), Some(&[][..]));
    assert!(t.project_id.is_none());
    assert_eq!(t.revision, Some(before.revision));

    // The four independent bodies of the spec.
    let bodies = [
        json!({"action":"assign","client_action_id":"a1","client_ts_ms":now,"entry_client_ref":"s1","project_id":p1}),
        json!({"action":"assign","client_action_id":"a2","client_ts_ms":now,"entry_client_ref":"s1","add_tag_id":t2}),
        json!({"action":"title","client_action_id":"a3","client_ts_ms":now,"entry_client_ref":"s1","text":"Revisión de planos"}),
        json!({"action":"note","client_action_id":"a4","client_ts_ms":now,"entry_client_ref":"s1","text":"Falta la medida del patio."}),
    ];
    for b in &bodies {
        act(&store, uid, b.clone()).await.unwrap();
    }
    // Retries are no-ops: one line per note.
    for b in &bodies {
        act(&store, uid, b.clone()).await.unwrap();
    }
    let e = store.get_entry(uid, eid).await.unwrap();
    assert_eq!(e.project_id, Some(p1));
    assert_eq!(e.tag_ids, vec![t2]);
    assert_eq!(e.description, "Revisión de planos");
    assert_eq!(e.notes, "- Falta la medida del patio.");
    assert_eq!(e.segments, before.segments);
    assert_eq!(e.state, TimerState::Running);
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    let t = timer(&snap, eid);
    assert_eq!(t.name, "Revisión de planos");
    assert_eq!(t.project_id, Some(p1));
    assert_eq!(t.tag_ids, Some(vec![t2]));
    assert_eq!(t.revision, Some(e.revision));
    for id in ["a1", "a2", "a3", "a4"] {
        assert!(snap.acked_action_ids.iter().any(|a| a == id), "{id}");
    }

    // A second note gesture appends its own line.
    act(&store, uid, json!({"action":"note","client_action_id":"a5","client_ts_ms":now,"entry_client_ref":"s1","text":"Llamar al arquitecto"})).await.unwrap();
    let e = store.get_entry(uid, eid).await.unwrap();
    assert_eq!(
        e.notes,
        "- Falta la medida del patio.\n- Llamar al arquitecto"
    );

    // Remote edits need the revision the watch saw.
    let stale = e.revision - 1;
    let err = act(&store, uid, json!({"action":"title","client_action_id":"r1","client_ts_ms":now,"entry_id":eid,"text":"Otro","if_revision":stale})).await.unwrap_err();
    assert!(matches!(err, StorageError::Conflict { .. }), "{err:?}");
    let err = act(&store, uid, json!({"action":"title","client_action_id":"r2","client_ts_ms":now,"entry_id":eid,"text":"Otro"})).await.unwrap_err();
    assert!(matches!(err, StorageError::Invalid(_)), "{err:?}");
    act(&store, uid, json!({"action":"title","client_action_id":"r3","client_ts_ms":now,"entry_id":eid,"text":"Otro","if_revision":e.revision})).await.unwrap();
    // A rejected gesture writes no receipt: it can be corrected and resent.
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    assert!(!snap.acked_action_ids.iter().any(|a| a == "r1"));
    assert!(snap.acked_action_ids.iter().any(|a| a == "r3"));

    // Tag removal, project removal; tags may be added by server id
    // without a revision.
    let rev = store.get_entry(uid, eid).await.unwrap().revision;
    act(&store, uid, json!({"action":"assign","client_action_id":"r4","client_ts_ms":now,"entry_id":eid,"remove_tag_id":t2})).await.unwrap();
    act(&store, uid, json!({"action":"assign","client_action_id":"r5","client_ts_ms":now,"entry_id":eid,"clear_project":true,"if_revision":rev + 1})).await.unwrap();
    let e = store.get_entry(uid, eid).await.unwrap();
    assert!(e.tag_ids.is_empty() && e.project_id.is_none());
    assert_eq!(e.segments, before.segments);
    // Unknown references are rejected.
    let err = act(&store, uid, json!({"action":"assign","client_action_id":"r6","client_ts_ms":now,"entry_id":eid,"add_tag_id":Uuid::new_v4()})).await.unwrap_err();
    assert!(matches!(err, StorageError::Invalid(_)), "{err:?}");
    let err = act(&store, uid, json!({"action":"note","client_action_id":"r7","client_ts_ms":now,"entry_client_ref":"missing","text":"x"})).await.unwrap_err();
    assert!(matches!(err, StorageError::NotFound(_)), "{err:?}");

    // Another account cannot edit the entry.
    let other = store
        .create_user(NewUser {
            email: "intruso@example.com".into(),
            password_hash: Some("x".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let err = act(&store, other.id, json!({"action":"note","client_action_id":"steal","client_ts_ms":now,"entry_id":eid,"text":"x"})).await.unwrap_err();
    assert!(matches!(err, StorageError::NotFound(_)), "{err:?}");
}

#[tokio::test]
async fn assign_refuses_to_move_a_task_and_keeps_pomodoro_and_favorite() {
    let (_d, store, uid) = setup("UTC").await;
    let a = store
        .create_project(
            uid,
            ProjectInput {
                name: "A".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let b = store
        .create_project(
            uid,
            ProjectInput {
                name: "B".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let task = store
        .create_task(
            uid,
            TaskInput {
                id: None,
                project_id: a.id,
                name: "Muro".into(),
            },
        )
        .await
        .unwrap();
    let tag = store
        .create_tag(
            uid,
            TagInput {
                name: "foco".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let qa = store.list_quick_activities(uid).await.unwrap()[0].id;
    let started = store
        .start_pomodoro(
            uid,
            StartPomodoroRequest {
                block_id: Some("blk-1".into()),
                focus_seconds: 1500,
                short_seconds: 300,
                long_seconds: 900,
                entry: Some(StartTimerRequest {
                    quick_activity_id: Some(qa),
                    project_id: Some(a.id),
                    task_id: Some(task.id),
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let e = started.started;
    let now = Utc::now().timestamp_millis();
    for (id, op) in [
        ("m1", json!({"project_id": b.id, "if_revision": e.revision})),
        (
            "m2",
            json!({"clear_project": true, "if_revision": e.revision}),
        ),
    ] {
        let mut body =
            json!({"action":"assign","client_action_id":id,"client_ts_ms":now,"entry_id":e.id});
        body.as_object_mut()
            .unwrap()
            .extend(op.as_object().unwrap().clone());
        let err = act(&store, uid, body).await.unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("task"), "{msg}");
    }
    // Same project: accepted as a no-op; a tag is added around the task.
    act(&store, uid, json!({"action":"assign","client_action_id":"m3","client_ts_ms":now,"entry_id":e.id,"project_id":a.id,"if_revision":e.revision})).await.unwrap();
    act(&store, uid, json!({"action":"assign","client_action_id":"m4","client_ts_ms":now,"entry_id":e.id,"add_tag_id":tag.id})).await.unwrap();
    let after = store.get_entry(uid, e.id).await.unwrap();
    assert_eq!(after.project_id, Some(a.id));
    assert_eq!(after.task_id, Some(task.id));
    assert_eq!(after.quick_activity_id, Some(qa));
    assert!(after.tag_ids.contains(&tag.id));
    assert_eq!(after.segments, e.segments);
    let s = store.get_pomodoro(uid).await.unwrap().unwrap();
    assert_eq!(s.phase, PomodoroPhase::Focus);
    assert_eq!(s.entry_id, Some(e.id));
    assert_eq!(
        s.due_at.map(|d| d.timestamp_millis()),
        started.session.due_at.map(|d| d.timestamp_millis())
    );
}

/// Airplane mode for two hours: start → adjust → project → tag → title →
/// mark → note → pause → stop, with another timer running, replayed later
/// with the original times (`offline: true`), then replayed again.
#[tokio::test]
async fn offline_two_hour_chain_keeps_its_real_time() {
    let (_d, store, uid) = setup("UTC").await;
    let project = store
        .create_project(
            uid,
            ProjectInput {
                name: "Obra".into(),
                color: Some("#A5D3B7".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let tag = store
        .create_tag(
            uid,
            TagInput {
                name: "campo".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let other = store
        .start_timer(
            uid,
            StartTimerRequest {
                description: Some("Otro".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .started;

    let now = Utc::now().timestamp_millis();
    let t0 = now - 120 * MIN;
    let chain = [
        json!({"action":"start","client_action_id":"off-start","client_ts_ms":t0,"offline":true}),
        json!({"action":"adjust","client_action_id":"off-adj","client_ts_ms":t0 + MIN,"offline":true,"entry_client_ref":"off-start","adjust_delta_secs":300}),
        json!({"action":"assign","client_action_id":"off-proj","client_ts_ms":t0 + 2 * MIN,"offline":true,"entry_client_ref":"off-start","project_id":project.id}),
        json!({"action":"assign","client_action_id":"off-tag","client_ts_ms":t0 + 3 * MIN,"offline":true,"entry_client_ref":"off-start","add_tag_id":tag.id}),
        json!({"action":"title","client_action_id":"off-title","client_ts_ms":t0 + 4 * MIN,"offline":true,"entry_client_ref":"off-start","text":"Replanteo"}),
        json!({"action":"bookmark","client_action_id":"off-mark","client_ts_ms":t0 + 30 * MIN,"offline":true,"entry_client_ref":"off-start"}),
        json!({"action":"note","client_action_id":"off-note","client_ts_ms":t0 + 31 * MIN,"offline":true,"entry_client_ref":"off-start","text":"Estaca 3 movida"}),
        json!({"action":"pause","client_action_id":"off-pause","client_ts_ms":t0 + 90 * MIN,"offline":true,"entry_client_ref":"off-start"}),
        json!({"action":"stop","client_action_id":"off-stop","client_ts_ms":t0 + 100 * MIN,"offline":true,"entry_client_ref":"off-start"}),
    ];
    let mut eid = None;
    for b in &chain {
        let snap = act(&store, uid, b.clone()).await.unwrap();
        if eid.is_none() {
            eid = snap
                .active_timers
                .iter()
                .find(|t| t.client_ref.as_deref() == Some("off-start"))
                .map(|t| t.id);
        }
    }
    let eid = eid.unwrap();
    let check = |e: &tracker_core::models::TimeEntry| {
        assert_eq!(e.state, TimerState::Completed);
        // 5 adjusted + 90 worked minutes; the pause gap stays a gap.
        assert_eq!(e.elapsed_ms(Utc::now()), 95 * MIN);
        assert_eq!(e.start_time.timestamp_millis(), t0 - 5 * MIN);
        assert_eq!(e.end_time.unwrap().timestamp_millis(), t0 + 90 * MIN);
        assert_eq!(e.project_id, Some(project.id));
        assert_eq!(e.tag_ids, vec![tag.id]);
        assert_eq!(e.description, "Replanteo");
        let lines: Vec<&str> = e.notes.lines().collect();
        assert_eq!(lines.len(), 2, "{}", e.notes);
        assert!(
            lines[0].starts_with("- 🔖 Marca a las ") && lines[0].ends_with("(+35m)"),
            "{}",
            lines[0]
        );
        assert_eq!(lines[1], "- Estaca 3 movida");
    };
    check(&store.get_entry(uid, eid).await.unwrap());
    // The other timer kept running.
    assert!(store.get_entry(uid, other.id).await.unwrap().is_active());
    // Reconnecting again (lost acks) replays nothing.
    for b in &chain {
        act(&store, uid, b.clone()).await.unwrap();
    }
    check(&store.get_entry(uid, eid).await.unwrap());

    // The mark is in the thread at its own minute (when it is today).
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    let hilo = snap.hilo.unwrap();
    let mark = t0 + 30 * MIN;
    if mark >= hilo.d {
        let min = ((mark - hilo.d) / MIN) as u32;
        let (_, bi) = *hilo.m.iter().find(|(m, _)| *m == min).expect("mark drawn");
        let (start, dur, color) = hilo.b[bi as usize];
        assert!(start <= min && min < start + dur);
        assert_eq!(
            hilo.p[color as usize],
            ("A5D3B7".to_string(), "Obra".to_string())
        );
    }

    // Without `offline` the same 2 h old gesture collapses to «now»: that
    // is exactly what the capability prevents.
    let snap = act(
        &store,
        uid,
        json!({"action":"start","client_action_id":"legacy-start","client_ts_ms":t0}),
    )
    .await
    .unwrap();
    let legacy = snap
        .active_timers
        .iter()
        .find(|t| t.client_ref.as_deref() == Some("legacy-start"))
        .unwrap();
    assert!(legacy.running_since_ms.unwrap() >= now);
}

#[tokio::test]
async fn offline_replays_reject_future_stale_and_out_of_order_gestures() {
    let (_d, store, uid) = setup("UTC").await;
    let now = Utc::now().timestamp_millis();
    let err = act(&store, uid, json!({"action":"start","client_action_id":"f1","client_ts_ms":now + 10 * MIN,"offline":true})).await.unwrap_err();
    assert!(matches!(err, StorageError::Invalid(_)), "{err:?}");
    let err = act(&store, uid, json!({"action":"start","client_action_id":"f2","client_ts_ms":now - 31 * 1440 * MIN,"offline":true})).await.unwrap_err();
    assert!(matches!(err, StorageError::Invalid(_)), "{err:?}");
    // Nothing was written for the rejected gestures.
    assert!(
        store
            .wear_snapshot(uid, Utc::now())
            .await
            .unwrap()
            .active_timers
            .is_empty()
    );

    act(&store, uid, json!({"action":"start","client_action_id":"o1","client_ts_ms":now - 60 * MIN,"offline":true})).await.unwrap();
    act(&store, uid, json!({"action":"pause","client_action_id":"o2","client_ts_ms":now - 30 * MIN,"offline":true,"entry_client_ref":"o1"})).await.unwrap();
    // A resume older than the pause is a conflict, never a silent clamp.
    let err = act(&store, uid, json!({"action":"resume","client_action_id":"o3","client_ts_ms":now - 40 * MIN,"offline":true,"entry_client_ref":"o1"})).await.unwrap_err();
    assert!(matches!(err, StorageError::Conflict { .. }), "{err:?}");
    act(&store, uid, json!({"action":"resume","client_action_id":"o4","client_ts_ms":now - 20 * MIN,"offline":true,"entry_client_ref":"o1"})).await.unwrap();
    let err = act(&store, uid, json!({"action":"stop","client_action_id":"o5","client_ts_ms":now - 25 * MIN,"offline":true,"entry_client_ref":"o1"})).await.unwrap_err();
    assert!(matches!(err, StorageError::Conflict { .. }), "{err:?}");
    // A bookmark inside the pause gap is refused too.
    let err = act(&store, uid, json!({"action":"bookmark","client_action_id":"o6","client_ts_ms":now - 25 * MIN,"offline":true,"entry_client_ref":"o1"})).await.unwrap_err();
    assert!(matches!(err, StorageError::Invalid(_)), "{err:?}");
    act(&store, uid, json!({"action":"stop","client_action_id":"o7","client_ts_ms":now - 10 * MIN,"offline":true,"entry_client_ref":"o1"})).await.unwrap();
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    assert!(snap.active_timers.is_empty());
}

#[tokio::test]
async fn bookmarks_persist_their_instant_and_same_minute_duplicates() {
    let (_d, store, uid) = setup("America/Santo_Domingo").await;
    let now = Utc::now();
    let ms = now.timestamp_millis();
    let snap = act(
        &store,
        uid,
        json!({"action":"start","client_action_id":"b-start","client_ts_ms":ms - 5_000}),
    )
    .await
    .unwrap();
    let eid = snap.active_timers[0].id;
    let first = ms - 2_000;
    let second = ms - 1_000;
    act(&store, uid, json!({"action":"bookmark","client_action_id":"mk-1","client_ts_ms":first,"entry_client_ref":"b-start"})).await.unwrap();
    let snap = act(
        &store,
        uid,
        json!({"action":"bookmark","client_action_id":"mk-2","client_ts_ms":second,"entry_id":eid}),
    )
    .await
    .unwrap();
    // Replays draw nothing new.
    act(&store, uid, json!({"action":"bookmark","client_action_id":"mk-1","client_ts_ms":first,"entry_client_ref":"b-start"})).await.unwrap();
    let snap2 = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    for s in [&snap, &snap2] {
        let h = s.hilo.as_ref().unwrap();
        assert_eq!(h.z, "America/Santo_Domingo");
        assert_eq!(h.n, 1440);
        let expect: Vec<(u32, u32)> = [first, second]
            .iter()
            .filter(|t| **t >= h.d)
            .map(|t| (((t - h.d) / MIN) as u32, 0))
            .collect();
        assert_eq!(h.m, expect);
        assert_eq!(h.cut, 0);
        // Only worked time: no notes, no plans.
        assert!(!serde_json::to_string(h).unwrap().contains("Marca"));
    }
}

#[tokio::test]
async fn goals_carry_scope_and_end_and_daily_target_is_all_scoped() {
    let (_d, store, uid) = setup("America/Santo_Domingo").await;
    let p = store
        .create_project(
            uid,
            ProjectInput {
                name: "Tesis".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .create_goal(
            uid,
            GoalInput {
                id: None,
                name: "Tesis diaria".into(),
                target_seconds: 2 * 3600,
                period: GoalPeriod::Daily,
                scope: GoalScope::Project(p.id),
                start_date: None,
                end_date: None,
                filter: None,
            },
        )
        .await
        .unwrap();
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    // A project-scoped daily goal never pretends to be «today's» target.
    assert_eq!(snap.daily_goal_target_ms, None);
    let g = &snap.goals_summary[0];
    assert_eq!(g.scope, Some(GoalScope::Project(p.id)));
    let tz: chrono_tz::Tz = "America/Santo_Domingo".parse().unwrap();
    let today = tracker_core::time::local_date(Utc::now(), tz);
    let (_, end) = tracker_core::time::day_bounds(today, tz);
    assert_eq!(g.until_ms, Some(end.timestamp_millis()));
    store
        .create_goal(
            uid,
            GoalInput {
                id: None,
                name: "Total".into(),
                target_seconds: 6 * 3600,
                period: GoalPeriod::Daily,
                scope: GoalScope::All,
                start_date: None,
                end_date: None,
                filter: None,
            },
        )
        .await
        .unwrap();
    store
        .create_goal(
            uid,
            GoalInput {
                id: None,
                name: "Semana".into(),
                target_seconds: 20 * 3600,
                period: GoalPeriod::Weekly,
                scope: GoalScope::All,
                start_date: None,
                end_date: None,
                filter: None,
            },
        )
        .await
        .unwrap();
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    assert_eq!(snap.daily_goal_target_ms, Some(6 * 3_600_000));
    let all = snap
        .goals_summary
        .iter()
        .find(|g| g.name == "Total")
        .unwrap();
    assert_eq!(all.scope, Some(GoalScope::All));
    let week = snap
        .goals_summary
        .iter()
        .find(|g| g.name == "Semana")
        .unwrap();
    assert!(week.until_ms.unwrap() > end.timestamp_millis() - 1);
    let v = serde_json::to_value(all).unwrap();
    assert_eq!(v["scope"], json!({"type": "all"}));
}

/// 23 h and 25 h days in Madrid: `n` counts real minutes and blocks are
/// placed by minutes since local midnight.
#[tokio::test]
async fn hilo_follows_dst_days() {
    let (_d, store, uid) = setup("Europe/Madrid").await;
    let tz = chrono_tz::Europe::Madrid;
    let p = store
        .create_project(
            uid,
            ProjectInput {
                name: "Diseño".into(),
                color: Some("#FFAF91".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let local = |d: NaiveDate, h: u32, m: u32| -> DateTime<Utc> {
        tz.from_local_datetime(&d.and_hms_opt(h, m, 0).unwrap())
            .earliest()
            .unwrap()
            .with_timezone(&Utc)
    };
    for (date, n) in [
        (NaiveDate::from_ymd_opt(2026, 3, 29).unwrap(), 1380u32),
        (NaiveDate::from_ymd_opt(2026, 10, 25).unwrap(), 1500u32),
    ] {
        // 01:00–04:00 local spans the DST jump; 09:00–10:20 and a plan.
        for (s, e, kind) in [
            (local(date, 1, 0), local(date, 4, 0), EntryKind::Logged),
            (local(date, 9, 0), local(date, 10, 20), EntryKind::Logged),
            (local(date, 12, 0), local(date, 13, 0), EntryKind::Planned),
        ] {
            store
                .create_entry(
                    uid,
                    EntryInput {
                        id: None,
                        description: "x".into(),
                        notes: "secreto".into(),
                        project_id: Some(p.id),
                        task_id: None,
                        tag_ids: vec![],
                        quick_activity_id: None,
                        kind,
                        start_time: s,
                        end_time: e,
                    },
                )
                .await
                .unwrap();
        }
        let now = local(date, 23, 0);
        let snap = store.wear_snapshot(uid, now).await.unwrap();
        let h = snap.hilo.unwrap();
        let (day_start, _) = tracker_core::time::day_bounds(date, tz);
        assert_eq!(h.d, day_start.timestamp_millis(), "{date}");
        assert_eq!(h.n, n, "{date}");
        let real = |t: DateTime<Utc>| ((t - day_start).num_minutes()) as u32;
        assert_eq!(
            h.b,
            vec![
                (60, real(local(date, 4, 0)) - 60, 0),
                (real(local(date, 9, 0)), 80, 0)
            ],
            "{date}"
        );
        // Spring: 01:00–04:00 is 2 real hours; autumn: 4.
        let first = h.b[0].1;
        assert_eq!(first, if n == 1380 { 120 } else { 240 });
        assert_eq!(h.p, vec![("FFAF91".to_string(), "Diseño".to_string())]);
        assert!(!serde_json::to_string(&h).unwrap().contains("secreto"));
        // Total stays exact and independent of the thread's rounding.
        assert_eq!(snap.today_total_ms, (first as i64 + 80) * MIN);
    }
}
