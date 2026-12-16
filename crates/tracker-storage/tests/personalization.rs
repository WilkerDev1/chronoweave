//! Wave 2 data layer: tag badges, appearance settings, the Wear snapshot
//! extras, report evidence pages and «Dividir aquí».

use chrono::{DateTime, Duration, TimeZone, Utc};
use tracker_core::api::{
    EntryInput, ProjectInput, QuickActivityInput, QuickActivityPatch, ReportAttachmentsQuery,
    StartPomodoroRequest, StartTimerRequest, TagInput, TagPatch,
};
use tracker_core::models::{EntryKind, TimeEntry, TimerSegment, UserSettings};
use tracker_storage::{NewUser, StorageError, Store};
use uuid::Uuid;

const PNG: [u8; 11] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];

async fn user(store: &Store, email: &str) -> Uuid {
    store
        .create_user(NewUser {
            email: email.into(),
            password_hash: Some("x".into()),
            timezone: Some("America/Santo_Domingo".into()),
            ..Default::default()
        })
        .await
        .unwrap()
        .id
}

async fn setup() -> (tempfile::TempDir, Store, Uuid) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path().join("t.db")).await.unwrap();
    let uid = user(&store, "ana@example.com").await;
    (dir, store, uid)
}

fn entry(start: DateTime<Utc>, mins: i64) -> EntryInput {
    EntryInput {
        id: None,
        description: "Work".into(),
        notes: String::new(),
        project_id: None,
        task_id: None,
        tag_ids: vec![],
        quick_activity_id: None,
        kind: EntryKind::Logged,
        start_time: start,
        end_time: start + Duration::minutes(mins),
    }
}

fn validation_field(e: StorageError) -> String {
    match e {
        StorageError::Invalid(tracker_core::CoreError::Validation { field, .. }) => field,
        other => panic!("expected a validation error, got {other:?}"),
    }
}

