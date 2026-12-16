// «El Hilo del día»: the daily index of logged intervals behind the Bitácora.
//
// Every recorded segment is a half-open interval [start, end) in epoch ms. Pauses are
// the gaps between segments, so they never count. Plans, deleted entries and empty
// intervals are left out; an open segment ends at `now`. Each interval is cut at the
// local midnights of the workspace zone, so an entry that crosses midnight yields one
// row per affected day with the same entry ID.
//
// Positions are fractions of the real day length (the milliseconds between the two
// local midnights), so a 23 h or 25 h daylight-saving day stays proportional.
// Pure functions, no React.

import { addDays, dayKey, endOfDay, startOfDay, tzOffset } from '../../lib/time'
import type { TimeEntry } from '../../lib/types'

const MINUTE = 60_000

/** One piece of a logged segment inside one local day. */
export interface DaySlice {
  entryId: string
  day: string
  start: number
  end: number
}

/** Logged intervals of an entry (segments, or start/end for legacy rows), open ones closed at `now`. */
export function entryIntervals(e: TimeEntry, now: number): Array<[number, number]> {
  if (e.deleted_at || e.kind === 'planned') return []
  const raw: Array<[number, number]> = e.segments?.length
    ? e.segments.map((s) => [Date.parse(s.started_at), s.ended_at ? Date.parse(s.ended_at) : now])
    : [[Date.parse(e.start_time), e.end_time ? Date.parse(e.end_time) : now]]
  return raw.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
}

/** Cuts [start, end) at the local midnights of `tz`. */
export function splitAtMidnights(start: number, end: number, tz: string): Array<{ day: string; start: number; end: number }> {
  const out: Array<{ day: string; start: number; end: number }> = []
  let k = dayKey(start, tz)
  let t = start
  // Guard: a malformed multi-year interval must not hang the page.
  for (let i = 0; t < end && i < 4000; i++) {
    const dayEnd = endOfDay(k, tz)
    const e = Math.min(end, dayEnd)
    if (e > t) out.push({ day: k, start: t, end: e })
    t = Math.max(t, dayEnd)
    k = addDays(k, 1)
  }
  return out
}

/** Day key → slices of every visible logged entry, ordered by start. */
export function sliceByDay(entries: readonly TimeEntry[], tz: string, now: number): Map<string, DaySlice[]> {
  const byDay = new Map<string, DaySlice[]>()
  for (const e of entries) {
    for (const [a, b] of entryIntervals(e, now)) {
      for (const p of splitAtMidnights(a, b, tz)) {
        const list = byDay.get(p.day) ?? []
        list.push({ entryId: e.id, day: p.day, start: p.start, end: p.end })
        byDay.set(p.day, list)
      }
    }
  }
  for (const list of byDay.values()) list.sort(bySegmentOrder)
  return byDay
}

/** Start ascending, longer first, then ID: the stable order used for lanes. */
export function bySegmentOrder(a: DaySlice, b: DaySlice): number {
  return a.start - b.start || b.end - b.start - (a.end - a.start) || (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0)
}

/** Length of the union of the intervals: overlaps count once. */
export function unionMs(slices: ReadonlyArray<{ start: number; end: number }>): number {
  const sorted = [...slices].filter((s) => s.end > s.start).sort((a, b) => a.start - b.start)
  let total = 0
  let curS = -Infinity
  let curE = -Infinity
  for (const s of sorted) {
    if (s.start > curE) {
      if (curE > curS) total += curE - curS
      curS = s.start
      curE = s.end
    } else if (s.end > curE) curE = s.end
  }
  if (curE > curS) total += curE - curS
  return total
}

// ---------------------------------------------------------------------------
// Journal rows: one per entry and affected day
// ---------------------------------------------------------------------------

export interface DayRow {
  entry: TimeEntry
  day: string
  /** Logged time of the entry inside this day (0 for plans). */
  ms: number
  /** First and last instant of the entry inside this day. */
  start: number
  end: number
  /** True when the entry also has time on another day. */
  clipped: boolean
}

