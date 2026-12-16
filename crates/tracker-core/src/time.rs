//! Timezone-aware calendar helpers (DST-safe day/hour splitting).

use chrono::{DateTime, Datelike, Days, Duration, LocalResult, NaiveDate, TimeZone, Timelike, Utc};
use chrono_tz::Tz;

/// Half-open UTC interval `[start, end)`.
pub type Interval = (DateTime<Utc>, DateTime<Utc>);

/// UTC instant of local midnight on `date`. When midnight does not exist
/// (DST springs forward at 00:00, e.g. America/Santiago) the first valid local
/// instant of that day is used; when it is ambiguous, the earliest.
pub fn local_midnight(date: NaiveDate, tz: Tz) -> DateTime<Utc> {
    let mut naive = date.and_hms_opt(0, 0, 0).expect("midnight is valid");
    for _ in 0..(4 * 4) {
        match tz.from_local_datetime(&naive) {
            LocalResult::Single(dt) => return dt.with_timezone(&Utc),
            LocalResult::Ambiguous(a, b) => return a.min(b).with_timezone(&Utc),
            LocalResult::None => naive += Duration::minutes(15),
        }
    }
    Utc.from_utc_datetime(&date.and_hms_opt(0, 0, 0).expect("midnight is valid"))
}

/// `[start, end)` of the local calendar day in UTC.
pub fn day_bounds(date: NaiveDate, tz: Tz) -> (DateTime<Utc>, DateTime<Utc>) {
    (
        local_midnight(date, tz),
        local_midnight(date.succ_opt().unwrap_or(date), tz),
    )
}

/// `[start of from_date, start of the day after to_date)` in UTC.
pub fn range_bounds(
    from_date: NaiveDate,
    to_date: NaiveDate,
    tz: Tz,
) -> (DateTime<Utc>, DateTime<Utc>) {
    (local_midnight(from_date, tz), day_bounds(to_date, tz).1)
}

/// `date - days` (negative `days` go forward), saturating at the
/// representable calendar range instead of panicking on extreme dates.
pub fn days_before(date: NaiveDate, days: i64) -> NaiveDate {
    let n = Days::new(days.unsigned_abs());
    if days >= 0 {
        date.checked_sub_days(n).unwrap_or(NaiveDate::MIN)
    } else {
        date.checked_add_days(n).unwrap_or(NaiveDate::MAX)
    }
}

/// `date + days` (negative `days` go back), saturating like [`days_before`].
pub fn days_after(date: NaiveDate, days: i64) -> NaiveDate {
    let n = Days::new(days.unsigned_abs());
    if days >= 0 {
        date.checked_add_days(n).unwrap_or(NaiveDate::MAX)
    } else {
        date.checked_sub_days(n).unwrap_or(NaiveDate::MIN)
    }
}

pub fn local_date(instant: DateTime<Utc>, tz: Tz) -> NaiveDate {
    instant.with_timezone(&tz).date_naive()
}

/// A piece of an interval that falls within one local day.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DaySlice {
    pub date: NaiveDate,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
}

impl DaySlice {
    pub fn ms(&self) -> i64 {
        (self.end - self.start).num_milliseconds()
    }
}

/// Splits `[start, end)` at every local midnight.
pub fn split_by_local_day(start: DateTime<Utc>, end: DateTime<Utc>, tz: Tz) -> Vec<DaySlice> {
    let mut out = Vec::new();
    if end <= start {
        return out;
    }
    let mut date = local_date(start, tz);
    let mut cursor = start;
    while cursor < end {
        let (_, next_midnight) = day_bounds(date, tz);
        let slice_end = next_midnight.min(end);
        if slice_end > cursor {
            out.push(DaySlice {
                date,
                start: cursor,
                end: slice_end,
            });
        }
        cursor = slice_end.max(cursor);
        match date.succ_opt() {
            Some(d) => date = d,
            None => break,
        }
    }
    out
}

/// A piece of an interval within one local clock hour.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HourSlice {
    pub date: NaiveDate,
    /// 0 = Monday … 6 = Sunday (ISO order).
    pub weekday: u8,
    pub hour: u8,
    pub ms: i64,
}

