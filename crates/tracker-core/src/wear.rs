//! «El hilo del día»: the compact local-day projection sent to watches in
//! `WearSnapshot.hilo` (see `docs/WEAR_OS_FLAGSHIP_SPEC.md`, «El Hilo en
//! bytes»).
//!
//! Wire shape (all indices zero based and internal to one `hilo` object):
//!
//! ```json
//! {"d":1797393600000,"z":"America/Santo_Domingo","n":1440,
//!  "p":[["FFAF91","Diseño"],["A5D3B7","Lectura"]],
//!  "b":[[540,80,0],[600,30,1]],"m":[[585,0]],"cut":0}
//! ```
//!
//! * `d` – local midnight of the account's day (epoch ms), `z` – IANA zone,
//!   `n` – real minutes until the next local midnight (1380 / 1440 / 1500).
//! * `p[colorIdx]` – `[RRGGBB without '#', short project/activity name]`.
//!   Homonymous projects keep distinct indices even when they share a color.
//! * `b` – `[startMin, durMin, colorIdx]`: worked (`Logged`) segments clipped
//!   to the day and to `now`; start rounded down, end up, ≥ 1 minute. Sorted by
//!   start, then duration descending, then input order (stable).
//! * `m` – `[min, blockIdx]`: bookmarks persisted with an exact instant;
//!   duplicates (two marks in the same minute) are kept.
//! * `cut` – `1` when blocks were omitted to fit the byte budget.
//!
//! The projection never carries notes, pauses or plans.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Indicative byte budget of a serialized `hilo` (spec: 768 B).
pub const WEAR_HILO_BUDGET_BYTES: usize = 768;
/// Longest name in the `p` dictionary (characters).
pub const WEAR_HILO_NAME_CHARS: usize = 20;
/// Fallback palette color (`DEFAULT_PROJECT_COLOR` without `#`).
const FALLBACK_RGB: &str = "943B20";

/// `WearSnapshot.hilo`. Tuples serialize as JSON arrays.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WearHilo {
    pub d: i64,
    pub z: String,
    pub n: u32,
    #[serde(default)]
    pub p: Vec<(String, String)>,
    #[serde(default)]
    pub b: Vec<(u32, u32, u32)>,
    #[serde(default)]
    pub m: Vec<(u32, u32)>,
    #[serde(default)]
    pub cut: u8,
}

impl WearHilo {
    /// Minified JSON size in bytes.
    pub fn wire_len(&self) -> usize {
        serde_json::to_string(self).map_or(usize::MAX, |s| s.len())
    }
}

/// One worked interval of an entry, before clipping and rounding.
#[derive(Debug, Clone, PartialEq)]
pub struct HiloSpan {
    pub entry_id: Uuid,
    /// Identity of the palette entry (`p:<project id>`, `q:<activity id>`…),
    /// so two projects with the same name and color stay distinct.
    pub key: String,
    /// `#RRGGBB` or `RRGGBB`.
    pub color: String,
    pub name: String,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
}

/// A bookmark with its validated instant (`wear_action_receipts.marked_at_ms`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HiloMark {
    pub entry_id: Uuid,
    pub at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
struct Block {
    entry_id: Uuid,
    key: usize,
    start_min: u32,
    dur_min: u32,
    raw_start: DateTime<Utc>,
    raw_end: DateTime<Utc>,
}

/// Normalizes a palette color to `RRGGBB` (uppercase, no `#`).
pub fn hilo_rgb(color: &str) -> String {
    let c = color.trim().trim_start_matches('#');
    if c.len() == 6 && c.chars().all(|ch| ch.is_ascii_hexdigit()) {
        c.to_ascii_uppercase()
    } else {
        FALLBACK_RGB.into()
    }
}

/// Short, single-line dictionary name.
pub fn hilo_name(name: &str) -> String {
    let clean: String = name
        .trim()
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if clean.chars().count() <= WEAR_HILO_NAME_CHARS {
        return clean;
    }
    let mut out: String = clean.chars().take(WEAR_HILO_NAME_CHARS - 1).collect();
    out = out.trim_end().to_string();
    out.push('…');
    out
}

fn floor_min(ms: i64) -> i64 {
    ms.div_euclid(60_000)
}

fn ceil_min(ms: i64) -> i64 {
    -(-ms).div_euclid(60_000)
}