/**
 * Groups the visible timeline by local day, newest day first, newest row first.
 * Logged entries appear on every day they touch with the clipped duration. Plans and
 * entries with no logged time keep their start day so they stay reachable.
 */
export function journalDays(entries: readonly TimeEntry[], tz: string, now: number): Array<[string, DayRow[]]> {
  const byDay = new Map<string, DayRow[]>()
  const push = (row: DayRow) => {
    const list = byDay.get(row.day) ?? []
    list.push(row)
    byDay.set(row.day, list)
  }
  for (const e of entries) {
    const perDay = new Map<string, { ms: number; start: number; end: number }>()
    for (const [a, b] of entryIntervals(e, now)) {
      for (const p of splitAtMidnights(a, b, tz)) {
        const cur = perDay.get(p.day)
        if (cur) {
          cur.ms += p.end - p.start
          cur.start = Math.min(cur.start, p.start)
          cur.end = Math.max(cur.end, p.end)
        } else perDay.set(p.day, { ms: p.end - p.start, start: p.start, end: p.end })
      }
    }
    if (perDay.size === 0) {
      const s = Date.parse(e.start_time)
      const end = e.end_time ? Date.parse(e.end_time) : s
      push({ entry: e, day: dayKey(s, tz), ms: 0, start: s, end, clipped: false })
      continue
    }
    for (const [day, v] of perDay) push({ entry: e, day, ms: v.ms, start: v.start, end: v.end, clipped: perDay.size > 1 })
  }
  for (const list of byDay.values())
    list.sort((a, b) => b.start - a.start || (a.entry.id < b.entry.id ? 1 : a.entry.id > b.entry.id ? -1 : 0))
  return [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0))
}

/** The Cierre del día target: the latest slice by end, then start, then entry ID. */
export function closingTarget(slices: readonly DaySlice[]): DaySlice | null {
  let best: DaySlice | null = null
  for (const s of slices) {
    if (!best || s.end > best.end || (s.end === best.end && (s.start > best.start || (s.start === best.start && s.entryId > best.entryId))))
      best = s
  }
  return best
}

// ---------------------------------------------------------------------------
// Day geometry and daylight-saving changes
// ---------------------------------------------------------------------------

export interface DayShift {
  /** Instant of the change. */
  at: number
  /** Positive: the clock jumps forward (hour skipped). Negative: it falls back (hour repeated). */
  minutes: number
  kind: 'skip' | 'repeat'
  /** Fraction of the day where the change happens. */
  frac: number
}

export interface DayFrame {
  day: string
  start: number
  end: number
  length: number
  shift: DayShift | null
}

/** Real bounds of a local day plus its daylight-saving change, if any (minute precision). */
export function dayFrame(day: string, tz: string): DayFrame {
  const start = startOfDay(day, tz)
  const end = endOfDay(day, tz)
  const length = end - start
  const o0 = tzOffset(start, tz)
  const o1 = tzOffset(end - 1, tz)
  let shift: DayShift | null = null
  if (o0 !== o1) {
    // Bisect to the first instant with the new offset; zones change on whole minutes.
    let lo = start
    let hi = end - 1
    while (hi - lo > MINUTE) {
      const mid = lo + Math.floor((hi - lo) / 2)
      if (tzOffset(mid, tz) === o0) lo = mid
      else hi = mid
    }
    const at = Math.floor(hi / MINUTE) * MINUTE
    const minutes = Math.round((o1 - o0) / MINUTE)
    shift = { at, minutes, kind: minutes > 0 ? 'skip' : 'repeat', frac: (at - start) / length }
  }
  return { day, start, end, length, shift }
}

/** Fraction of the day for an instant, clamped to [0, 1]. */
export const fracOf = (frame: DayFrame, t: number) => Math.min(1, Math.max(0, (t - frame.start) / frame.length))

/** True when `t` falls in wall-clock time that happens twice that day. */
export function inRepeatedHour(frame: DayFrame, t: number): boolean {
  const s = frame.shift
  if (!s || s.kind !== 'repeat') return false
  const span = -s.minutes * MINUTE
  return t >= s.at - span && t < s.at + span
}