/// Splits `[start, end)` at every local hour boundary (DST-safe because the
/// wall clock is derived from each instant, never from arithmetic on it).
pub fn split_by_local_hour(start: DateTime<Utc>, end: DateTime<Utc>, tz: Tz) -> Vec<HourSlice> {
    let mut out = Vec::new();
    let mut cursor = start;
    while cursor < end {
        let local = cursor.with_timezone(&tz);
        let into_hour_ms = i64::from(local.minute()) * 60_000
            + i64::from(local.second()) * 1_000
            + i64::from(local.nanosecond() / 1_000_000);
        let step = (3_600_000 - into_hour_ms).max(1);
        let next = (cursor + Duration::milliseconds(step)).min(end);
        out.push(HourSlice {
            date: local.date_naive(),
            weekday: local.weekday().num_days_from_monday() as u8,
            hour: local.hour() as u8,
            ms: (next - cursor).num_milliseconds(),
        });
        cursor = next;
    }
    out
}

/// Intersection of two half-open intervals, if non-empty.
pub fn clip(
    (a0, a1): (DateTime<Utc>, DateTime<Utc>),
    (b0, b1): (DateTime<Utc>, DateTime<Utc>),
) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
    let s = a0.max(b0);
    let e = a1.min(b1);
    (e > s).then_some((s, e))
}

/// Sorts and merges overlapping / touching intervals.
pub fn union_intervals(
    mut v: Vec<(DateTime<Utc>, DateTime<Utc>)>,
) -> Vec<(DateTime<Utc>, DateTime<Utc>)> {
    v.retain(|(s, e)| e > s);
    v.sort();
    let mut out: Vec<(DateTime<Utc>, DateTime<Utc>)> = Vec::with_capacity(v.len());
    for (s, e) in v {
        match out.last_mut() {
            Some(last) if s <= last.1 => last.1 = last.1.max(e),
            _ => out.push((s, e)),
        }
    }
    out
}

/// First day of the week containing `date`; `week_start`: 0 = Sunday … 6 = Saturday.
pub fn week_start_date(date: NaiveDate, week_start: u8) -> NaiveDate {
    let dow = date.weekday().num_days_from_sunday() as i64;
    let back = (dow - i64::from(week_start % 7)).rem_euclid(7);
    date - Duration::days(back)
}

pub fn month_start(date: NaiveDate) -> NaiveDate {
    date.with_day(1).expect("day 1 exists")
}

pub fn month_end(date: NaiveDate) -> NaiveDate {
    let (y, m) = if date.month() == 12 {
        (date.year() + 1, 1)
    } else {
        (date.year(), date.month() + 1)
    };
    NaiveDate::from_ymd_opt(y, m, 1).expect("valid month") - Duration::days(1)
}

/// `h:mm:ss` for a millisecond duration (negative clamps to zero).
pub fn format_hms(ms: i64) -> String {
    let s = ms.max(0) / 1000;
    format!("{}:{:02}:{:02}", s / 3600, (s % 3600) / 60, s % 60)
}

#[cfg(test)]
mod tests {
    #[test]
    fn day_arithmetic_saturates_instead_of_panicking() {
        let d = NaiveDate::from_ymd_opt(2026, 3, 10).unwrap();
        assert_eq!(
            days_before(d, 6),
            NaiveDate::from_ymd_opt(2026, 3, 4).unwrap()
        );
        assert_eq!(
            days_after(d, 31),
            NaiveDate::from_ymd_opt(2026, 4, 10).unwrap()
        );
        assert_eq!(days_before(d, -1), days_after(d, 1));
        assert_eq!(days_before(NaiveDate::MIN, 800), NaiveDate::MIN);
        assert_eq!(days_after(NaiveDate::MAX, 31), NaiveDate::MAX);
        assert_eq!(days_after(NaiveDate::MIN, -1), NaiveDate::MIN);
        assert_eq!(days_before(NaiveDate::MAX, i64::MIN), NaiveDate::MAX);
    }

