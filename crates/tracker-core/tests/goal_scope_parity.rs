//! Runs the Rust side of the shared goal-scope parity table
//! (`tests/fixtures/goal_scope_parity.json`, also run by the web client's
//! `src/lib/scope.test.mjs`).

use chrono::Utc;
use serde_json::Value;
use tracker_core::models::{EntryFields, Goal, GoalFilter, GoalPeriod, GoalScope, TimeEntry};
use uuid::Uuid;

const TABLE: &str = include_str!("fixtures/goal_scope_parity.json");

fn goal(scope: GoalScope, filter: Option<GoalFilter>) -> Goal {
    Goal {
        id: Uuid::new_v4(),
        user_id: Uuid::nil(),
        name: "G".into(),
        target_seconds: 60,
        period: GoalPeriod::Daily,
        scope,
        filter,
        start_date: None,
        end_date: None,
        archived: false,
        revision: 0,
        updated_at: Utc::now(),
        deleted_at: None,
    }
}

#[test]
fn normalize_matches_the_shared_table() {
    let table: Value = serde_json::from_str(TABLE).unwrap();
    let cases = table["normalize"].as_array().unwrap();
    assert!(cases.len() >= 10);
    for case in cases {
        // Duplicate tags are a validation error on write; the canonical form
        // (what `to_scope` sees) drops them, as the web client does.
        let filter: GoalFilter = serde_json::from_value(case["filter"].clone()).unwrap();
        let (scope, out) = filter.to_scope();
        let expected_scope: GoalScope = serde_json::from_value(case["scope"].clone()).unwrap();
        assert_eq!(scope, expected_scope, "{case}");
        let out_json = out.map_or(Value::Null, |f| serde_json::to_value(f).unwrap());
        assert_eq!(out_json, case["filter_out"], "{case}");
        // Through a goal as well (validate = normalize), when tags are unique.
        let unique = {
            let mut seen = std::collections::HashSet::new();
            filter.tag_ids.iter().all(|t| seen.insert(*t))
        };
        if unique {
            let mut g = goal(GoalScope::All, Some(filter));
            g.validate().unwrap();
            assert_eq!(g.scope, expected_scope, "{case}");
            assert_eq!(
                g.filter
                    .map_or(Value::Null, |f| serde_json::to_value(f).unwrap()),
                case["filter_out"]
            );
        }
    }
}

#[test]
fn matches_entry_follows_the_shared_table() {
    let table: Value = serde_json::from_str(TABLE).unwrap();
    for case in table["matches"].as_array().unwrap() {
        let g = &case["goal"];
        let scope: GoalScope = serde_json::from_value(g["scope"].clone()).unwrap();
        let filter: Option<GoalFilter> = g
            .get("filter")
            .map(|f| serde_json::from_value(f.clone()).unwrap());
        let e = &case["entry"];
        let fields = EntryFields {
            project_id: serde_json::from_value(e["project_id"].clone()).unwrap(),
            task_id: serde_json::from_value(e["task_id"].clone()).unwrap(),
            tag_ids: serde_json::from_value(e["tag_ids"].clone()).unwrap(),
            ..Default::default()
        };
        let entry =
            TimeEntry::start_running(Uuid::new_v4(), Uuid::nil(), fields, Utc::now(), Utc::now());
        let expected = case["expected"].as_bool().unwrap();
        assert_eq!(
            goal(scope, filter).matches_entry(&entry),
            expected,
            "{case}"
        );
    }
}