/** "UTC−4", "UTC+5:30". */
export function fmtUtcOffset(t: number, tz: string): string {
  const off = Math.round(tzOffset(t, tz) / MINUTE)
  const sign = off < 0 ? '−' : '+'
  const a = Math.abs(off)
  const h = Math.floor(a / 60)
  const m = a % 60
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`
}

// ---------------------------------------------------------------------------
// Lanes and drawing
// ---------------------------------------------------------------------------

export interface ThreadSegment extends DaySlice {
  /** Index in `ThreadLayout.segments`. */
  index: number
  lane: number
  /** Connected overlap group. */
  group: number
  /** Indices of the segments that overlap this one. */
  overlaps: number[]
}

/** A drawable stretch: `full` fills the ribbon's height, `top`/`bottom` are the two half-height threads. */
export interface ThreadPiece {
  seg: number
  start: number
  end: number
  from: number
  to: number
  slot: 'full' | 'top' | 'bottom'
}

/** A stretch with three or more activities at once: two are drawn, the rest summarised. */
export interface ThreadOverflow {
  start: number
  end: number
  from: number
  to: number
  /** Activities beyond the two drawn threads at the busiest instant. */
  extra: number
  /** Every segment active somewhere in the stretch. */
  segs: number[]
}

export interface ThreadLayout {
  frame: DayFrame
  segments: ThreadSegment[]
  pieces: ThreadPiece[]
  overflows: ThreadOverflow[]
  /** Union of the day's visible time. */
  uniqueMs: number
  /** Highest number of simultaneous activities. */
  peak: number
}

/**
 * Lays out one day. Segments are sorted by start, longer first and ID; each connected
 * overlap group reuses the first free lane, and touching endpoints ([a,b) then [b,c))
 * share a lane. At every instant one activity fills the ribbon, two share it as top and
 * bottom threads, three or more keep the first two by lane and report the rest.
 */
export function layoutDay(slices: readonly DaySlice[], frame: DayFrame): ThreadLayout {
  const sorted = slices
    .map((s) => ({ ...s, start: Math.max(s.start, frame.start), end: Math.min(s.end, frame.end) }))
    .filter((s) => s.end > s.start)
    .sort(bySegmentOrder)
  const segments: ThreadSegment[] = sorted.map((s, index) => ({ ...s, index, lane: 0, group: 0, overlaps: [] }))

  // Lanes per connected group.
  let group = -1
  let groupEnd = -Infinity
  let laneEnds: number[] = []
  for (const s of segments) {
    if (s.start >= groupEnd) {
      group++
      laneEnds = []
    }
    let lane = laneEnds.findIndex((e) => e <= s.start)
    if (lane < 0) lane = laneEnds.length
    laneEnds[lane] = s.end
    s.lane = lane
    s.group = group
    groupEnd = Math.max(groupEnd, s.end)
  }
  for (const a of segments)
    for (const b of segments) if (a !== b && a.start < b.end && b.start < a.end) a.overlaps.push(b.index)

  // Elementary stretches between every boundary.
  const cuts = [...new Set(segments.flatMap((s) => [s.start, s.end]))].sort((a, b) => a - b)
  const pieces: ThreadPiece[] = []
  const overflows: ThreadOverflow[] = []
  let peak = 0
  const f = (t: number) => fracOf(frame, t)
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i]
    const b = cuts[i + 1]
    const active = segments.filter((s) => s.start <= a && s.end >= b).sort((x, y) => x.lane - y.lane || x.index - y.index)
    if (!active.length) continue
    peak = Math.max(peak, active.length)
    const drawn: Array<[ThreadSegment, ThreadPiece['slot']]> =
      active.length === 1 ? [[active[0], 'full']] : [[active[0], 'top'], [active[1], 'bottom']]
    for (const [s, slot] of drawn) {
      let prev: ThreadPiece | undefined
      for (let j = pieces.length - 1; j >= 0 && !prev; j--) if (pieces[j].seg === s.index) prev = pieces[j]
      if (prev && prev.slot === slot && prev.end === a) {
        prev.end = b
        prev.to = f(b)
      } else pieces.push({ seg: s.index, start: a, end: b, from: f(a), to: f(b), slot })
    }
    if (active.length >= 3) {
      const last = overflows[overflows.length - 1]
      if (last && last.end === a) {
        last.end = b
        last.to = f(b)
        last.extra = Math.max(last.extra, active.length - 2)
        for (const s of active) if (!last.segs.includes(s.index)) last.segs.push(s.index)
      } else overflows.push({ start: a, end: b, from: f(a), to: f(b), extra: active.length - 2, segs: active.map((s) => s.index) })
    }
  }
  for (const o of overflows) o.segs.sort((x, y) => x - y)
  return { frame, segments, pieces, overflows, uniqueMs: unionMs(segments), peak }
}

/** One vertical mark of the thread. `hour` marks are taller. */
export interface ThreadTick {
  frac: number
  hour: boolean
}

/** Marks lit by one drawn stretch, in the ink of its project. */
export interface ThreadBar {
  seg: number
  slot: ThreadPiece['slot']
  ticks: ThreadTick[]
}

/**
 * The day as a row of marks, like the edge of a dial: `perHour` marks for every real hour
 * (a 23 h day has fewer, a 25 h day has more) plus the closing one. A mark is lit when its
 * instant falls in [start, end). A stretch too short to reach any mark gets one of its own
 * at its midpoint, so nothing that was logged disappears. `rest` are the unlit marks.
 */
export function threadTicks(layout: ThreadLayout, perHour: number): { rest: ThreadTick[]; bars: ThreadBar[] } {
  const { frame, pieces } = layout
  const n = Math.max(1, Math.round((frame.length / 3_600_000) * perHour))
  const marks = Array.from({ length: n + 1 }, (_, i) => ({ frac: i / n, hour: i % perHour === 0, t: frame.start + (frame.length * i) / n }))
  const lit = new Set<number>()
  const bars = pieces.map((p): ThreadBar => {
    const ticks: ThreadTick[] = []
    marks.forEach((m, i) => {
      if (m.t < p.start || m.t >= p.end) return
      lit.add(i)
      ticks.push({ frac: m.frac, hour: m.hour })
    })
    return { seg: p.seg, slot: p.slot, ticks: ticks.length ? ticks : [{ frac: (p.from + p.to) / 2, hour: false }] }
  })
  return { rest: marks.filter((_, i) => !lit.has(i)).map(({ frac, hour }) => ({ frac, hour })), bars }
}

/**
 * Segments a tap may mean. `frac` is the horizontal position (0–1); `slot` is the half
 * of the ribbon under the finger. Exact hits in that slot win; otherwise every piece
 * within `tolerance` (a fraction of the width) competes. Several candidates mean the
 * caller should offer a list. An empty gap returns nothing.
 */
export function resolveTap(layout: ThreadLayout, frac: number, slot: 'top' | 'bottom', tolerance: number): number[] {
  const fits = (p: ThreadPiece) => p.slot === 'full' || p.slot === slot
  const ids = (ps: ThreadPiece[]) => [...new Set(ps.map((p) => p.seg))]
  const exact = ids(layout.pieces.filter((p) => fits(p) && frac >= p.from && frac < p.to))
  const near = ids(layout.pieces.filter((p) => frac >= p.from - tolerance && frac < p.to + tolerance))
  const byDistance = (x: number, y: number) => Math.abs(midFrac(layout, x) - frac) - Math.abs(midFrac(layout, y) - frac)
  if (exact.length === 1) {
    // A tiny neighbour within reach of the finger competes with the exact hit.
    const width = (i: number) => fracOf(layout.frame, layout.segments[i].end) - fracOf(layout.frame, layout.segments[i].start)
    const tiny = near.filter((i) => i !== exact[0] && width(i) < tolerance * 2).sort(byDistance)
    return [exact[0], ...tiny]
  }
  return (exact.length ? exact : near).sort(byDistance)
}

function midFrac(layout: ThreadLayout, i: number): number {
  const s = layout.segments[i]
  return (fracOf(layout.frame, s.start) + fracOf(layout.frame, s.end)) / 2
}