#[tokio::test]
async fn tag_icons_round_trip_through_patch_sync_and_backup() {
    let (_d, store, uid) = setup().await;
    let tag = store
        .create_tag(
            uid,
            TagInput {
                name: "Remoto".into(),
                icon: Some("👩🏽‍💻".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(tag.icon.as_deref(), Some("👩🏽‍💻"));

    // Omitting `icon` keeps it; editing other fields never touches it.
    let renamed = store
        .update_tag(
            uid,
            tag.id,
            serde_json::from_value::<TagPatch>(serde_json::json!({ "name": "Remote" })).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(renamed.icon.as_deref(), Some("👩🏽‍💻"));
    // A flag and a Material key are both fine.
    let flag = store
        .update_tag(
            uid,
            tag.id,
            serde_json::from_value::<TagPatch>(serde_json::json!({ "icon": "🇩🇴" })).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(flag.icon.as_deref(), Some("🇩🇴"));
    // Two emojis or free text are rejected and change nothing.
    for bad in ["🎯🎯", "deep work"] {
        let err = store
            .update_tag(
                uid,
                tag.id,
                serde_json::from_value::<TagPatch>(serde_json::json!({ "icon": bad })).unwrap(),
            )
            .await
            .unwrap_err();
        assert_eq!(validation_field(err), "icon");
    }
    assert!(
        store
            .create_tag(
                uid,
                TagInput {
                    name: "Bad".into(),
                    icon: Some("two words".into()),
                    ..Default::default()
                },
            )
            .await
            .is_err()
    );

    // Sync carries the badge to other devices.
    let pull = store.pull_changes(uid, 0, None).await.unwrap();
    let synced = pull
        .changes
        .iter()
        .rev()
        .find(|c| c.entity_id == tag.id)
        .unwrap();
    assert_eq!(synced.payload["icon"], "🇩🇴");

    // Backups keep it; `null` clears it.
    let bundle = store.export_backup(uid).await.unwrap();
    assert_eq!(
        bundle
            .tags
            .iter()
            .find(|t| t.id == tag.id)
            .unwrap()
            .icon
            .as_deref(),
        Some("🇩🇴")
    );
    let cleared = store
        .update_tag(
            uid,
            tag.id,
            serde_json::from_value::<TagPatch>(serde_json::json!({ "icon": null })).unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cleared.icon, None);
    // Restore on a fresh device (JSON round trip like a downloaded file).
    let bundle = serde_json::from_str(&serde_json::to_string(&bundle).unwrap()).unwrap();
    let (_d2, fresh, other) = setup().await;
    fresh.import_backup(other, bundle).await.unwrap();
    let restored = fresh.list_tags(other).await.unwrap();
    assert!(restored.iter().any(|t| t.icon.as_deref() == Some("🇩🇴")));
}

#[tokio::test]
async fn project_and_quick_activity_icons_use_the_new_rule() {
    let (_d, store, uid) = setup().await;
    let p = store
        .create_project(
            uid,
            ProjectInput {
                name: "Tesis".into(),
                icon: Some("menu_book".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(p.icon.as_deref(), Some("menu_book"));
    assert!(
        store
            .create_project(
                uid,
                ProjectInput {
                    name: "Bad".into(),
                    icon: Some("📚📚".into()),
                    ..Default::default()
                },
            )
            .await
            .is_err()
    );
    let qa = store
        .create_quick_activity(
            uid,
            QuickActivityInput {
                name: "Correr".into(),
                icon: Some("🏃".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let patched = store
        .update_quick_activity(
            uid,
            qa.id,
            QuickActivityPatch {
                icon: Some(Some("❤️".into())),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(patched.icon.as_deref(), Some("❤️"));
}

#[tokio::test]
async fn appearance_settings_validate_and_survive_older_clients() {
    let (_d, store, uid) = setup().await;
    let fresh = store.get_settings(uid).await.unwrap();
    assert_eq!(fresh.settings.accent_preset_or_default(), "copper_ember");
    assert_eq!(fresh.settings.density_or_default(), "comfortable");
    assert_eq!(fresh.settings.idle_reminder_enabled, None);

    let mut s = fresh.settings.clone();
    s.accent_preset = Some("custom".into());
    s.custom_accent_hex = Some("#00897b".into());
    s.density = Some("compact".into());
    s.idle_reminder_enabled = Some(true);
    let saved = store.put_settings(uid, s, None).await.unwrap();
    assert_eq!(saved.settings.custom_accent_hex.as_deref(), Some("#00897B"));

    // A client that predates these fields saves settings without them.
    let old: UserSettings = serde_json::from_value(serde_json::json!({
        "timezone": "America/Santo_Domingo",
        "theme_mode": "dark",
    }))
    .unwrap();
    let kept = store.put_settings(uid, old, None).await.unwrap();
    assert_eq!(kept.settings.accent_preset.as_deref(), Some("custom"));
    assert_eq!(kept.settings.custom_accent_hex.as_deref(), Some("#00897B"));
    assert_eq!(kept.settings.density.as_deref(), Some("compact"));
    assert_eq!(kept.settings.idle_reminder_enabled, Some(true));

    // «Restablecer apariencia».
    let mut reset = kept.settings.clone();
    reset.accent_preset = Some("copper_ember".into());
    reset.custom_accent_hex = None;
    reset.density = Some("comfortable".into());
    let reset = store.put_settings(uid, reset, None).await.unwrap();
    assert_eq!(reset.settings.custom_accent_hex, None);

    for (field, patch) in [
        (
            "accent_preset",
            serde_json::json!({ "accent_preset": "neon" }),
        ),
        (
            "custom_accent_hex",
            serde_json::json!({ "accent_preset": "custom" }),
        ),
        (
            "custom_accent_hex",
            serde_json::json!({ "accent_preset": "custom", "custom_accent_hex": "teal" }),
        ),
        ("density", serde_json::json!({ "density": "cozy" })),
    ] {
        let s: UserSettings = serde_json::from_value(patch).unwrap();
        let err = store.put_settings(uid, s, None).await.unwrap_err();
        assert_eq!(validation_field(err), field);
    }
}

#[tokio::test]
async fn wear_snapshot_carries_icon_accent_and_pomodoro() {
    let (_d, store, uid) = setup().await;
    let project = store
        .create_project(
            uid,
            ProjectInput {
                name: "Código".into(),
                icon: Some("💻".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let qa = store
        .create_quick_activity(
            uid,
            QuickActivityInput {
                name: "Leer".into(),
                icon: Some("📚".into()),
                project_id: Some(project.id),
                pinned_to_wear: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    // Quick activity icon wins over the project's.
    store
        .start_timer(
            uid,
            StartTimerRequest {
                quick_activity_id: Some(qa.id),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    // A project-only timer shows the project's icon.
    store
        .start_timer(
            uid,
            StartTimerRequest {
                project_id: Some(project.id),
                description: Some("Refactor".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    // No badge at all: field omitted.
    store
        .start_timer(
            uid,
            StartTimerRequest {
                description: Some("Plain".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    let icon_of = |name: &str| {
        snap.active_timers
            .iter()
            .find(|t| t.name == name)
            .unwrap()
            .icon
            .clone()
    };
    assert_eq!(icon_of("Leer").as_deref(), Some("📚"));
    assert_eq!(icon_of("Refactor").as_deref(), Some("💻"));
    assert_eq!(icon_of("Plain"), None);
    assert_eq!(snap.accent_dark_hex.as_deref(), Some("#FFAF91"));
    assert!(snap.pomodoro.is_none());
    let json = serde_json::to_value(&snap).unwrap();
    assert!(json.get("pomodoro").is_none());
    let plain = json["active_timers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "Plain")
        .unwrap();
    assert!(plain.get("icon").is_none());

    // Accent follows the preset; a custom seed resolves to a ≥5:1 tone.
    let mut s = store.get_settings(uid).await.unwrap().settings;
    s.accent_preset = Some("deep_baltic".into());
    store.put_settings(uid, s.clone(), None).await.unwrap();
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    assert_eq!(snap.accent_dark_hex.as_deref(), Some("#83D5D8"));
    s.accent_preset = Some("custom".into());
    s.custom_accent_hex = Some("#000080".into());
    store.put_settings(uid, s, None).await.unwrap();
    let hex = store
        .wear_snapshot(uid, Utc::now())
        .await
        .unwrap()
        .accent_dark_hex
        .unwrap();
    let c = tracker_core::appearance::parse_hex(&hex).unwrap();
    assert!(tracker_core::appearance::contrast_ratio(c, (0, 0, 0)) >= 5.0);

    // Pomodoro summary once a focus block runs.
    store
        .start_pomodoro(
            uid,
            StartPomodoroRequest {
                block_id: Some("blk-1".into()),
                focus_seconds: 1500,
                short_seconds: 300,
                long_seconds: 900,
                description: Some("Foco".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    let p = snap.pomodoro.expect("pomodoro summary");
    assert_eq!(p.block_id, "blk-1");
    assert_eq!(p.focus_seconds, 1500);
    assert!(p.due_at_ms.is_some());
    assert!(p.remaining_seconds > 1400 && p.remaining_seconds <= 1500);
    let json = serde_json::to_value(store.wear_snapshot(uid, Utc::now()).await.unwrap()).unwrap();
    assert_eq!(json["pomodoro"]["phase"], "focus");
    assert!(json.to_string().len() < 4096);
}

#[tokio::test]
async fn report_attachments_match_report_filters_and_paginate() {
    let (_d, store, uid) = setup().await;
    let other = user(&store, "otro@example.com").await;
    let p1 = store
        .create_project(
            uid,
            ProjectInput {
                name: "Uno".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let tag = store
        .create_tag(
            uid,
            TagInput {
                name: "Evidencia".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    // Santo Domingo is UTC-4: local 2026-12-10 is [04:00Z, next 04:00Z).
    let day = |d: u32, h: u32| Utc.with_ymd_and_hms(2026, 12, d, h, 0, 0).unwrap();
    let mk = |start: DateTime<Utc>, project: Option<Uuid>, tags: Vec<Uuid>, kind: EntryKind| {
        let mut e = entry(start, 60);
        e.project_id = project;
        e.tag_ids = tags;
        e.kind = kind;
        e
    };
    let a = store
        .create_entry(
            uid,
            mk(day(10, 12), Some(p1.id), vec![tag.id], EntryKind::Logged),
        )
        .await
        .unwrap();
    let b = store
        .create_entry(uid, mk(day(11, 12), None, vec![], EntryKind::Planned))
        .await
        .unwrap();
    // Overlaps the range start (local 2026-12-10 00:00 = 04:00Z).
    let edge = store
        .create_entry(
            uid,
            mk(
                day(10, 3) + Duration::minutes(30),
                Some(p1.id),
                vec![],
                EntryKind::Logged,
            ),
        )
        .await
        .unwrap();
    // Outside the range (ends before local midnight of the 10th).
    let outside = store
        .create_entry(uid, mk(day(10, 2), Some(p1.id), vec![], EntryKind::Logged))
        .await
        .unwrap();
    let deleted = store
        .create_entry(uid, mk(day(11, 15), Some(p1.id), vec![], EntryKind::Logged))
        .await
        .unwrap();
    let mut files = Vec::new();
    for (e, n) in [(&a, 3), (&b, 2), (&edge, 1), (&outside, 1), (&deleted, 1)] {
        for i in 0..n {
            let mut bytes = PNG.to_vec();
            bytes.push(i as u8);
            bytes.extend_from_slice(e.id.as_bytes());
            files.push(
                store
                    .add_attachment(uid, e.id, &format!("f{i}.png"), bytes)
                    .await
                    .unwrap(),
            );
        }
    }
    store.delete_entry(uid, deleted.id).await.unwrap();
    // A deleted file of a matching entry is excluded too.
    let gone = store
        .add_attachment(uid, a.id, "gone.png", [PNG.to_vec(), vec![9, 9]].concat())
        .await
        .unwrap();
    store.delete_attachment(uid, gone.id).await.unwrap();
    // Another account's file in the same range never shows.
    let foreign = store
        .create_entry(other, entry(day(10, 13), 30))
        .await
        .unwrap();
    store
        .add_attachment(other, foreign.id, "x.png", PNG.to_vec())
        .await
        .unwrap();

    let q = |extra: serde_json::Value| -> ReportAttachmentsQuery {
        let mut base = serde_json::json!({ "from": "2026-12-10", "to": "2026-12-11" });
        base.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    };
    let now = day(15, 12);

    // Unfiltered: a (3) + b (2) + edge (1), newest entry first, then id desc.
    let all = store
        .report_attachments(uid, q(serde_json::json!({})), now)
        .await
        .unwrap();
    assert_eq!(all.items.len(), 6);
    assert!(all.next_cursor.is_none());
    let order: Vec<Uuid> = all.items.iter().map(|i| i.entry_id).collect();
    assert_eq!(&order[..2], &[b.id, b.id]);
    assert_eq!(&order[2..5], &[a.id, a.id, a.id]);
    assert_eq!(order[5], edge.id);
    let a_ids: Vec<String> = all.items[2..5].iter().map(|i| i.id.to_string()).collect();
    let mut sorted = a_ids.clone();
    sorted.sort_by(|x, y| y.cmp(x));
    assert_eq!(a_ids, sorted, "attachment id DESC within an entry");
    assert_eq!(all.items[0].entry_type, EntryKind::Planned);
    assert_eq!(all.items[2].entry_description, "Work");
    assert_eq!(all.items[2].project_id, Some(p1.id));
    assert_eq!(all.items[2].mime_type, "image/png");
    assert!(all.items[2].size_bytes > 0);

    // Pages of 4 then 2, with no duplicates.
    let page1 = store
        .report_attachments(uid, q(serde_json::json!({ "limit": 4 })), now)
        .await
        .unwrap();
    assert_eq!(page1.items.len(), 4);
    let cursor = page1.next_cursor.clone().expect("more pages");
    let page2 = store
        .report_attachments(
            uid,
            q(serde_json::json!({ "limit": 4, "cursor": cursor })),
            now,
        )
        .await
        .unwrap();
    assert_eq!(page2.items.len(), 2);
    assert!(page2.next_cursor.is_none());
    let joined: Vec<Uuid> = page1
        .items
        .iter()
        .chain(&page2.items)
        .map(|i| i.id)
        .collect();
    assert_eq!(joined, all.items.iter().map(|i| i.id).collect::<Vec<_>>());

    // Project filter, «Sin proyecto», tags (any of).
    let by_project = store
        .report_attachments(
            uid,
            q(serde_json::json!({ "project_ids": p1.id.to_string() })),
            now,
        )
        .await
        .unwrap();
    assert_eq!(by_project.items.len(), 4);
    let unassigned = store
        .report_attachments(
            uid,
            q(serde_json::json!({ "include_unassigned": true })),
            now,
        )
        .await
        .unwrap();
    assert_eq!(unassigned.items.len(), 2);
    assert!(unassigned.items.iter().all(|i| i.entry_id == b.id));
    let both = store
        .report_attachments(
            uid,
            q(serde_json::json!({ "project_ids": format!("{},__none__", p1.id) })),
            now,
        )
        .await
        .unwrap();
    assert_eq!(both.items.len(), 6);
    let tagged = store
        .report_attachments(
            uid,
            q(serde_json::json!({ "tag_ids": format!("{},{}", Uuid::new_v4(), tag.id) })),
            now,
        )
        .await
        .unwrap();
    assert_eq!(tagged.items.len(), 3);
    assert!(tagged.items.iter().all(|i| i.entry_id == a.id));

    // Limits and bad input.
    let max = store
        .report_attachments(uid, q(serde_json::json!({ "limit": 500 })), now)
        .await
        .unwrap();
    assert_eq!(max.items.len(), 6);
    assert!(
        store
            .report_attachments(uid, q(serde_json::json!({ "cursor": "nope" })), now)
            .await
            .is_err()
    );
    assert!(
        store
            .report_attachments(uid, q(serde_json::json!({ "project_ids": "x" })), now)
            .await
            .is_err()
    );
    assert!(
        store
            .report_attachments(
                uid,
                q(serde_json::json!({ "from": "2026-12-12", "to": "2026-12-11" })),
                now
            )
            .await
            .is_err()
    );
    // The other account only sees its own file.
    let theirs = store
        .report_attachments(other, q(serde_json::json!({})), now)
        .await
        .unwrap();
    assert_eq!(theirs.items.len(), 1);
    assert_eq!(theirs.items[0].entry_id, foreign.id);
}

#[tokio::test]
async fn split_entry_keeps_pauses_notes_and_files_on_the_original() {
    let (_d, store, uid) = setup().await;
    let tag = store
        .create_tag(
            uid,
            TagInput {
                name: "t".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let t0 = Utc::now() - Duration::hours(5);
    let mut input = entry(t0, 180);
    input.notes = "notas".into();
    input.tag_ids = vec![tag.id];
    let e = store.create_entry(uid, input).await.unwrap();
    // Add a pause through the sync path: 0–60, 90–180 minutes.
    let mut paused: TimeEntry = e.clone();
    paused.segments = vec![
        TimerSegment::closed(t0, t0 + Duration::minutes(60)),
        TimerSegment::closed(t0 + Duration::minutes(90), t0 + Duration::minutes(180)),
    ];
    paused.normalize();
    let change = tracker_core::sync::SyncChange {
        change_id: Uuid::new_v4(),
        entity_type: tracker_core::sync::SyncEntityType::TimeEntry,
        entity_id: e.id,
        base_revision: Some(e.revision),
        deleted: false,
        payload: Some(serde_json::to_value(&paused).unwrap()),
        updated_at: Utc::now(),
    };
    store.push_changes(uid, "test", vec![change]).await.unwrap();
    store
        .add_attachment(uid, e.id, "a.png", PNG.to_vec())
        .await
        .unwrap();
    let before = store.get_entry(uid, e.id).await.unwrap();
    let total = before.elapsed_ms(Utc::now());
    let seq_before = store.pull_changes(uid, 0, None).await.unwrap().next_seq;

    let split = store
        .split_entry(uid, e.id, t0 + Duration::minutes(120))
        .await
        .unwrap();
    assert_eq!(split.first.id, e.id);
    assert_eq!(split.first.notes, "notas");
    assert_eq!(split.first.attachments.len(), 1);
    assert_eq!(split.first.segments.len(), 2, "pause kept on the original");
    assert_eq!(split.first.end_time, Some(t0 + Duration::minutes(120)));
    assert_eq!(split.second.notes, "");
    assert!(split.second.attachments.is_empty());
    assert_eq!(split.second.tag_ids, vec![tag.id]);
    assert_eq!(split.second.description, "Work");
    assert_eq!(split.second.start_time, t0 + Duration::minutes(120));
    assert_eq!(split.second.end_time, Some(t0 + Duration::minutes(180)));
    assert_eq!(split.second.revision, 1);
    let now = Utc::now();
    assert_eq!(
        split.first.elapsed_ms(now) + split.second.elapsed_ms(now),
        total
    );
    // Both are persisted and logged for sync.
    let stored = store.get_entry(uid, split.second.id).await.unwrap();
    assert_eq!(stored.segments, split.second.segments);
    let pulled = store.pull_changes(uid, seq_before, None).await.unwrap();
    let ids: Vec<Uuid> = pulled.changes.iter().map(|c| c.entity_id).collect();
    assert!(ids.contains(&e.id) && ids.contains(&split.second.id));

    // Edges, running timers, deleted and foreign entries are refused.
    let err = store.split_entry(uid, e.id, t0).await.unwrap_err();
    assert_eq!(validation_field(err), "split_at");
    let running = store
        .start_timer(uid, StartTimerRequest::default())
        .await
        .unwrap()
        .started;
    assert!(
        store
            .split_entry(uid, running.id, Utc::now() - Duration::seconds(1))
            .await
            .is_err()
    );
    store.delete_entry(uid, split.second.id).await.unwrap();
    assert!(matches!(
        store
            .split_entry(uid, split.second.id, t0 + Duration::minutes(150))
            .await,
        Err(StorageError::NotFound(_))
    ));
    let other = user(&store, "otro@example.com").await;
    assert!(matches!(
        store
            .split_entry(other, e.id, t0 + Duration::minutes(30))
            .await,
        Err(StorageError::NotFound(_))
    ));
}

#[tokio::test]
async fn wear_snapshot_catalog_and_quick_start_actions() {
    use tracker_core::api::{
        ProjectPatch, WEAR_MAX_PROJECTS, WEAR_MAX_TAGS, WearAction, WearActionRequest,
    };
    use tracker_core::models::DEFAULT_PROJECT_COLOR;

    let (_d, store, uid) = setup().await;
    let mut tag_ids = Vec::new();
    for i in 0..14 {
        // Mixed case: ordering must ignore it.
        let name = if i % 2 == 0 {
            format!("Etiqueta {i:02}")
        } else {
            format!("etiqueta {i:02}")
        };
        let t = store
            .create_tag(
                uid,
                TagInput {
                    name,
                    color: (i != 0).then(|| "#943B20".into()),
                    icon: (i == 0).then(|| "🎯".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        tag_ids.push(t.id);
    }
    let gone = store
        .create_tag(
            uid,
            TagInput {
                name: "aaa borrada".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store.delete_tag(uid, gone.id).await.unwrap();
    let old = store
        .create_tag(
            uid,
            TagInput {
                name: "aaa archivada".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .update_tag(
            uid,
            old.id,
            TagPatch {
                archived: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    for i in 0..14 {
        store
            .create_project(
                uid,
                ProjectInput {
                    name: format!("Proyecto {i:02}"),
                    icon: (i == 0).then(|| "🎓".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
    }
    let archived = store
        .create_project(
            uid,
            ProjectInput {
                name: "AAA archivado".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .update_project(
            uid,
            archived.id,
            ProjectPatch {
                archived: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    let snap = store.wear_snapshot(uid, Utc::now()).await.unwrap();
    assert!(snap.projects.len() <= WEAR_MAX_PROJECTS && !snap.projects.is_empty());
    assert_eq!(snap.tags.len(), WEAR_MAX_TAGS);
    let lower = |v: Vec<String>| v.iter().map(|s| s.to_lowercase()).collect::<Vec<_>>();
    let pnames: Vec<String> = snap.projects.iter().map(|p| p.name.clone()).collect();
    let mut sorted = lower(pnames.clone());
    sorted.sort();
    assert_eq!(lower(pnames.clone()), sorted, "projects by name");
    assert!(pnames.iter().all(|n| n != "AAA archivado"));
    let tnames: Vec<String> = snap.tags.iter().map(|t| t.name.clone()).collect();
    assert_eq!(tnames[0], "Etiqueta 00");
    assert_eq!(tnames[1], "etiqueta 01", "case-insensitive order");
    assert!(tnames.iter().all(|n| !n.starts_with("aaa")), "{tnames:?}");
    assert_eq!(snap.tags[0].color, DEFAULT_PROJECT_COLOR, "colorless tag");
    assert_eq!(snap.tags[0].icon.as_deref(), Some("🎯"));
    assert_eq!(snap.tags[1].color, "#943B20");
    let p0 = snap
        .projects
        .iter()
        .find(|p| p.name == "Proyecto 00")
        .unwrap();
    assert_eq!(p0.icon.as_deref(), Some("🎓"));
    assert!(serde_json::to_string(&snap).unwrap().len() < 4096);

    let start = |project_id: Option<Uuid>, tag_id: Option<Uuid>, aid: &str| WearActionRequest {
        action: WearAction::Start,
        quick_activity_id: None,
        entry_id: None,
        entry_client_ref: None,
        client_action_id: Some(aid.into()),
        adjust_delta_secs: None,
        focus_target_secs: None,
        client_ts_ms: None,
        project_id,
        tag_id,
        ..Default::default()
    };
    // Free Quick Start: untagged, no project, empty label for the watch.
    let snap = store
        .wear_action(uid, start(None, None, "qs-free"))
        .await
        .unwrap();
    let free = snap
        .active_timers
        .iter()
        .find(|t| t.client_ref.as_deref() == Some("qs-free"))
        .unwrap();
    assert_eq!(free.name, "");
    assert_eq!(free.color, DEFAULT_PROJECT_COLOR);
    assert!(free.icon.is_none());
    let e = store.get_entry(uid, free.id).await.unwrap();
    assert!(e.project_id.is_none() && e.tag_ids.is_empty() && e.quick_activity_id.is_none());
    assert!(e.is_active());

    // Tag Quick Start: labelled by its tag.
    let snap = store
        .wear_action(uid, start(None, Some(tag_ids[0]), "qs-tag"))
        .await
        .unwrap();
    let t = snap
        .active_timers
        .iter()
        .find(|t| t.client_ref.as_deref() == Some("qs-tag"))
        .unwrap();
    assert_eq!(t.name, "#Etiqueta 00");
    assert_eq!(t.icon.as_deref(), Some("🎯"));
    assert_eq!(t.color, DEFAULT_PROJECT_COLOR);
    assert_eq!(
        store.get_entry(uid, t.id).await.unwrap().tag_ids,
        vec![tag_ids[0]]
    );

    // Project + tag Quick Start: the project wins the label, the tag is kept.
    let snap = store
        .wear_action(uid, start(Some(p0.id), Some(tag_ids[1]), "qs-both"))
        .await
        .unwrap();
    let t = snap
        .active_timers
        .iter()
        .find(|t| t.client_ref.as_deref() == Some("qs-both"))
        .unwrap();
    assert_eq!(t.name, "Proyecto 00");
    assert_eq!(t.icon.as_deref(), Some("🎓"));
    let e = store.get_entry(uid, t.id).await.unwrap();
    assert_eq!(e.project_id, Some(p0.id));
    assert_eq!(e.tag_ids, vec![tag_ids[1]]);

    // Replays are idempotent.
    let before = snap.active_timers.len();
    let snap = store
        .wear_action(uid, start(None, None, "qs-free"))
        .await
        .unwrap();
    assert_eq!(snap.active_timers.len(), before);
}

#[tokio::test]
async fn wear_bookmark_appends_marks_to_the_running_entry_notes() {
    use tracker_core::api::{EntryPatch, WearAction, WearActionRequest};
    use tracker_core::models::{MAX_NOTES_LEN, TimerState};
    let (_d, store, uid) = setup().await;
    let other = user(&store, "otro@example.com").await;
    const MIN: i64 = 60_000;
    // Every tap stays inside the 10-minute window, so its time is honoured.
    let base = Utc::now().timestamp_millis() - 1_000;
    let req = |action: WearAction,
               entry_id: Option<Uuid>,
               entry_ref: Option<&str>,
               aid: &str,
               ts: i64| WearActionRequest {
        action,
        quick_activity_id: None,
        entry_id,
        entry_client_ref: entry_ref.map(Into::into),
        client_action_id: Some(aid.into()),
        adjust_delta_secs: None,
        focus_target_secs: None,
        client_ts_ms: Some(ts),
        project_id: None,
        tag_id: None,
        ..Default::default()
    };
    // America/Santo_Domingo is UTC-4 all year.
    let hhmm = |ts: i64| {
        let local = DateTime::from_timestamp_millis(ts)
            .unwrap()
            .with_timezone(&chrono::FixedOffset::west_opt(4 * 3600).unwrap());
        local.format("%H:%M").to_string()
    };

    // Offline queue: start → adjust (+30 min) → pause → resume → bookmark.
    store
        .wear_action(
            uid,
            req(WearAction::Start, None, None, "s1", base - 9 * MIN),
        )
        .await
        .unwrap();
    let mut adjust = req(WearAction::Adjust, None, Some("s1"), "a1", base - 9 * MIN);
    adjust.adjust_delta_secs = Some(1800);
    let snap = store.wear_action(uid, adjust).await.unwrap();
    let id = snap
        .active_timers
        .iter()
        .find(|t| t.client_ref.as_deref() == Some("s1"))
        .unwrap()
        .id;
    store
        .update_entry(
            uid,
            id,
            EntryPatch {
                notes: Some("Idea previa".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .wear_action(
            uid,
            req(WearAction::Pause, None, Some("s1"), "p1", base - 7 * MIN),
        )
        .await
        .unwrap();

    // Paused: rejected without writing anything (no receipt either).
    let err = store
        .wear_action(
            uid,
            req(WearAction::Bookmark, Some(id), None, "b1", base - 7 * MIN),
        )
        .await
        .unwrap_err();
    assert_eq!(validation_field(err), "entry_id");
    assert_eq!(store.get_entry(uid, id).await.unwrap().notes, "Idea previa");

    store
        .wear_action(
            uid,
            req(WearAction::Resume, None, Some("s1"), "r1", base - 5 * MIN),
        )
        .await
        .unwrap();
    // A tap that falls inside the pause is out of range.
    let err = store
        .wear_action(
            uid,
            req(
                WearAction::Bookmark,
                Some(id),
                None,
                "b-gap",
                base - 6 * MIN,
            ),
        )
        .await
        .unwrap_err();
    assert_eq!(validation_field(err), "client_ts_ms");

    // Via the start's client ref; the same id was rejected before, so it
    // left no receipt and now applies. 30 (adjust) + 2 + 1 minutes worked.
    let before = store.get_entry(uid, id).await.unwrap();
    let at = base - 4 * MIN;
    store
        .wear_action(uid, req(WearAction::Bookmark, None, Some("s1"), "b1", at))
        .await
        .unwrap();
    let line = format!("- 🔖 Marca a las {} (+33m)", hhmm(at));
    let e = store.get_entry(uid, id).await.unwrap();
    assert_eq!(e.notes, format!("Idea previa\n{line}"));
    assert_eq!(e.state, TimerState::Running);
    assert_eq!(e.segments, before.segments);

    // A replay adds nothing; a second gesture in the same minute (by entry
    // id) appends its own line.
    store
        .wear_action(uid, req(WearAction::Bookmark, None, Some("s1"), "b1", at))
        .await
        .unwrap();
    assert_eq!(store.get_entry(uid, id).await.unwrap().notes, e.notes);
    store
        .wear_action(uid, req(WearAction::Bookmark, Some(id), None, "b2", at))
        .await
        .unwrap();
    let e = store.get_entry(uid, id).await.unwrap();
    assert_eq!(e.notes, format!("Idea previa\n{line}\n{line}"));

    // Others' entries and unknown refs are not found.
    let err = store
        .wear_action(other, req(WearAction::Bookmark, Some(id), None, "x1", at))
        .await
        .unwrap_err();
    assert!(matches!(err, StorageError::NotFound(_)), "{err:?}");
    let err = store
        .wear_action(other, req(WearAction::Bookmark, None, Some("s1"), "x2", at))
        .await
        .unwrap_err();
    assert!(matches!(err, StorageError::NotFound(_)), "{err:?}");
    let err = store
        .wear_action(uid, req(WearAction::Bookmark, None, Some("nope"), "x3", at))
        .await
        .unwrap_err();
    assert!(matches!(err, StorageError::NotFound(_)), "{err:?}");

    // Missing or both references fail validation.
    let err = store
        .wear_action(uid, req(WearAction::Bookmark, None, None, "x4", at))
        .await
        .unwrap_err();
    assert_eq!(validation_field(err), "entry_id");
    let err = store
        .wear_action(
            uid,
            req(WearAction::Bookmark, Some(id), Some("s1"), "x5", at),
        )
        .await
        .unwrap_err();
    assert_eq!(validation_field(err), "entry_id");

    // Over the notes limit: rejected, never truncated.
    let full = "x".repeat(MAX_NOTES_LEN - 10);
    let set_notes = |n: String| EntryPatch {
        notes: Some(n),
        ..Default::default()
    };
    store
        .update_entry(uid, id, set_notes(full.clone()))
        .await
        .unwrap();
    let err = store
        .wear_action(uid, req(WearAction::Bookmark, Some(id), None, "b3", at))
        .await
        .unwrap_err();
    assert_eq!(validation_field(err), "notes");
    assert_eq!(store.get_entry(uid, id).await.unwrap().notes, full);

    // A trailing newline is not doubled.
    store
        .update_entry(uid, id, set_notes("ok\n".into()))
        .await
        .unwrap();
    store
        .wear_action(uid, req(WearAction::Bookmark, Some(id), None, "b3", at))
        .await
        .unwrap();
    assert_eq!(
        store.get_entry(uid, id).await.unwrap().notes,
        format!("ok\n{line}")
    );

    // Completed: rejected.
    store
        .wear_action(
            uid,
            req(WearAction::Stop, None, Some("s1"), "st1", base - MIN),
        )
        .await
        .unwrap();
    let err = store
        .wear_action(
            uid,
            req(WearAction::Bookmark, Some(id), None, "b4", base - MIN),
        )
        .await
        .unwrap_err();
    assert_eq!(validation_field(err), "entry_id");
    assert_eq!(
        store.get_entry(uid, id).await.unwrap().notes,
        format!("ok\n{line}")
    );
}
