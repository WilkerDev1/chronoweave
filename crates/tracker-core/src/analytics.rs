//! Timezone-aware productivity analytics, goal pacing, CSV export and the
//! JSON backup schema.
//!
//! Durations are accumulated in milliseconds and exposed as whole seconds.
//! Paused gaps never count: every metric is computed from timer *segments*.

use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, Duration, NaiveDate, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::attachments::AttachmentMeta;
use crate::models::{
    Catalog, Client, EntryKind, Goal, GoalPeriod, GoalProgress, PacingStatus, Project,
    QuickActivity, SettingsRecord, Tag, Task, TimeEntry, User, UserSettings,
};
use crate::time::{
    Interval, clip, format_hms, local_date, local_midnight, month_end, month_start, range_bounds,
    split_by_local_day, split_by_local_hour, union_intervals, week_start_date,
};

/// Pomodoro / deep-work thresholds used for focus block counts.
pub const FOCUS_THRESHOLDS_SECONDS: [i64; 3] = [25 * 60, 45 * 60, 90 * 60];
/// Default deep-work block length (`DESIGN.md`: 30 minutes).
pub const DEFAULT_DEEP_WORK_THRESHOLD_SECONDS: i64 = 30 * 60;
/// Goal pacing tolerance as a fraction of the target (`DESIGN.md`: ±5 %).
pub const PACING_TOLERANCE: f64 = 0.05;
/// Days of history used for analytics streaks.
pub const STREAK_HISTORY_DAYS: i64 = 800;

#[derive(Debug, Clone)]
pub struct AnalyticsOptions {
    /// First local date (inclusive).
    pub from_date: NaiveDate,
    /// Last local date (inclusive).
    pub to_date: NaiveDate,
    pub tz: Tz,
    pub now: DateTime<Utc>,
    /// A day counts toward a streak with at least this much logged time.
    pub min_productive_seconds: i64,
    /// Blocks at least this long count as deep work (default 30 min).
    pub deep_work_threshold_seconds: i64,
}