    use super::*;

    fn utc(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(y, mo, d, h, mi, 0).unwrap()
    }

    #[test]
    fn splits_at_local_midnight() {
        let tz: Tz = "America/Santo_Domingo".parse().unwrap(); // UTC-4, no DST
        // 22:00 → 02:00 local on Mar 1/2 = 02:00Z → 06:00Z
        let slices = split_by_local_day(utc(2026, 3, 2, 2, 0), utc(2026, 3, 2, 6, 0), tz);
        assert_eq!(slices.len(), 2);
        assert_eq!(slices[0].date, NaiveDate::from_ymd_opt(2026, 3, 1).unwrap());
        assert_eq!(slices[0].ms(), 2 * 3_600_000);
        assert_eq!(slices[1].date, NaiveDate::from_ymd_opt(2026, 3, 2).unwrap());
        assert_eq!(slices[1].ms(), 2 * 3_600_000);
    }

    #[test]
    fn dst_days_have_23_and_25_hours() {
        let tz: Tz = "Europe/Madrid".parse().unwrap();
        let (s, e) = day_bounds(NaiveDate::from_ymd_opt(2026, 3, 29).unwrap(), tz);
        assert_eq!((e - s).num_hours(), 23);
        let (s, e) = day_bounds(NaiveDate::from_ymd_opt(2026, 10, 25).unwrap(), tz);
        assert_eq!((e - s).num_hours(), 25);
        // Hour slicing across the spring-forward gap still sums exactly.
        let slices = split_by_local_hour(s - Duration::hours(30), e, tz);
        assert_eq!(
            slices.iter().map(|h| h.ms).sum::<i64>(),
            (e - (s - Duration::hours(30))).num_milliseconds()
        );
    }

    #[test]
    fn nonexistent_midnight_falls_forward() {
        // Chile springs forward at 00:00 → 01:00 on 2026-09-06.
        let tz: Tz = "America/Santiago".parse().unwrap();
        let m = local_midnight(NaiveDate::from_ymd_opt(2026, 9, 6).unwrap(), tz);
        assert_eq!(
            m.with_timezone(&tz).date_naive(),
            NaiveDate::from_ymd_opt(2026, 9, 6).unwrap()
        );
    }

    #[test]
    fn hour_slices_with_half_hour_offset() {
        let tz: Tz = "Asia/Kolkata".parse().unwrap(); // UTC+5:30
        // 10:00Z = 15:30 local → 11:00Z = 16:30 local: 30 min in 15h, 30 in 16h.
        let slices = split_by_local_hour(utc(2026, 3, 2, 10, 0), utc(2026, 3, 2, 11, 0), tz);
        assert_eq!(slices.len(), 2);
        assert_eq!((slices[0].hour, slices[0].ms), (15, 1_800_000));
        assert_eq!((slices[1].hour, slices[1].ms), (16, 1_800_000));
        assert_eq!(slices[0].weekday, 0); // 2026-03-02 is a Monday
    }

    #[test]
    fn week_and_month_helpers() {
        let wed = NaiveDate::from_ymd_opt(2026, 3, 4).unwrap();
        assert_eq!(
            week_start_date(wed, 1),
            NaiveDate::from_ymd_opt(2026, 3, 2).unwrap()
        );
        assert_eq!(
            week_start_date(wed, 0),
            NaiveDate::from_ymd_opt(2026, 3, 1).unwrap()
        );
        assert_eq!(
            month_end(NaiveDate::from_ymd_opt(2028, 2, 10).unwrap()).day(),
            29
        );
        assert_eq!(format_hms(3_723_000), "1:02:03");
        let u = union_intervals(vec![
            (utc(2026, 1, 1, 10, 0), utc(2026, 1, 1, 11, 0)),
            (utc(2026, 1, 1, 9, 0), utc(2026, 1, 1, 10, 0)),
            (utc(2026, 1, 1, 12, 0), utc(2026, 1, 1, 13, 0)),
        ]);
        assert_eq!(u.len(), 2);
    }
}
