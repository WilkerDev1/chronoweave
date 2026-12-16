// Timezone-aware productivity analytics computed from real entries.
// Mirrors the rules in DESIGN.md (focus blocks, heatmap, adherence, pacing).
import { mergeIntervals, segmentIntervals, unionMs } from './timer'
import {
  addDays,
  dayKey,
  diffDays,
  endOfDay,
  HOUR,
  monthStartKey,
  startOfDay,
  weekdayOfKey,
  weekStartKey,
  zonedParts,
} from './time'
import type { Goal, GoalProgress, PacingStatus, TimeEntry } from './types'

export function scopeMatches(goal: Goal, e: TimeEntry): boolean {
  const s = goal.scope
  if (s.type === 'all') return true
  if (s.type === 'project') return e.project_id === s.id
  if (s.type === 'task') return e.task_id === s.id
  return e.tag_ids?.includes(s.id) ?? false
}

function clippedMs(e: TimeEntry, from: number, to: number, now: number): number {
  let total = 0
  for (const [a, b] of segmentIntervals(e, now)) total += Math.max(0, Math.min(b, to) - Math.max(a, from))
  return total
}

export function periodBounds(goal: Goal, key: string, weekStart: number): [string, string] {
  switch (goal.period) {
    case 'daily':
      return [key, key]
    case 'weekly': {
      const s = weekStartKey(key, weekStart)
      return [s, addDays(s, 6)]
    }
    case 'monthly': {
      const s = monthStartKey(key)
      const next = monthStartKey(addDays(s, 32))
      return [s, addDays(next, -1)]
    }
    default:
      return [goal.start_date ?? key, goal.end_date ?? key]
  }
}

export function pacing(actual: number, target: number, elapsedFraction: number): PacingStatus {
  if (target > 0 && actual >= target) return 'met'
  const diff = actual / target - elapsedFraction
  if (diff > 0.05) return 'ahead'
  if (diff < -0.05) return 'behind'
  return 'on_track'
}