/// Builds the day projection. `spans` are worked intervals (any order;
/// clipped here to `[day_start, min(day_end, now)]`), `marks` bookmarks of
/// the day. When the minified result exceeds `budget` bytes, blocks are
/// dropped — those without marks and the oldest first — the dictionary and
/// indices are rebuilt and `cut` becomes 1.
pub fn build_hilo(
    zone: &str,
    day_start: DateTime<Utc>,
    day_end: DateTime<Utc>,
    now: DateTime<Utc>,
    spans: &[HiloSpan],
    marks: &[HiloMark],
    budget: usize,
) -> WearHilo {
    let d = day_start.timestamp_millis();
    let n = (day_end - day_start).num_minutes().clamp(1, 2 * 1440) as u32;
    let limit = day_end.min(now.max(day_start));

    // Palette identities in first-seen order of the sorted blocks.
    let mut keys: Vec<(&str, String, String)> = Vec::new();
    let mut blocks: Vec<Block> = Vec::new();
    for s in spans {
        let start = s.start.max(day_start);
        let end = s.end.min(limit);
        if end <= start {
            continue;
        }
        let start_min = floor_min((start - day_start).num_milliseconds()).clamp(0, n as i64 - 1);
        let end_min = ceil_min((end - day_start).num_milliseconds()).clamp(0, n as i64);
        let dur = (end_min - start_min).max(1);
        let key = match keys.iter().position(|(k, _, _)| *k == s.key) {
            Some(i) => i,
            None => {
                keys.push((&s.key, hilo_rgb(&s.color), hilo_name(&s.name)));
                keys.len() - 1
            }
        };
        blocks.push(Block {
            entry_id: s.entry_id,
            key,
            start_min: start_min as u32,
            dur_min: dur as u32,
            raw_start: start,
            raw_end: end,
        });
    }
    // Stable: equal (start, duration) keep their input order.
    blocks.sort_by(|a, b| {
        a.start_min
            .cmp(&b.start_min)
            .then_with(|| b.dur_min.cmp(&a.dur_min))
    });

    // Marks → (minute, block) before rounding: the block of the same entry
    // whose raw interval holds the instant (end inclusive: a mark taken
    // exactly at `now` on a running timer).
    let mut sorted_marks: Vec<&HiloMark> = marks.iter().collect();
    sorted_marks.sort_by_key(|m| m.at);
    let mut mark_refs: Vec<(u32, usize)> = Vec::new();
    for mk in sorted_marks {
        if mk.at < day_start || mk.at >= day_end {
            continue;
        }
        let Some(bi) = blocks
            .iter()
            .position(|b| b.entry_id == mk.entry_id && b.raw_start <= mk.at && mk.at <= b.raw_end)
        else {
            continue;
        };
        let min = floor_min((mk.at - day_start).num_milliseconds()).clamp(0, n as i64 - 1) as u32;
        mark_refs.push((min, bi));
    }

    let render = |kept: &[usize], cut: bool| -> WearHilo {
        let mut palette_map: Vec<Option<u32>> = vec![None; keys.len()];
        let mut p: Vec<(String, String)> = Vec::new();
        let mut block_map: Vec<Option<u32>> = vec![None; blocks.len()];
        let mut b = Vec::with_capacity(kept.len());
        for (new_idx, &bi) in kept.iter().enumerate() {
            let blk = &blocks[bi];
            let ci = *palette_map[blk.key].get_or_insert_with(|| {
                let (_, rgb, name) = &keys[blk.key];
                p.push((rgb.clone(), name.clone()));
                (p.len() - 1) as u32
            });
            block_map[bi] = Some(new_idx as u32);
            b.push((blk.start_min, blk.dur_min, ci));
        }
        let m = mark_refs
            .iter()
            .filter_map(|(min, bi)| block_map[*bi].map(|nb| (*min, nb)))
            .collect();
        WearHilo {
            d,
            z: zone.to_string(),
            n,
            p,
            b,
            m,
            cut: u8::from(cut),
        }
    };

    let all: Vec<usize> = (0..blocks.len()).collect();
    let full = render(&all, false);
    if full.wire_len() <= budget {
        return full;
    }
    // Priority: blocks with marks, then the most recent, then later index.
    let marked: Vec<bool> = (0..blocks.len())
        .map(|bi| mark_refs.iter().any(|(_, b)| *b == bi))
        .collect();
    let mut ranked = all.clone();
    ranked.sort_by(|&a, &b| {
        marked[b]
            .cmp(&marked[a])
            .then_with(|| blocks[b].raw_end.cmp(&blocks[a].raw_end))
            .then_with(|| b.cmp(&a))
    });
    let fits = |k: usize| -> Option<WearHilo> {
        let mut kept: Vec<usize> = ranked[..k].to_vec();
        kept.sort_unstable();
        let h = render(&kept, true);
        (h.wire_len() <= budget).then_some(h)
    };
    // Size grows monotonically with the number of kept blocks.
    let (mut lo, mut hi) = (0usize, blocks.len());
    let mut best = fits(0).unwrap_or_else(|| render(&[], true));
    while lo < hi {
        let mid = (lo + hi).div_ceil(2);
        match fits(mid) {
            Some(h) => {
                best = h;
                lo = mid;
            }
            None => hi = mid - 1,
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60_000;

    fn t(ms: i64) -> DateTime<Utc> {
        DateTime::from_timestamp_millis(ms).unwrap()
    }

    fn span(entry: u128, key: &str, color: &str, name: &str, s: i64, e: i64) -> HiloSpan {
        HiloSpan {
            entry_id: Uuid::from_u128(entry),
            key: key.into(),
            color: color.into(),
            name: name.into(),
            start: t(s),
            end: t(e),
        }
    }

    /// The spec's canonical example (16 Dec 2026, Santo Domingo).
    #[test]
    fn canonical_example_is_byte_exact() {
        let d = 1_797_393_600_000;
        let spans = [
            span(1, "p:1", "#ffaf91", "Diseño", d + 540 * MIN, d + 620 * MIN),
            span(2, "p:2", "#A5D3B7", "Lectura", d + 600 * MIN, d + 630 * MIN),
        ];
        let marks = [HiloMark {
            entry_id: Uuid::from_u128(1),
            at: t(d + 585 * MIN + 30_000),
        }];
        let h = build_hilo(
            "America/Santo_Domingo",
            t(d),
            t(d + 1440 * MIN),
            t(d + 700 * MIN),
            &spans,
            &marks,
            WEAR_HILO_BUDGET_BYTES,
        );
        let json = format!(r#"{{"hilo":{}}}"#, serde_json::to_string(&h).unwrap());
        assert_eq!(
            json,
            r#"{"hilo":{"d":1797393600000,"z":"America/Santo_Domingo","n":1440,"p":[["FFAF91","Diseño"],["A5D3B7","Lectura"]],"b":[[540,80,0],[600,30,1]],"m":[[585,0]],"cut":0}}"#
        );
        assert_eq!(json.len(), 163);
        let back: WearHilo = serde_json::from_str(&serde_json::to_string(&h).unwrap()).unwrap();
        assert_eq!(back, h);
    }

    #[test]
    fn rounding_clipping_order_and_homonyms() {
        let d = 0;
        let spans = [
            // Starts the previous day, clipped to midnight.
            span(1, "p:a", "#111111", "Tesis", d - 30 * MIN, d + 10 * MIN + 1),
            // 20 s: still one minute.
            span(
                2,
                "p:b",
                "#111111",
                "Tesis",
                d + 50 * MIN + 5_000,
                d + 50 * MIN + 25_000,
            ),
            // Same start, longer first.
            span(3, "q:x", "#222222", "Lectura", d + 50 * MIN, d + 51 * MIN),
            span(4, "q:y", "bad", "", d + 50 * MIN, d + 90 * MIN),
            // Running: clipped at now.
            span(5, "p:a", "#111111", "Tesis", d + 100 * MIN, d + 999 * MIN),
        ];
        let h = build_hilo(
            "UTC",
            t(d),
            t(d + 1440 * MIN),
            t(d + 130 * MIN + 1),
            &spans,
            &[],
            WEAR_HILO_BUDGET_BYTES,
        );
        // Dictionary in first-seen order of the sorted blocks.
        assert_eq!(
            h.p,
            vec![
                ("111111".into(), "Tesis".into()),
                ("943B20".into(), String::new()),
                // Homonym of index 0, distinct project.
                ("111111".into(), "Tesis".into()),
                ("222222".into(), "Lectura".into()),
            ]
        );
        assert_eq!(
            h.b,
            vec![
                (0, 11, 0),
                (50, 40, 1),
                (50, 1, 2),
                (50, 1, 3),
                (100, 31, 0)
            ]
        );
        assert_eq!(h.cut, 0);
    }

    #[test]
    fn dst_days_have_real_minute_counts() {
        use chrono::{NaiveDate, TimeZone};
        use chrono_tz::Europe::Madrid;
        for (date, minutes) in [
            (NaiveDate::from_ymd_opt(2026, 3, 29).unwrap(), 1380),
            (NaiveDate::from_ymd_opt(2026, 10, 25).unwrap(), 1500),
            (NaiveDate::from_ymd_opt(2026, 12, 16).unwrap(), 1440),
        ] {
            let (s, e) = crate::time::day_bounds(date, Madrid);
            // 22:00–23:00 local is the last hour of every one of those days.
            let ten_pm = Madrid
                .from_local_datetime(&date.and_hms_opt(22, 0, 0).unwrap())
                .single()
                .unwrap()
                .with_timezone(&Utc);
            let spans = [span(
                1,
                "p:1",
                "#FFAF91",
                "Diseño",
                ten_pm.timestamp_millis(),
                ten_pm.timestamp_millis() + 60 * MIN,
            )];
            let h = build_hilo(
                "Europe/Madrid",
                s,
                e,
                e,
                &spans,
                &[],
                WEAR_HILO_BUDGET_BYTES,
            );
            assert_eq!(h.n, minutes, "{date}");
            assert_eq!(h.b, vec![(minutes - 120, 60, 0)], "{date}");
            assert_eq!(h.d, s.timestamp_millis());
        }
    }

    #[test]
    fn same_minute_marks_are_kept_and_foreign_marks_dropped() {
        let d = 0;
        let spans = [span(1, "p:1", "#FFAF91", "Diseño", d, d + 60 * MIN)];
        let marks = [
            HiloMark {
                entry_id: Uuid::from_u128(1),
                at: t(d + 10 * MIN + 5_000),
            },
            HiloMark {
                entry_id: Uuid::from_u128(1),
                at: t(d + 10 * MIN + 50_000),
            },
            // Other entry, other day, outside the segment.
            HiloMark {
                entry_id: Uuid::from_u128(9),
                at: t(d + 10 * MIN),
            },
            HiloMark {
                entry_id: Uuid::from_u128(1),
                at: t(d - MIN),
            },
            HiloMark {
                entry_id: Uuid::from_u128(1),
                at: t(d + 70 * MIN),
            },
        ];
        let h = build_hilo(
            "UTC",
            t(d),
            t(d + 1440 * MIN),
            t(d + 1440 * MIN),
            &spans,
            &marks,
            768,
        );
        assert_eq!(h.m, vec![(10, 0), (10, 0)]);
    }

    #[test]
    fn budget_keeps_marked_and_recent_blocks_and_rebuilds_indices() {
        let d = 0;
        // 120 distinct projects, 10 minutes each.
        let spans: Vec<HiloSpan> = (0..120)
            .map(|i| {
                span(
                    i as u128 + 1,
                    &format!("p:{i}"),
                    &format!("#{:06X}", i * 1000),
                    &format!("Proyecto número {i}"),
                    d + i * 11 * MIN,
                    d + i * 11 * MIN + 10 * MIN,
                )
            })
            .collect();
        // A mark on the very first (oldest) block.
        let marks = [HiloMark {
            entry_id: Uuid::from_u128(1),
            at: t(d + 5 * MIN),
        }];
        let h = build_hilo(
            "UTC",
            t(d),
            t(d + 1440 * MIN),
            t(d + 1440 * MIN),
            &spans,
            &marks,
            768,
        );
        assert_eq!(h.cut, 1);
        assert!(h.wire_len() <= 768, "{}", h.wire_len());
        assert!(h.b.len() > 3);
        // The marked block survives as index 0 and the mark points at it.
        assert_eq!(h.b[0].0, 0);
        assert_eq!(h.m, vec![(5, 0)]);
        // The newest block survives; indices are dense.
        assert_eq!(h.b.last().unwrap().0, 119 * 11);
        assert!(h.b.iter().all(|(_, _, c)| (*c as usize) < h.p.len()));
        assert_eq!(h.p.len(), h.b.len());
        // A tiny budget leaves an empty but valid, flagged day.
        let tiny = build_hilo(
            "UTC",
            t(d),
            t(d + 1440 * MIN),
            t(d + 1440 * MIN),
            &spans,
            &marks,
            10,
        );
        assert!(tiny.b.is_empty() && tiny.p.is_empty() && tiny.m.is_empty());
        assert_eq!(tiny.cut, 1);
    }
}