impl AnalyticsOptions {
    pub fn new(from_date: NaiveDate, to_date: NaiveDate, tz: Tz, now: DateTime<Utc>) -> Self {
        Self {
            from_date,
            to_date,
            tz,
            now,
            min_productive_seconds: 60,
            deep_work_threshold_seconds: DEFAULT_DEEP_WORK_THRESHOLD_SECONDS,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FocusThresholdStat {
    pub min_seconds: i64,
    pub count: u32,
    pub seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FocusStats {
    pub block_count: u32,
    pub deep_work_seconds: i64,
    pub deep_work_count: u32,
    pub avg_block_seconds: i64,
    pub longest_block_seconds: i64,
    /// Share (0..1) of tracked time spent in blocks shorter than 25 minutes.
    pub fragmentation_score: f64,
    pub thresholds: Vec<FocusThresholdStat>,
}

/// 7×24 matrix: `cells[weekday][hour]` seconds; weekday 0 = Monday.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Heatmap {
    pub cells: Vec<Vec<i64>>,
    pub max_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DailyProjectSeconds {
    pub project_id: Option<Uuid>,
    pub seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DailyPoint {
    pub date: NaiveDate,
    pub logged_seconds: i64,
    pub planned_seconds: i64,
    /// Stacked series per project (sorted by seconds desc); empty for empty days.
    pub projects: Vec<DailyProjectSeconds>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BreakdownRow {
    pub key: String,
    pub id: Option<Uuid>,
    pub name: String,
    pub color: Option<String>,
    pub seconds: i64,
    /// Share of total logged time (tag rows may sum above 1 for multi-tag entries).
    pub share: f64,
    pub session_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Streaks {
    pub current: u32,
    pub best: u32,
    pub productive_days: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AnalyticsReport {
    pub from_date: NaiveDate,
    pub to_date: NaiveDate,
    pub timezone: String,
    pub total_logged_seconds: i64,
    /// Wall-clock logged time: concurrent timers counted once.
    #[serde(default)]
    pub unique_logged_seconds: i64,
    pub total_planned_seconds: i64,
    /// Share of planned time that was actually covered by logged work.
    pub planned_adherence_ratio: Option<f64>,
    pub entry_count: u32,
    pub active_days: u32,
    pub avg_seconds_per_active_day: i64,
    pub focus: FocusStats,
    pub heatmap: Heatmap,
    pub daily: Vec<DailyPoint>,
    pub by_project: Vec<BreakdownRow>,
    pub by_task: Vec<BreakdownRow>,
    pub by_tag: Vec<BreakdownRow>,
    pub by_description: Vec<BreakdownRow>,
    pub streaks: Streaks,
    pub goals: Vec<GoalProgress>,
}

fn secs(ms: i64) -> i64 {
    ms / 1000
}

fn live(entries: &[TimeEntry]) -> impl Iterator<Item = &TimeEntry> {
    entries.iter().filter(|e| e.deleted_at.is_none())
}

/// Worked intervals of an entry clipped to `[from, to)`.
pub fn clipped_intervals(
    entry: &TimeEntry,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Vec<(DateTime<Utc>, DateTime<Utc>)> {
    entry
        .intervals(now)
        .into_iter()
        .filter_map(|iv| clip(iv, (from, to)))
        .collect()
}

/// Logged milliseconds per local day for entries accepted by `filter`.
pub fn daily_totals_ms(
    entries: &[TimeEntry],
    tz: Tz,
    now: DateTime<Utc>,
    filter: impl Fn(&TimeEntry) -> bool,
) -> BTreeMap<NaiveDate, i64> {
    daily_totals_ms_within(entries, tz, now, None, filter)
}

/// Like [`daily_totals_ms`], with every interval first clipped to `bounds`
/// (so a timer left running for months never expands into months of days).
pub fn daily_totals_ms_within(
    entries: &[TimeEntry],
    tz: Tz,
    now: DateTime<Utc>,
    bounds: Option<Interval>,
    filter: impl Fn(&TimeEntry) -> bool,
) -> BTreeMap<NaiveDate, i64> {
    let mut map = BTreeMap::new();
    for e in live(entries).filter(|e| e.kind == EntryKind::Logged && filter(e)) {
        for iv in e.intervals(now) {
            let Some((s, t)) = (match bounds {
                Some(b) => clip(iv, b),
                None => Some(iv),
            }) else {
                continue;
            };
            for slice in split_by_local_day(s, t, tz) {
                *map.entry(slice.date).or_insert(0) += slice.ms();
            }
        }
    }
    map
}

/// Like [`daily_totals_ms_within`] but counts *unique* time: intervals of
/// the accepted entries are merged first, so two simultaneous timers make
/// one hour out of one hour (the Deck's «Único» total).
pub fn daily_union_ms_within(
    entries: &[TimeEntry],
    tz: Tz,
    now: DateTime<Utc>,
    bounds: Option<Interval>,
    filter: impl Fn(&TimeEntry) -> bool,
) -> BTreeMap<NaiveDate, i64> {
    let mut ivs = Vec::new();
    for e in live(entries).filter(|e| e.kind == EntryKind::Logged && filter(e)) {
        for iv in e.intervals(now) {
            if let Some(iv) = match bounds {
                Some(b) => clip(iv, b),
                None => Some(iv),
            } {
                ivs.push(iv);
            }
        }
    }
    let mut map = BTreeMap::new();
    for (s, t) in union_intervals(ivs) {
        for slice in split_by_local_day(s, t, tz) {
            *map.entry(slice.date).or_insert(0) += slice.ms();
        }
    }
    map
}

/// Current and best streak of consecutive productive days. "Today" not yet
/// being productive does not break the current streak.
pub fn compute_streaks(
    day_ms: &BTreeMap<NaiveDate, i64>,
    today: NaiveDate,
    min_productive_seconds: i64,
) -> Streaks {
    let threshold = min_productive_seconds.max(1) * 1000;
    let productive: Vec<NaiveDate> = day_ms
        .iter()
        .filter(|(d, ms)| **d <= today && **ms >= threshold)
        .map(|(d, _)| *d)
        .collect();
    let mut best = 0u32;
    let mut run = 0u32;
    let mut prev: Option<NaiveDate> = None;
    for d in &productive {
        run = match prev {
            Some(p) if *d - p == Duration::days(1) => run + 1,
            _ => 1,
        };
        best = best.max(run);
        prev = Some(*d);
    }
    let is_productive = |d: NaiveDate| day_ms.get(&d).is_some_and(|ms| *ms >= threshold);
    let mut cursor = if is_productive(today) {
        today
    } else {
        today - Duration::days(1)
    };
    let mut current = 0u32;
    while is_productive(cursor) {
        current += 1;
        cursor -= Duration::days(1);
    }
    Streaks {
        current,
        best,
        productive_days: productive.len() as u32,
    }
}

/// Focus blocks are the union of logged intervals (concurrent timers merge,
/// pauses split blocks).
pub fn focus_stats(
    blocks: &[(DateTime<Utc>, DateTime<Utc>)],
    deep_work_threshold_seconds: i64,
) -> FocusStats {
    let lengths: Vec<i64> = blocks
        .iter()
        .map(|(s, e)| secs((*e - *s).num_milliseconds()))
        .collect();
    let total: i64 = lengths.iter().sum();
    let deep: Vec<i64> = lengths
        .iter()
        .copied()
        .filter(|l| *l >= deep_work_threshold_seconds)
        .collect();
    let short: i64 = lengths
        .iter()
        .copied()
        .filter(|l| *l < FOCUS_THRESHOLDS_SECONDS[0])
        .sum();
    FocusStats {
        block_count: lengths.len() as u32,
        deep_work_seconds: deep.iter().sum(),
        deep_work_count: deep.len() as u32,
        avg_block_seconds: if lengths.is_empty() {
            0
        } else {
            total / lengths.len() as i64
        },
        longest_block_seconds: lengths.iter().copied().max().unwrap_or(0),
        fragmentation_score: if total == 0 {
            0.0
        } else {
            short as f64 / total as f64
        },
        thresholds: FOCUS_THRESHOLDS_SECONDS
            .iter()
            .map(|min| {
                let hits: Vec<i64> = lengths.iter().copied().filter(|l| l >= min).collect();
                FocusThresholdStat {
                    min_seconds: *min,
                    count: hits.len() as u32,
                    seconds: hits.iter().sum(),
                }
            })
            .collect(),
    }
}

struct Acc {
    id: Option<Uuid>,
    name: String,
    color: Option<String>,
    ms: i64,
    entries: u32,
}

fn finish(groups: HashMap<String, Acc>, total_ms: i64) -> Vec<BreakdownRow> {
    let mut rows: Vec<BreakdownRow> = groups
        .into_iter()
        .map(|(key, a)| BreakdownRow {
            key,
            id: a.id,
            name: a.name,
            color: a.color,
            seconds: secs(a.ms),
            share: if total_ms == 0 {
                0.0
            } else {
                a.ms as f64 / total_ms as f64
            },
            session_count: a.entries,
        })
        .collect();
    rows.sort_by(|a, b| b.seconds.cmp(&a.seconds).then_with(|| a.name.cmp(&b.name)));
    rows
}

fn add(
    groups: &mut HashMap<String, Acc>,
    key: String,
    id: Option<Uuid>,
    name: String,
    color: Option<String>,
    ms: i64,
) {
    let acc = groups.entry(key).or_insert(Acc {
        id,
        name,
        color,
        ms: 0,
        entries: 0,
    });
    acc.ms += ms;
    acc.entries += 1;
}

/// Computes the full analytics report for `[from_date, to_date]` in `opts.tz`.
/// `goals` are evaluated against the same entries (pass enough history for streaks).
pub fn build_report(
    entries: &[TimeEntry],
    catalog: &Catalog,
    goals: &[Goal],
    week_start: u8,
    opts: &AnalyticsOptions,
) -> AnalyticsReport {
    let tz = opts.tz;
    let now = opts.now;
    let (from, to) = range_bounds(opts.from_date, opts.to_date, tz);
    let projects: HashMap<Uuid, &Project> = catalog.projects.iter().map(|p| (p.id, p)).collect();
    let tasks: HashMap<Uuid, &Task> = catalog.tasks.iter().map(|t| (t.id, t)).collect();
    let tags: HashMap<Uuid, &Tag> = catalog.tags.iter().map(|t| (t.id, t)).collect();

    type DayAcc = (i64, i64, HashMap<Option<Uuid>, i64>);
    let mut daily: BTreeMap<NaiveDate, DayAcc> = BTreeMap::new();
    let mut d = opts.from_date;
    while d <= opts.to_date {
        daily.insert(d, (0, 0, HashMap::new()));
        d = match d.succ_opt() {
            Some(n) => n,
            None => break,
        };
    }

    let mut cells = vec![vec![0i64; 24]; 7];
    let mut logged_ms = 0i64;
    let mut planned_ms = 0i64;
    let mut entry_count = 0u32;
    let mut all_logged: Vec<(DateTime<Utc>, DateTime<Utc>)> = Vec::new();
    let mut logged_by_project: HashMap<Option<Uuid>, Vec<Interval>> = HashMap::new();
    let mut planned: Vec<(Option<Uuid>, Vec<Interval>)> = Vec::new();
    let (mut by_project, mut by_task, mut by_tag, mut by_desc) = (
        HashMap::new(),
        HashMap::new(),
        HashMap::new(),
        HashMap::new(),
    );

    for e in live(entries) {
        let ivs = clipped_intervals(e, from, to, now);
        let ms: i64 = ivs.iter().map(|(s, t)| (*t - *s).num_milliseconds()).sum();
        if ms == 0 {
            continue;
        }
        match e.kind {
            EntryKind::Planned => {
                planned_ms += ms;
                for (s, t) in &ivs {
                    for slice in split_by_local_day(*s, *t, tz) {
                        if let Some(day) = daily.get_mut(&slice.date) {
                            day.1 += slice.ms();
                        }
                    }
                }
                planned.push((e.project_id, ivs));
            }
            EntryKind::Logged => {
                entry_count += 1;
                logged_ms += ms;
                for (s, t) in &ivs {
                    for slice in split_by_local_day(*s, *t, tz) {
                        if let Some(day) = daily.get_mut(&slice.date) {
                            day.0 += slice.ms();
                            *day.2.entry(e.project_id).or_insert(0) += slice.ms();
                        }
                    }
                    for h in split_by_local_hour(*s, *t, tz) {
                        cells[h.weekday as usize][h.hour as usize] += h.ms;
                    }
                }
                all_logged.extend(ivs.iter().copied());
                logged_by_project
                    .entry(e.project_id)
                    .or_default()
                    .extend(ivs.iter().copied());

                let project = e.project_id.and_then(|id| projects.get(&id));
                let color = project.map(|p| p.color.clone());
                add(
                    &mut by_project,
                    format!(
                        "project:{}",
                        e.project_id.map_or("none".into(), |i| i.to_string())
                    ),
                    e.project_id,
                    project.map_or("Without project".into(), |p| p.name.clone()),
                    color.clone(),
                    ms,
                );
                let task = e.task_id.and_then(|id| tasks.get(&id));
                add(
                    &mut by_task,
                    format!(
                        "task:{}",
                        e.task_id.map_or("none".into(), |i| i.to_string())
                    ),
                    e.task_id,
                    task.map_or("Without task".into(), |t| t.name.clone()),
                    color.clone(),
                    ms,
                );
                if e.tag_ids.is_empty() {
                    add(
                        &mut by_tag,
                        "tag:none".into(),
                        None,
                        "No tag".into(),
                        None,
                        ms,
                    );
                }
                for tag_id in &e.tag_ids {
                    let tag = tags.get(tag_id);
                    add(
                        &mut by_tag,
                        format!("tag:{tag_id}"),
                        Some(*tag_id),
                        tag.map_or("Unknown tag".into(), |t| t.name.clone()),
                        tag.and_then(|t| t.color.clone()),
                        ms,
                    );
                }
                let desc = e.description.trim();
                add(
                    &mut by_desc,
                    format!("description:{}", desc.to_lowercase()),
                    None,
                    if desc.is_empty() {
                        "(No description)".into()
                    } else {
                        desc.to_string()
                    },
                    color,
                    ms,
                );
            }
        }
    }

    // Planned adherence: planned time covered by logged work on the same
    // project (or by any logged work when the plan has no project).
    let union_all = union_intervals(all_logged.clone());
    let union_by_project: HashMap<Option<Uuid>, Vec<_>> = logged_by_project
        .into_iter()
        .map(|(k, v)| (k, union_intervals(v)))
        .collect();
    // Overlapping plans are merged first so double-booked plans never
    // inflate the denominator.
    let mut planned_by_project: HashMap<Option<Uuid>, Vec<Interval>> = HashMap::new();
    for (project_id, ivs) in planned {
        planned_by_project
            .entry(project_id)
            .or_default()
            .extend(ivs);
    }
    let mut covered_ms = 0i64;
    let mut planned_union_ms = 0i64;
    for (project_id, ivs) in planned_by_project {
        let pool = match project_id {
            Some(_) => union_by_project
                .get(&project_id)
                .map(Vec::as_slice)
                .unwrap_or(&[]),
            None => union_all.as_slice(),
        };
        for iv in union_intervals(ivs) {
            planned_union_ms += (iv.1 - iv.0).num_milliseconds();
            for l in pool {
                if let Some((s, t)) = clip(iv, *l) {
                    covered_ms += (t - s).num_milliseconds();
                }
            }
        }
    }
    let unique_logged_ms: i64 = union_all
        .iter()
        .map(|(s, t)| (*t - *s).num_milliseconds())
        .sum();

    let max_cell = cells.iter().flatten().copied().max().unwrap_or(0);
    let heatmap = Heatmap {
        cells: cells
            .into_iter()
            .map(|row| row.into_iter().map(secs).collect())
            .collect(),
        max_seconds: secs(max_cell),
    };
    let daily_points: Vec<DailyPoint> = daily
        .into_iter()
        .map(|(date, (l, p, projects))| {
            let mut projects: Vec<DailyProjectSeconds> = projects
                .into_iter()
                .map(|(project_id, ms)| DailyProjectSeconds {
                    project_id,
                    seconds: secs(ms),
                })
                .collect();
            projects.sort_by(|a, b| {
                b.seconds
                    .cmp(&a.seconds)
                    .then_with(|| a.project_id.cmp(&b.project_id))
            });
            DailyPoint {
                date,
                logged_seconds: secs(l),
                planned_seconds: secs(p),
                projects,
            }
        })
        .collect();
    let active_days = daily_points.iter().filter(|d| d.logged_seconds > 0).count() as u32;

    // Streaks use all supplied history (not only the report window).
    let today = local_date(now, tz);
    let streak_bounds = (
        local_midnight(
            opts.from_date.min(today) - Duration::days(STREAK_HISTORY_DAYS),
            tz,
        ),
        to.max(now),
    );
    let streaks = compute_streaks(
        &daily_totals_ms_within(entries, tz, now, Some(streak_bounds), |_| true),
        today,
        opts.min_productive_seconds,
    );

    AnalyticsReport {
        from_date: opts.from_date,
        to_date: opts.to_date,
        timezone: tz.name().to_string(),
        total_logged_seconds: secs(logged_ms),
        unique_logged_seconds: secs(unique_logged_ms),
        total_planned_seconds: secs(planned_ms),
        planned_adherence_ratio: (planned_union_ms > 0)
            .then(|| (covered_ms as f64 / planned_union_ms as f64).clamp(0.0, 1.0)),
        entry_count,
        active_days,
        avg_seconds_per_active_day: if active_days == 0 {
            0
        } else {
            secs(logged_ms) / i64::from(active_days)
        },
        focus: focus_stats(&union_all, opts.deep_work_threshold_seconds),
        heatmap,
        daily: daily_points,
        by_project: finish(by_project, logged_ms),
        by_task: finish(by_task, logged_ms),
        by_tag: finish(by_tag, logged_ms),
        by_description: finish(by_desc, logged_ms),
        streaks,
        goals: goals
            .iter()
            .filter(|g| g.deleted_at.is_none() && !g.archived)
            .map(|g| goal_progress(g, entries, tz, week_start, now))
            .collect(),
    }
}

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

/// Inclusive local-date window of the goal period containing `date`.
pub fn period_window(goal: &Goal, date: NaiveDate, week_start: u8) -> (NaiveDate, NaiveDate) {
    match goal.period {
        GoalPeriod::Daily => (date, date),
        GoalPeriod::Weekly => {
            let s = week_start_date(date, week_start);
            (s, s + Duration::days(6))
        }
        GoalPeriod::Monthly => (month_start(date), month_end(date)),
        GoalPeriod::Custom => (
            goal.start_date.unwrap_or(date),
            goal.end_date.unwrap_or(date),
        ),
    }
}

fn previous_period(
    goal: &Goal,
    (start, _): (NaiveDate, NaiveDate),
    week_start: u8,
) -> Option<(NaiveDate, NaiveDate)> {
    match goal.period {
        GoalPeriod::Custom => None,
        _ => start.pred_opt().map(|d| period_window(goal, d, week_start)),
    }
}

/// How many past periods are scanned for streaks.
fn streak_lookback(period: GoalPeriod) -> usize {
    match period {
        GoalPeriod::Daily => 400,
        GoalPeriod::Weekly => 110,
        GoalPeriod::Monthly => 40,
        GoalPeriod::Custom => 1,
    }
}

/// Pacing for a linear plan: `Met` when the target is reached, otherwise
/// compares actual to the expected pace with a tolerance of ±5 % of target.
/// A non-positive target is trivially met.
pub fn pacing_status(actual: i64, target: i64, expected: i64) -> PacingStatus {
    if target <= 0 || actual >= target {
        return PacingStatus::Met;
    }
    let tolerance = (target as f64 * PACING_TOLERANCE).round() as i64;
    if actual >= expected + tolerance {
        PacingStatus::Ahead
    } else if actual + tolerance >= expected {
        PacingStatus::OnTrack
    } else {
        PacingStatus::Behind
    }
}

/// Progress, pacing and streaks of `goal` for the period containing `now`.
pub fn goal_progress(
    goal: &Goal,
    entries: &[TimeEntry],
    tz: Tz,
    week_start: u8,
    now: DateTime<Utc>,
) -> GoalProgress {
    goal_progress_inner(goal, entries, tz, week_start, now, true)
}

/// Current-period progress only (streaks are 0): cheap enough for watch
/// snapshots, which only need `entries` overlapping the current period.
pub fn goal_current_progress(
    goal: &Goal,
    entries: &[TimeEntry],
    tz: Tz,
    week_start: u8,
    now: DateTime<Utc>,
) -> GoalProgress {
    goal_progress_inner(goal, entries, tz, week_start, now, false)
}

fn goal_progress_inner(
    goal: &Goal,
    entries: &[TimeEntry],
    tz: Tz,
    week_start: u8,
    now: DateTime<Utc>,
    with_streaks: bool,
) -> GoalProgress {
    let today = local_date(now, tz);
    let target = goal.target_seconds;
    let window = period_window(goal, today, week_start);
    let (start_utc, end_utc) = range_bounds(window.0, window.1, tz);
    // Only the periods that can matter are expanded into days.
    let lookback_days = if with_streaks {
        match goal.period {
            GoalPeriod::Daily => streak_lookback(goal.period) as i64 + 1,
            GoalPeriod::Weekly => 7 * (streak_lookback(goal.period) as i64 + 1),
            GoalPeriod::Monthly => 31 * (streak_lookback(goal.period) as i64 + 1),
            GoalPeriod::Custom => 0,
        }
    } else {
        0
    };
    let bounds = (
        local_midnight(window.0 - Duration::days(lookback_days), tz),
        end_utc,
    );
    // Unique time: overlapping matching timers count once.
    let day_ms = daily_union_ms_within(entries, tz, now, Some(bounds), |e| goal.matches_entry(e));
    let sum =
        |(s, e): (NaiveDate, NaiveDate)| -> i64 { day_ms.range(s..=e).map(|(_, ms)| *ms).sum() };
    let actual = secs(sum(window));

    let fraction = if now <= start_utc {
        0.0
    } else if now >= end_utc {
        1.0
    } else {
        (now - start_utc).num_milliseconds() as f64
            / (end_utc - start_utc).num_milliseconds() as f64
    };
    let expected = (target as f64 * fraction).round() as i64;

    let in_bounds = |(s, e): (NaiveDate, NaiveDate)| {
        goal.start_date.is_none_or(|gs| e >= gs) && goal.end_date.is_none_or(|ge| s <= ge)
    };
    let met = |w: (NaiveDate, NaiveDate)| in_bounds(w) && secs(sum(w)) >= target;

    // Walk periods newest → oldest.
    let mut periods = vec![window];
    let mut cursor = window;
    let lookback = if with_streaks {
        streak_lookback(goal.period)
    } else {
        0
    };
    for _ in 0..lookback {
        match previous_period(goal, cursor, week_start) {
            Some(p) if in_bounds(p) => {
                periods.push(p);
                cursor = p;
            }
            _ => break,
        }
    }
    let flags: Vec<bool> = periods.iter().map(|w| met(*w)).collect();
    // The in-progress period only extends a streak, it never breaks it.
    let skip = usize::from(!flags[0]);
    let current = flags.iter().skip(skip).take_while(|m| **m).count() as u32;
    let mut best = 0u32;
    let mut run = 0u32;
    for f in flags.iter().rev() {
        run = if *f { run + 1 } else { 0 };
        best = best.max(run);
    }

    GoalProgress {
        goal_id: goal.id,
        period_start: window.0,
        period_end: window.1,
        actual_seconds: actual,
        target_seconds: target,
        progress_ratio: if target > 0 {
            actual as f64 / target as f64
        } else {
            0.0
        },
        remaining_seconds: (target - actual).max(0),
        expected_seconds: expected,
        pacing_status: pacing_status(actual, target, expected),
        current_streak: if with_streaks { current } else { 0 },
        best_streak: if with_streaks { best } else { 0 },
    }
}

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------

/// Quotes a CSV cell and neutralises spreadsheet formula injection: values
/// beginning (after leading whitespace) with `= + - @`, or with a tab / CR,
/// are prefixed with `'`.
pub fn csv_cell(value: &str) -> String {
    let dangerous =
        value.starts_with(['\t', '\r']) || value.trim_start().starts_with(['=', '+', '-', '@']);
    let v = if dangerous {
        format!("'{value}")
    } else {
        value.to_string()
    };
    format!("\"{}\"", v.replace('"', "\"\""))
}

pub const CSV_HEADER: [&str; 15] = [
    "id",
    "date",
    "start",
    "end",
    "duration_seconds",
    "duration",
    "description",
    "project",
    "client",
    "task",
    "tags",
    "kind",
    "state",
    "notes",
    "timezone",
];

/// Renders entries (sorted by start) as RFC 4180 CSV in the user's timezone.
pub fn export_csv(entries: &[TimeEntry], catalog: &Catalog, tz: Tz, now: DateTime<Utc>) -> String {
    let projects: HashMap<Uuid, &Project> = catalog.projects.iter().map(|p| (p.id, p)).collect();
    let clients: HashMap<Uuid, &Client> = catalog.clients.iter().map(|c| (c.id, c)).collect();
    let tasks: HashMap<Uuid, &Task> = catalog.tasks.iter().map(|t| (t.id, t)).collect();
    let tags: HashMap<Uuid, &Tag> = catalog.tags.iter().map(|t| (t.id, t)).collect();
    let mut sorted: Vec<&TimeEntry> = live(entries).collect();
    sorted.sort_by_key(|e| (e.start_time, e.id));

    let mut out = CSV_HEADER
        .iter()
        .map(|h| csv_cell(h))
        .collect::<Vec<_>>()
        .join(",");
    out.push_str("\r\n");
    let fmt = "%Y-%m-%d %H:%M:%S";
    for e in sorted {
        let ms = e.elapsed_ms(now);
        let project = e.project_id.and_then(|id| projects.get(&id));
        let client = project
            .and_then(|p| p.client_id)
            .and_then(|id| clients.get(&id));
        let start = e.effective_start().with_timezone(&tz);
        let end = e
            .end_time
            .map(|t| t.with_timezone(&tz).format(fmt).to_string())
            .unwrap_or_default();
        let tag_names: Vec<String> = e
            .tag_ids
            .iter()
            .map(|id| {
                tags.get(id)
                    .map_or_else(|| id.to_string(), |t| t.name.clone())
            })
            .collect();
        let row = [
            e.id.to_string(),
            start.format("%Y-%m-%d").to_string(),
            start.format(fmt).to_string(),
            end,
            (ms / 1000).to_string(),
            format_hms(ms),
            e.description.clone(),
            project.map(|p| p.name.clone()).unwrap_or_default(),
            client.map(|c| c.name.clone()).unwrap_or_default(),
            e.task_id
                .and_then(|id| tasks.get(&id))
                .map(|t| t.name.clone())
                .unwrap_or_default(),
            tag_names.join("; "),
            e.kind.as_str().to_string(),
            e.state.as_str().to_string(),
            e.notes.clone(),
            tz.name().to_string(),
        ];
        out.push_str(
            &row.iter()
                .map(|c| csv_cell(c))
                .collect::<Vec<_>>()
                .join(","),
        );
        out.push_str("\r\n");
    }
    out
}

// ---------------------------------------------------------------------------
// JSON full backup
// ---------------------------------------------------------------------------

/// Canonical backup format written by exports and the importer toolkit.
pub const BACKUP_FORMAT: &str = "chronoweave-backup-v1";
/// Format name used by early builds; still accepted on restore.
pub const LEGACY_BACKUP_FORMAT: &str = "tracker-backup";
pub const BACKUP_VERSION: u32 = 1;

/// Whether `format` / `version` describe a backup this build can restore.
pub fn is_supported_backup(format: &str, version: u32) -> bool {
    matches!(format, BACKUP_FORMAT | LEGACY_BACKUP_FORMAT) && version == BACKUP_VERSION
}

fn default_backup_version() -> u32 {
    BACKUP_VERSION
}

/// One attachment with its bytes. Serialised as `{ "meta": {...},
/// "content_base64": "..." }`; restores also accept the importer's flat
/// `{ "id", "entry_id", "name", ..., "data_base64" }` shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(from = "RawBackupAttachment")]
pub struct BackupAttachment {
    pub meta: AttachmentMeta,
    pub content_base64: String,
}

/// Flat attachment metadata as written by importers (lenient: bytes are
/// re-hashed, re-measured and re-sniffed on restore anyway).
#[derive(Debug, Clone, Deserialize)]
struct FlatAttachment {
    id: Uuid,
    entry_id: Uuid,
    name: String,
    #[serde(default)]
    mime_type: Option<String>,
    #[serde(default)]
    size: Option<i64>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    created_at: Option<DateTime<Utc>>,
    #[serde(default)]
    deleted_at: Option<DateTime<Utc>>,
    #[serde(alias = "content_base64")]
    data_base64: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
enum RawBackupAttachment {
    Nested {
        meta: AttachmentMeta,
        #[serde(alias = "data_base64")]
        content_base64: String,
    },
    Flat(FlatAttachment),
}

impl From<RawBackupAttachment> for BackupAttachment {
    fn from(raw: RawBackupAttachment) -> Self {
        match raw {
            RawBackupAttachment::Nested {
                meta,
                content_base64,
            } => Self {
                meta,
                content_base64,
            },
            RawBackupAttachment::Flat(f) => Self {
                meta: AttachmentMeta {
                    id: f.id,
                    entry_id: f.entry_id,
                    name: f.name,
                    mime_type: f
                        .mime_type
                        .unwrap_or_else(|| crate::attachments::OCTET_STREAM.into()),
                    size: f.size.unwrap_or(0),
                    sha256: f.sha256.unwrap_or_default(),
                    created_at: f.created_at.unwrap_or_else(Utc::now),
                    deleted_at: f.deleted_at,
                },
                content_base64: f.data_base64,
            },
        }
    }
}

/// Accepts a full [`SettingsRecord`], bare (possibly partial) [`UserSettings`]
/// or a `{ "settings": { ... } }` envelope. Missing fields take their
/// defaults and individually invalid values (e.g. an unknown enum value from
/// an older client) are skipped instead of failing the whole restore.
fn deserialize_backup_settings<'de, D>(d: D) -> Result<Option<SettingsRecord>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::de::Error;
    use serde_json::Value;
    let Some(value) = Option::<Value>::deserialize(d)? else {
        return Ok(None);
    };
    let Value::Object(mut obj) = value else {
        return Err(D::Error::custom("settings must be an object"));
    };
    let fields = match obj.remove("settings") {
        Some(Value::Object(inner)) => inner,
        Some(other) => {
            obj.insert("settings".into(), other);
            obj.clone()
        }
        None => obj.clone(),
    };
    let mut merged = serde_json::to_value(UserSettings::default()).map_err(D::Error::custom)?;
    if let Some(m) = merged.as_object_mut() {
        for (k, v) in fields {
            let Some(previous) = m.get(&k).cloned() else {
                continue;
            };
            m.insert(k.clone(), v);
            if serde_json::from_value::<UserSettings>(Value::Object(m.clone())).is_err() {
                m.insert(k, previous);
            }
        }
    }
    let settings: UserSettings = serde_json::from_value(merged).map_err(D::Error::custom)?;
    let user_id = obj
        .get("user_id")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let revision = obj.get("revision").and_then(Value::as_i64).unwrap_or(0);
    let updated_at = obj
        .get("updated_at")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_else(Utc::now);
    Ok(Some(SettingsRecord {
        user_id,
        settings,
        revision,
        updated_at,
    }))
}

/// Self-contained export of a user's data (including soft-deleted rows so a
/// restore is lossless). Attachments are inlined as base64.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BackupBundle {
    pub format: String,
    #[serde(default = "default_backup_version")]
    pub version: u32,
    #[serde(default = "Utc::now")]
    pub exported_at: DateTime<Utc>,
    #[serde(default)]
    pub user: Option<User>,
    #[serde(default, deserialize_with = "deserialize_backup_settings")]
    pub settings: Option<SettingsRecord>,
    #[serde(default)]
    pub clients: Vec<Client>,
    #[serde(default)]
    pub projects: Vec<Project>,
    #[serde(default)]
    pub tasks: Vec<Task>,
    #[serde(default)]
    pub tags: Vec<Tag>,
    #[serde(default)]
    pub quick_activities: Vec<QuickActivity>,
    #[serde(default)]
    pub goals: Vec<Goal>,
    #[serde(default)]
    pub time_entries: Vec<TimeEntry>,
    #[serde(default)]
    pub attachments: Vec<BackupAttachment>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ImportSummary {
    pub clients: u32,
    pub projects: u32,
    pub tasks: u32,
    pub tags: u32,
    pub quick_activities: u32,
    pub goals: u32,
    pub time_entries: u32,
    pub attachments: u32,
    pub settings: bool,
}

/// UTC instant at which local `date` begins (re-exported convenience).
pub fn date_start(date: NaiveDate, tz: Tz) -> DateTime<Utc> {
    local_midnight(date, tz)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{EntryFields, GoalScope};
    use chrono::TimeZone;

    fn utc(d: u32, h: u32, m: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 3, d, h, m, 0).unwrap()
    }
    fn date(d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 3, d).unwrap()
    }
    fn logged(user: Uuid, project: Option<Uuid>, s: DateTime<Utc>, e: DateTime<Utc>) -> TimeEntry {
        let fields = EntryFields {
            project_id: project,
            description: "Write".into(),
            ..Default::default()
        };
        TimeEntry::completed(Uuid::new_v4(), user, fields, EntryKind::Logged, s, e, s).unwrap()
    }

    #[test]
    fn midnight_split_and_empty_days_preserved() {
        let tz: Tz = "America/Santo_Domingo".parse().unwrap();
        let u = Uuid::new_v4();
        // 23:00 Mar 2 local → 01:00 Mar 3 local = 03:00Z → 05:00Z Mar 3.
        let entries = vec![logged(u, None, utc(3, 3, 0), utc(3, 5, 0))];
        let opts = AnalyticsOptions::new(date(1), date(4), tz, utc(5, 0, 0));
        let r = build_report(&entries, &Catalog::default(), &[], 1, &opts);
        assert_eq!(r.daily.len(), 4);
        assert_eq!(r.daily[0].logged_seconds, 0);
        assert_eq!(r.daily[1].logged_seconds, 3600);
        assert_eq!(r.daily[2].logged_seconds, 3600);
        assert_eq!(r.daily[3].logged_seconds, 0);
        assert_eq!(r.total_logged_seconds, 7200);
        // Heatmap: Monday 23h and Tuesday 0h.
        assert_eq!(r.heatmap.cells[0][23], 3600);
        assert_eq!(r.heatmap.cells[1][0], 3600);
    }

    #[test]
    fn focus_blocks_merge_concurrent_and_split_pauses() {
        let tz = chrono_tz::UTC;
        let u = Uuid::new_v4();
        let mut paused = TimeEntry::start_running(
            Uuid::new_v4(),
            u,
            EntryFields::default(),
            utc(2, 9, 0),
            utc(2, 9, 0),
        );
        paused.pause(utc(2, 9, 50)).unwrap(); // 50 min block
        paused.resume(utc(2, 10, 0)).unwrap();
        paused.stop(utc(2, 10, 10)).unwrap(); // 10 min block
        let overlapping_a = logged(u, None, utc(2, 13, 0), utc(2, 14, 0));
        let overlapping_b = logged(u, None, utc(2, 13, 30), utc(2, 14, 40)); // union 13:00-14:40 = 100 min
        let entries = vec![paused, overlapping_a, overlapping_b];
        let r = build_report(
            &entries,
            &Catalog::default(),
            &[],
            1,
            &AnalyticsOptions::new(date(2), date(2), tz, utc(3, 0, 0)),
        );
        let f = &r.focus;
        assert_eq!(f.block_count, 3);
        assert_eq!(f.longest_block_seconds, 100 * 60);
        assert_eq!(f.deep_work_count, 2);
        assert_eq!(f.deep_work_seconds, 150 * 60);
        assert_eq!(f.thresholds[0].count, 2); // >= 25m
        assert_eq!(f.thresholds[2].count, 1); // >= 90m
        assert!((f.fragmentation_score - 10.0 / 160.0).abs() < 1e-9);
        // Totals count each timer (concurrent time counts per timer).
        assert_eq!(r.total_logged_seconds, (60 + 60 + 70) * 60);
    }

    #[test]
    fn breakdowns_and_adherence() {
        let tz = chrono_tz::UTC;
        let u = Uuid::new_v4();
        let p = Uuid::new_v4();
        let mut catalog = Catalog::default();
        catalog.projects.push(Project {
            id: p,
            user_id: u,
            client_id: None,
            name: "Thesis".into(),
            color: "#112233".into(),
            icon: None,
            pinned: false,
            archived: false,
            revision: 1,
            updated_at: utc(1, 0, 0),
            deleted_at: None,
        });
        let plan = TimeEntry::completed(
            Uuid::new_v4(),
            u,
            EntryFields {
                project_id: Some(p),
                ..Default::default()
            },
            EntryKind::Planned,
            utc(2, 9, 0),
            utc(2, 11, 0),
            utc(1, 0, 0),
        )
        .unwrap();
        let entries = vec![
            plan,
            logged(u, Some(p), utc(2, 10, 0), utc(2, 12, 0)),
            logged(u, None, utc(2, 9, 0), utc(2, 10, 0)),
        ];
        let r = build_report(
            &entries,
            &catalog,
            &[],
            1,
            &AnalyticsOptions::new(date(2), date(2), tz, utc(3, 0, 0)),
        );
        assert_eq!(r.total_planned_seconds, 7200);
        assert_eq!(r.planned_adherence_ratio, Some(0.5));
        assert_eq!(r.by_project[0].name, "Thesis");
        assert_eq!(r.by_project[0].seconds, 7200);
        assert!((r.by_project[0].share - 2.0 / 3.0).abs() < 1e-9);
        assert_eq!(r.by_description[0].session_count, 2);
        assert_eq!(r.by_tag[0].name, "No tag");
    }

    #[test]
    fn streaks_tolerate_unfinished_today() {
        let mut m = BTreeMap::new();
        for d in [1, 2, 3, 5, 6, 7, 8] {
            m.insert(date(d), 3_600_000);
        }
        let s = compute_streaks(&m, date(9), 60);
        assert_eq!(s.current, 4);
        assert_eq!(s.best, 4);
        assert_eq!(s.productive_days, 7);
        assert_eq!(compute_streaks(&m, date(10), 60).current, 0);
    }

    #[test]
    fn goal_progress_and_pacing() {
        let tz = chrono_tz::UTC;
        let u = Uuid::new_v4();
        let goal = Goal {
            id: Uuid::new_v4(),
            user_id: u,
            name: "Daily 2h".into(),
            target_seconds: 7200,
            period: GoalPeriod::Daily,
            scope: GoalScope::All,
            filter: None,
            start_date: None,
            end_date: None,
            archived: false,
            revision: 1,
            updated_at: utc(1, 0, 0),
            deleted_at: None,
        };
        // Met on Mar 2,3,4; today (Mar 5) 1h logged by noon.
        let mut entries: Vec<TimeEntry> = (2..=4)
            .map(|d| logged(u, None, utc(d, 9, 0), utc(d, 11, 0)))
            .collect();
        entries.push(logged(u, None, utc(5, 8, 0), utc(5, 9, 0)));
        let p = goal_progress(&goal, &entries, tz, 1, utc(5, 12, 0));
        assert_eq!(p.actual_seconds, 3600);
        assert_eq!(p.remaining_seconds, 3600);
        assert_eq!(p.expected_seconds, 3600);
        assert_eq!(p.pacing_status, PacingStatus::OnTrack);
        assert_eq!(p.current_streak, 3);
        assert_eq!(p.best_streak, 3);
        assert_eq!(
            goal_progress(&goal, &entries, tz, 1, utc(5, 23, 0)).pacing_status,
            PacingStatus::Behind
        );
        assert_eq!(
            goal_progress(&goal, &entries, tz, 1, utc(5, 6, 0)).pacing_status,
            PacingStatus::Ahead
        );
        entries.push(logged(u, None, utc(5, 13, 0), utc(5, 14, 0)));
        let met = goal_progress(&goal, &entries, tz, 1, utc(5, 15, 0));
        assert_eq!(met.pacing_status, PacingStatus::Met);
        assert_eq!(met.current_streak, 4);

        let weekly = Goal {
            period: GoalPeriod::Weekly,
            target_seconds: 5 * 3600,
            ..goal.clone()
        };
        let w = goal_progress(&weekly, &entries, tz, 1, utc(5, 15, 0));
        assert_eq!(w.period_start, date(2));
        assert_eq!(w.period_end, date(8));
        assert_eq!(w.actual_seconds, 8 * 3600);
        assert_eq!(w.pacing_status, PacingStatus::Met);
    }

    fn goal_with(filter: Option<crate::models::GoalFilter>, scope: GoalScope) -> Goal {
        let mut g = Goal {
            id: Uuid::new_v4(),
            user_id: Uuid::nil(),
            name: "G".into(),
            target_seconds: 7200,
            period: GoalPeriod::Daily,
            scope,
            filter,
            start_date: None,
            end_date: None,
            archived: false,
            revision: 1,
            updated_at: utc(1, 0, 0),
            deleted_at: None,
        };
        g.validate().unwrap();
        g
    }

    fn tagged(
        user: Uuid,
        project: Option<Uuid>,
        tags: &[Uuid],
        s: DateTime<Utc>,
        e: DateTime<Utc>,
    ) -> TimeEntry {
        let mut t = logged(user, project, s, e);
        t.tag_ids = tags.to_vec();
        t
    }

    #[test]
    fn goal_progress_counts_overlapping_timers_once() {
        let tz = chrono_tz::UTC;
        let u = Uuid::new_v4();
        let p = Uuid::new_v4();
        let all = goal_with(None, GoalScope::All);
        // Two simultaneous timers 9:00-10:00 plus a half-overlap 9:30-10:30.
        let entries = vec![
            logged(u, Some(p), utc(5, 9, 0), utc(5, 10, 0)),
            logged(u, None, utc(5, 9, 0), utc(5, 10, 0)),
            logged(u, Some(p), utc(5, 9, 30), utc(5, 10, 30)),
        ];
        let g = goal_progress(&all, &entries, tz, 1, utc(5, 12, 0));
        assert_eq!(g.actual_seconds, 5400, "union 9:00-10:30");
        let proj = goal_with(None, GoalScope::Project(p));
        let g = goal_progress(&proj, &entries, tz, 1, utc(5, 12, 0));
        assert_eq!(g.actual_seconds, 5400);
        // Non-overlapping entries keep their plain sum.
        let apart = vec![
            logged(u, None, utc(5, 8, 0), utc(5, 9, 0)),
            logged(u, None, utc(5, 10, 0), utc(5, 11, 0)),
        ];
        assert_eq!(
            goal_progress(&all, &apart, tz, 1, utc(5, 12, 0)).actual_seconds,
            7200
        );
        // A running timer overlapping a finished one counts once too.
        let mut running = logged(u, None, utc(5, 9, 0), utc(5, 9, 1));
        running.end_time = None;
        running.state = crate::models::TimerState::Running;
        running.segments = vec![crate::models::TimerSegment {
            started_at: utc(5, 9, 0),
            ended_at: None,
        }];
        let live_now = vec![running, logged(u, None, utc(5, 9, 0), utc(5, 10, 0))];
        assert_eq!(
            goal_current_progress(&all, &live_now, tz, 1, utc(5, 11, 0)).actual_seconds,
            7200
        );
    }

    #[test]
    fn goal_progress_honours_combined_filters() {
        use crate::models::{GoalFilter, TagMatch};
        let tz = chrono_tz::UTC;
        let u = Uuid::new_v4();
        let (p, q) = (Uuid::new_v4(), Uuid::new_v4());
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let entries = vec![
            tagged(u, Some(p), &[a], utc(5, 8, 0), utc(5, 9, 0)),
            tagged(u, Some(p), &[a, b], utc(5, 9, 0), utc(5, 10, 0)),
            tagged(u, Some(q), &[a, b], utc(5, 10, 0), utc(5, 11, 0)),
            tagged(u, Some(p), &[], utc(5, 11, 0), utc(5, 12, 0)),
        ];
        let at = utc(5, 13, 0);
        let pa = goal_with(
            Some(GoalFilter {
                project_id: Some(p),
                tag_ids: vec![a],
                ..Default::default()
            }),
            GoalScope::All,
        );
        assert_eq!(pa.scope, GoalScope::Project(p), "fallback scope");
        assert_eq!(goal_progress(&pa, &entries, tz, 1, at).actual_seconds, 7200);
        let any = goal_with(
            Some(GoalFilter {
                tag_ids: vec![a, b],
                ..Default::default()
            }),
            GoalScope::All,
        );
        assert_eq!(any.scope, GoalScope::Tag(a));
        assert_eq!(
            goal_progress(&any, &entries, tz, 1, at).actual_seconds,
            3 * 3600
        );
        let all = goal_with(
            Some(GoalFilter {
                tag_ids: vec![a, b],
                tag_match: TagMatch::All,
                ..Default::default()
            }),
            GoalScope::All,
        );
        assert_eq!(
            goal_progress(&all, &entries, tz, 1, at).actual_seconds,
            7200
        );
        // A single-tag filter collapses into the legacy scope.
        let single = goal_with(
            Some(GoalFilter {
                tag_ids: vec![b],
                tag_match: TagMatch::All,
                ..Default::default()
            }),
            GoalScope::All,
        );
        assert_eq!(single.scope, GoalScope::Tag(b));
        assert!(single.filter.is_none());
        assert_eq!(
            goal_progress(&single, &entries, tz, 1, at).actual_seconds,
            7200
        );
    }

    #[test]
    fn csv_neutralises_formulas() {
        assert_eq!(csv_cell("=HYPERLINK(\"x\")"), "\"'=HYPERLINK(\"\"x\"\")\"");
        assert_eq!(csv_cell("  +1"), "\"'  +1\"");
        assert_eq!(csv_cell("-2"), "\"'-2\"");
        assert_eq!(csv_cell("@SUM(A1)"), "\"'@SUM(A1)\"");
        assert_eq!(csv_cell("\tcmd"), "\"'\tcmd\"");
        assert_eq!(csv_cell("plain, text"), "\"plain, text\"");
        let u = Uuid::new_v4();
        let mut e = logged(u, None, utc(2, 9, 0), utc(2, 10, 30));
        e.description = "=cmd|' /C calc'!A0".into();
        let csv = export_csv(&[e], &Catalog::default(), chrono_tz::UTC, utc(3, 0, 0));
        let line = csv.lines().nth(1).unwrap();
        assert!(line.contains("\"'=cmd|' /C calc'!A0\""));
        assert!(line.contains("\"5400\""));
        assert!(line.contains("\"1:30:00\""));
    }

    #[test]
    fn backup_accepts_importer_and_legacy_shapes() {
        let id = Uuid::new_v4();
        let entry = Uuid::new_v4();
        let json = format!(
            r#"{{"format":"chronoweave-backup-v1","exported_at":"2026-01-01T00:00:00Z",
                "settings":{{"workspace_name":"Casa","timezone":"Europe/Madrid","theme_mode":"neon","days_shown":7}},
                "clients":[{{"id":"{id}","name":"ACME","updated_at":"2026-01-01T00:00:00Z"}}],
                "attachments":[{{"id":"{id}","entry_id":"{entry}","name":"a.txt","mime_type":"text/plain",
                  "size":2,"sha256":"x","created_at":"2026-01-01T00:00:00Z","deleted_at":null,"data_base64":"aGk="}}]}}"#
        );
        let b: BackupBundle = serde_json::from_str(&json).unwrap();
        assert_eq!(b.version, 1);
        assert!(is_supported_backup(&b.format, b.version));
        assert!(b.clients[0].user_id.is_nil());
        let s = b.settings.clone().unwrap();
        assert_eq!(s.settings.workspace_name, "Casa");
        assert_eq!(s.settings.timezone, "Europe/Madrid");
        assert!(s.settings.allow_multiple_timers);
        assert_eq!(s.settings.days_shown, 7);
        // An unknown enum value is skipped, not fatal.
        assert_eq!(s.settings.theme_mode, crate::models::ThemeMode::System);
        assert_eq!(b.attachments[0].meta.entry_id, entry);
        assert_eq!(b.attachments[0].content_base64, "aGk=");
        // Our own nested shape round-trips.
        let again: BackupBundle = serde_json::from_str(
            &serde_json::to_string(&BackupBundle {
                format: LEGACY_BACKUP_FORMAT.into(),
                settings: None,
                ..b.clone()
            })
            .unwrap(),
        )
        .unwrap();
        assert_eq!(again.attachments, b.attachments);
        assert!(is_supported_backup(&again.format, again.version));
        assert!(!is_supported_backup("other", 1));
        assert!(!is_supported_backup(BACKUP_FORMAT, 2));
    }

    #[test]
    fn pacing_tolerance_is_five_percent() {
        assert_eq!(pacing_status(0, 0, 0), PacingStatus::Met);
        // Tolerance = 5 % of 10 000 = 500.
        assert_eq!(pacing_status(1600, 10_000, 2000), PacingStatus::OnTrack);
        assert_eq!(pacing_status(1400, 10_000, 2000), PacingStatus::Behind);
        assert_eq!(pacing_status(2500, 10_000, 2000), PacingStatus::Ahead);
        assert_eq!(pacing_status(2400, 10_000, 2000), PacingStatus::OnTrack);
    }
}