export function computeGoalProgress(goal: Goal, entries: TimeEntry[], tz: string, weekStart: number, now = Date.now()): GoalProgress {
  const today = dayKey(now, tz)
  const logged = entries.filter((e) => e.kind === 'logged' && !e.deleted_at && scopeMatches(goal, e))
  const [ps, pe] = periodBounds(goal, today, weekStart)
  const from = startOfDay(ps, tz)
  const to = endOfDay(pe, tz)
  const actualMs = logged.reduce((acc, e) => acc + clippedMs(e, from, to, now), 0)
  const target = goal.target_seconds * 1000
  const fraction = Math.min(1, Math.max(0, (now - from) / Math.max(1, to - from)))
  const status = pacing(actualMs, target, fraction)

  // Streaks: consecutive met periods; the unfinished current period stays open.
  let current = 0
  let best = 0
  let run = 0
  if (goal.period !== 'custom') {
    const history: boolean[] = []
    let cursor = addDays(ps, -1)
    for (let i = 0; i < 120; i++) {
      const [s, e] = periodBounds(goal, cursor, weekStart)
      const f = startOfDay(s, tz)
      const t = endOfDay(e, tz)
      const v = logged.reduce((acc, en) => acc + clippedMs(en, f, t, now), 0)
      history.push(v >= target)
      cursor = addDays(s, -1)
    }
    for (const met of history) {
      if (!met) break
      current++
    }
    if (status === 'met') current++
    for (const met of [...history].reverse().concat(status === 'met' ? [true] : [])) {
      run = met ? run + 1 : 0
      best = Math.max(best, run)
    }
  } else if (status === 'met') {
    current = best = 1
  }

  return {
    goal_id: goal.id,
    period_start: ps,
    period_end: pe,
    actual_seconds: Math.round(actualMs / 1000),
    target_seconds: goal.target_seconds,
    progress_ratio: target ? actualMs / target : 0,
    remaining_seconds: Math.max(0, Math.round((target - actualMs) / 1000)),
    expected_seconds: Math.round((target * fraction) / 1000),
    pacing_status: status,
    current_streak: current,
    best_streak: Math.max(best, current),
  }
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

export interface ReportOptions {
  fromKey: string
  toKey: string
  tz: string
  focusMins: number
  projectIds: string[]
  tagIds: string[]
  now?: number
}

export interface DayBucket {
  key: string
  total: number
  byProject: Map<string, number>
}

export interface Breakdown {
  id: string
  ms: number
  children: Array<{ id: string; ms: number }>
}

export interface Report {
  days: DayBucket[]
  totalLogged: number
  uniqueLogged: number
  heatmap: number[][]
  heatMax: number
  focus: { totalMs: number; sessions: number; avgMs: number; longestMs: number }
  adherence: { plannedMs: number; matchedMs: number; ratio: number | null }
  streak: { current: number; best: number }
  /** Local days of the range already started (today included, future dates excluded). */
  elapsedDays: number
  /** totalLogged / elapsedDays; null when no day of the range has started yet. */
  dailyAvg: number | null
  /** Weekdays (0 = Sunday) with at least one elapsed day in the range; other heatmap rows have no data, not zero. */
  weekdaysCovered: boolean[]
  projects: Breakdown[]
  tags: Array<{ id: string; ms: number }>
  entryCount: number
}

export const NO_PROJECT = '__none__'

export function filterEntries(entries: TimeEntry[], projectIds: string[], tagIds: string[]): TimeEntry[] {
  return entries.filter((e) => {
    if (e.deleted_at) return false
    if (projectIds.length && !projectIds.includes(e.project_id ?? NO_PROJECT)) return false
    if (tagIds.length && !e.tag_ids?.some((t) => tagIds.includes(t))) return false
    return true
  })
}

function splitByDay(a: number, b: number, tz: string, cb: (key: string, ms: number) => void) {
  let t = a
  while (t < b) {
    const key = dayKey(t, tz)
    const next = Math.min(b, endOfDay(key, tz))
    if (next <= t) break
    cb(key, next - t)
    t = next
  }
}

function splitByHour(a: number, b: number, tz: string, cb: (wd: number, h: number, ms: number) => void) {
  let t = a
  while (t < b) {
    const p = zonedParts(t, tz)
    const toNext = HOUR - (p.mi * 60_000 + p.s * 1000 + (((t % 1000) + 1000) % 1000))
    const next = Math.min(b, t + Math.max(1000, toNext))
    cb(p.wd, p.h, next - t)
    t = next
  }
}

export function buildReport(all: TimeEntry[], o: ReportOptions): Report {
  const now = o.now ?? Date.now()
  const from = startOfDay(o.fromKey, o.tz)
  const to = endOfDay(o.toKey, o.tz)
  const filtered = filterEntries(all, o.projectIds, o.tagIds)
  const logged = filtered.filter((e) => e.kind === 'logged')
  const planned = filtered.filter((e) => e.kind === 'planned')

  const nDays = Math.max(1, diffDays(o.fromKey, o.toKey) + 1)
  const days: DayBucket[] = Array.from({ length: nDays }, (_, i) => ({ key: addDays(o.fromKey, i), total: 0, byProject: new Map() }))
  const dayIndex = new Map(days.map((d, i) => [d.key, i]))
  const heatmap = Array.from({ length: 7 }, () => Array<number>(24).fill(0))
  const projMap = new Map<string, Map<string, number>>()
  const tagMap = new Map<string, number>()
  const loggedIntervals: Array<[number, number]> = []
  const focusSegs: Array<[number, number]> = []
  let total = 0
  let entryCount = 0

  for (const e of logged) {
    const pid = e.project_id ?? NO_PROJECT
    let entryMs = 0
    for (const [a0, b0] of segmentIntervals(e, now)) {
      const a = Math.max(a0, from)
      const b = Math.min(b0, to)
      if (b <= a) continue
      entryMs += b - a
      loggedIntervals.push([a, b])
      if (b0 - a0 >= o.focusMins * 60_000) focusSegs.push([a, b])
      splitByDay(a, b, o.tz, (key, ms) => {
        const d = days[dayIndex.get(key) ?? -1]
        if (!d) return
        d.total += ms
        d.byProject.set(pid, (d.byProject.get(pid) ?? 0) + ms)
      })
      splitByHour(a, b, o.tz, (wd, h, ms) => (heatmap[wd][h] += ms))
    }
    if (entryMs <= 0) continue
    entryCount++
    total += entryMs
    const tasks = projMap.get(pid) ?? new Map<string, number>()
    tasks.set(e.task_id ?? NO_PROJECT, (tasks.get(e.task_id ?? NO_PROJECT) ?? 0) + entryMs)
    projMap.set(pid, tasks)
    for (const t of e.tag_ids ?? []) tagMap.set(t, (tagMap.get(t) ?? 0) + entryMs)
  }

  // Deep focus: uninterrupted logged segments meeting the threshold, merged.
  const mergedFocus = mergeIntervals(focusSegs)
  const focusTotal = mergedFocus.reduce((acc, [a, b]) => acc + (b - a), 0)
  const longest = mergedFocus.reduce((acc, [a, b]) => Math.max(acc, b - a), 0)

  // Adherence: planned union vs overlap with logged union.
  const plannedUnion = mergeIntervals(
    planned.flatMap((e) => segmentIntervals(e, now)).map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as [number, number]),
  )
  const loggedUnion = mergeIntervals(loggedIntervals)
  const plannedMs = plannedUnion.reduce((acc, [a, b]) => acc + (b - a), 0)
  let matched = 0
  for (const [pa, pb] of plannedUnion)
    for (const [la, lb] of loggedUnion) matched += Math.max(0, Math.min(pb, lb) - Math.max(pa, la))

  // Productive streak across the range (days with any logged time).
  let best = 0
  let run = 0
  for (const d of days) {
    run = d.total > 0 ? run + 1 : 0
    best = Math.max(best, run)
  }
  let current = 0
  const todayK = dayKey(now, o.tz)
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].key > todayK) continue
    if (days[i].total > 0) current++
    else if (days[i].key === todayK) continue
    else break
  }

  const elapsedDays = elapsedDayCount(o.fromKey, o.toKey, todayK)
  const weekdaysCovered = Array<boolean>(7).fill(false)
  for (let i = 0; i < Math.min(7, elapsedDays); i++) weekdaysCovered[weekdayOfKey(addDays(o.fromKey, i))] = true

  const projects: Breakdown[] = [...projMap.entries()]
    .map(([id, tasks]) => ({
      id,
      ms: [...tasks.values()].reduce((a, b) => a + b, 0),
      children: [...tasks.entries()].map(([tid, ms]) => ({ id: tid, ms })).sort((a, b) => b.ms - a.ms),
    }))
    .sort((a, b) => b.ms - a.ms)

  return {
    days,
    totalLogged: total,
    uniqueLogged: unionMs(loggedIntervals),
    heatmap,
    heatMax: Math.max(0, ...heatmap.flat()),
    focus: {
      totalMs: focusTotal,
      sessions: focusSegs.length,
      avgMs: focusSegs.length ? focusSegs.reduce((acc, [a, b]) => acc + (b - a), 0) / focusSegs.length : 0,
      longestMs: longest,
    },
    adherence: { plannedMs, matchedMs: matched, ratio: plannedMs > 0 ? matched / plannedMs : null },
    streak: { current, best },
    elapsedDays,
    dailyAvg: elapsedDays > 0 ? total / elapsedDays : null,
    weekdaysCovered,
    projects,
    tags: [...tagMap.entries()].map(([id, ms]) => ({ id, ms })).sort((a, b) => b.ms - a.ms),
    entryCount,
  }
}

