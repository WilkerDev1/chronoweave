// Vertical axis of the week grid, derived from the real length of each civil day.
//
// Days normally run 00:00–24:00, but a daylight-saving change makes one last 23 or 25
// hours. The axis is the union of the hours that exist in the visible days:
//  * an hour that repeats gets a second row («01 bis»);
//  * an hour skipped by every visible day disappears; when only some days skip it the
//    row stays and those days mark it as missing.
// Positions are minutes along the axis (60 per row). Pure functions, no React.

import { endOfDay, minutesInDay, startOfDay } from '../../lib/time'

const MINUTE = 60_000
/** Transitions always land on a quarter hour in current time zones. */
const STEP_MIN = 15

/** One hour row. `occ` is 1 for the second pass of a repeated hour. */
export interface AxisRow {
  hour: number
  occ: 0 | 1
}

/** A stretch of a day without clock changes. */
interface Run {
  start: number
  end: number
  /** Wall-clock minute at `start`. */
  wall: number
  occ: 0 | 1
}

interface DayShape {
  start: number
  end: number
  runs: Run[]
}

export interface DayAxis {
  rows: AxisRow[]
  /** Length in minutes: 1440, or 1380 / 1500 when the only visible day is shorter or longer. */
  total: number
  /** Axis minute of `ms` within `day`; below 0 or above `total` when it falls outside that day. */
  pos: (ms: number, day: string) => number
  /** Instant at axis minute `min` of `day`. Minutes the day skips resolve to the next one that exists. */
  at: (day: string, min: number) => number
  /** Rows (index) that `day` skips entirely. */
  missing: (day: string) => number[]
  /** Index of the first row showing `hour`, or the closest one after it. */
  rowOf: (hour: number) => number
}

const rowKey = (hour: number, occ: number) => hour * 2 + occ

function shapeOf(day: string, tz: string): DayShape {
  const start = startOfDay(day, tz)
  const end = endOfDay(day, tz)
  const wallAt = (t: number) => minutesInDay(t, day, tz)
  const first = wallAt(start)
  // The common case: 24 hours starting at midnight, with no change inside.
  if (end - start === 1440 * MINUTE && first === 0) return { start, end, runs: [{ start, end, wall: 0, occ: 0 }] }
  const runs: Run[] = []
  let run: Run = { start, end: start, wall: first, occ: 0 }
  for (let t = start + STEP_MIN * MINUTE; t < end; t += STEP_MIN * MINUTE) {
    const wall = wallAt(t)
    const expected = run.wall + (t - run.start) / MINUTE
    if (wall === expected) continue
    run.end = t
    runs.push(run)
    run = { start: t, end: t, wall, occ: wall < expected ? 1 : 0 }
    if (run.occ === 1) {
      // Only the minutes already seen are a second pass: afterwards the day goes on normally.
      const again = t + (expected - wall) * MINUTE
      if (again < end) {
        run.end = again
        runs.push(run)
        run = { start: again, end: again, wall: expected, occ: 0 }
        t = again
      }
    }
  }
  run.end = end
  runs.push(run)
  return { start, end, runs }
}

export function buildDayAxis(days: readonly string[], tz: string): DayAxis {
  const shapes = new Map(days.map((d) => [d, shapeOf(d, tz)]))
  const keysOf = (s: DayShape) => {
    const keys = new Set<number>()
    for (const r of s.runs) {
      const last = r.wall + (r.end - r.start) / MINUTE - 1
      for (let h = Math.floor(r.wall / 60); h <= Math.floor(last / 60); h++) keys.add(rowKey(h, r.occ))
    }
    return keys
  }
  const dayKeys = new Map([...shapes].map(([d, s]) => [d, keysOf(s)]))
  const keys = [...new Set([...dayKeys.values()].flatMap((k) => [...k]))].sort((a, b) => a - b)
  const index = new Map(keys.map((k, i) => [k, i]))
  const rows: AxisRow[] = keys.map((k) => ({ hour: k >> 1, occ: (k & 1) as 0 | 1 }))
  const total = rows.length * 60

  const place = (wall: number, occ: number) => (index.get(rowKey(Math.floor(wall / 60), occ)) ?? 0) * 60 + (wall % 60)
  const shape = (day: string) => {
    let s = shapes.get(day)
    if (!s) shapes.set(day, (s = shapeOf(day, tz)))
    return s
  }

  return {
    rows,
    total,
    pos: (ms, day) => {
      const s = shape(day)
      const firstPos = place(s.runs[0].wall, s.runs[0].occ)
      if (ms < s.start) return Math.min(0, firstPos) - (s.start - ms) / MINUTE
      if (ms >= s.end) return total + (ms - s.end) / MINUTE
      const r = s.runs.find((x) => ms < x.end) ?? s.runs[s.runs.length - 1]
      return place(r.wall + (ms - r.start) / MINUTE, r.occ)
    },
    at: (day, min) => {
      const s = shape(day)
      for (const r of s.runs) {
        const len = (r.end - r.start) / MINUTE
        // Rows of one run are consecutive except where another day's repeated hour sits between them.
        for (let m = 0; m < len; m += STEP_MIN) {
          const p = place(r.wall + m, r.occ)
          if (p >= min || (min < p + STEP_MIN && min >= p)) return r.start + (m + Math.max(0, min - p)) * MINUTE
        }
      }
      return s.end
    },
    missing: (day) => {
      const own = dayKeys.get(day)
      return own ? keys.flatMap((k, i) => (own.has(k) ? [] : [i])) : []
    },
    rowOf: (hour) => {
      const i = rows.findIndex((r) => r.hour >= hour)
      return i < 0 ? rows.length - 1 : i
    },
  }
}