/** Days of [fromKey, toKey] up to and including today; 0 when the range lies entirely in the future. */
export function elapsedDayCount(fromKey: string, toKey: string, today: string): number {
  if (today < fromKey) return 0
  return diffDays(fromKey, today < toKey ? today : toKey) + 1
}

/** Aggregates daily buckets into calendar months (key = first day of the month), preserving project splits. */
export function monthBuckets(days: DayBucket[]): DayBucket[] {
  const out = new Map<string, DayBucket>()
  for (const d of days) {
    const key = monthStartKey(d.key)
    const m = out.get(key) ?? { key, total: 0, byProject: new Map<string, number>() }
    m.total += d.total
    for (const [pid, v] of d.byProject) m.byProject.set(pid, (m.byProject.get(pid) ?? 0) + v)
    out.set(key, m)
  }
  return [...out.values()]
}

const csvCell = (v: string | number) => {
  const s = String(v)
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function entriesToCsv(
  entries: TimeEntry[],
  tz: string,
  names: { project: (id?: string | null) => string; task: (id?: string | null) => string; tag: (id: string) => string },
  now = Date.now(),
): string {
  const rows = [['id', 'kind', 'description', 'project', 'task', 'tags', 'start_local', 'end_local', 'duration_seconds', 'timezone']]
  for (const e of entries) {
    const intervals = segmentIntervals(e, now)
    const start = intervals[0]?.[0] ?? Date.parse(e.start_time)
    const end = intervals[intervals.length - 1]?.[1] ?? start
    const dur = intervals.reduce((acc, [a, b]) => acc + (b - a), 0)
    const local = (t: number) => {
      const p = zonedParts(t, tz)
      return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')} ${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`
    }
    rows.push([
      e.id,
      e.kind,
      e.description,
      names.project(e.project_id),
      names.task(e.task_id),
      (e.tag_ids ?? []).map(names.tag).join('|'),
      local(start),
      local(end),
      String(Math.round(dur / 1000)),
      tz,
    ])
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\n')
}
