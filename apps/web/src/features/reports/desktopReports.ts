// Pure rules behind the wide desktop Reportes (D3 in docs/DESKTOP_WEB_WIDE_SPEC.md):
// the description search, the «Detallado» rows and their order, and the
// «Matriz semanal» sums. No React, no store: the same filtered entries feed the
// screens and the CSV/JSON export, so «Total registrado», the detail footer and
// the matrix footers reconcile to the millisecond.

import { filterEntries, NO_PROJECT } from '../../lib/analytics'
import { segmentIntervals } from '../../lib/timer'
import { addDays, dayKey, diffDays, endOfDay, fmtDuration, pad, parseKey, startOfDay, weekStartKey } from '../../lib/time'
import type { DurationFormat, TimeEntry } from '../../lib/types'

// ---------------------------------------------------------------------------
// Description search
// ---------------------------------------------------------------------------

/** Lower-cased, trimmed needle; '' means «no search». */
export function normalizeQuery(q: string): string {
  return q.trim().toLocaleLowerCase('es')
}

/** Case-insensitive substring match on the entry description. An empty query matches everything. */
export function matchesDescription(e: Pick<TimeEntry, 'description'>, q: string): boolean {
  const needle = normalizeQuery(q)
  if (!needle) return true
  return (e.description ?? '').toLocaleLowerCase('es').includes(needle)
}

/** Applied before buildReport, the activity grid and the export: one filtered source for everything. */
export function filterByDescription<T extends Pick<TimeEntry, 'description'>>(entries: T[], q: string): T[] {
  const needle = normalizeQuery(q)
  return needle ? entries.filter((e) => matchesDescription(e, needle)) : entries
}

// ---------------------------------------------------------------------------
// «Detallado»
// ---------------------------------------------------------------------------

export interface DetailRow {
  id: string
  description: string
  projectId: string | null
  taskId: string | null
  tagIds: string[]
  /** First instant inside the range (clipped), epoch ms. */
  start: number
  /** Last instant inside the range (clipped), epoch ms. */
  end: number
  /** Logged time inside the range, unrounded ms. */
  ms: number
  running: boolean
}

export interface DetailScope {
  from: number
  to: number
  projectIds: string[]
  tagIds: string[]
  now?: number
}

/**
 * One row per logged entry with time inside [from, to). Durations are clipped to the
 * range exactly like buildReport, so their sum equals `totalLogged`. Plans are excluded.
 */
export function detailRows(entries: TimeEntry[], s: DetailScope): DetailRow[] {
  const now = s.now ?? Date.now()
  const rows: DetailRow[] = []
  for (const e of filterEntries(entries, s.projectIds, s.tagIds)) {
    if (e.kind !== 'logged') continue
    let ms = 0
    let start = Infinity
    let end = -Infinity
    for (const [a0, b0] of segmentIntervals(e, now)) {
      const a = Math.max(a0, s.from)
      const b = Math.min(b0, s.to)
      if (b <= a) continue
      ms += b - a
      start = Math.min(start, a)
      end = Math.max(end, b)
    }
    if (ms <= 0) continue
    rows.push({
      id: e.id,
      description: e.description ?? '',
      projectId: e.project_id ?? null,
      taskId: e.task_id ?? null,
      tagIds: e.tag_ids ?? [],
      start,
      end,
      ms,
      running: e.state === 'running',
    })
  }
  return rows
}

export type SortKey = 'description' | 'duration' | 'project' | 'tags' | 'start'
export type SortDir = 'asc' | 'desc'

export interface SortNames {
  project: (id: string | null) => string
  tag: (id: string) => string
}

const collator = new Intl.Collator('es', { sensitivity: 'base', numeric: true })

/** Stable, deterministic order: the chosen column, then the entry ID (always ascending). */
export function sortRows(rows: DetailRow[], key: SortKey, dir: SortDir, names: SortNames): DetailRow[] {
  const sign = dir === 'asc' ? 1 : -1
  const tagText = (r: DetailRow) => r.tagIds.map(names.tag).sort(collator.compare).join(', ')
  const cmp = (a: DetailRow, b: DetailRow): number => {
    switch (key) {
      case 'description':
        return collator.compare(a.description, b.description)
      case 'duration':
        return a.ms - b.ms
      case 'project':
        return collator.compare(names.project(a.projectId), names.project(b.projectId))
      case 'tags':
        return collator.compare(tagText(a), tagText(b))
      default:
        return a.start - b.start
    }
  }
  return [...rows].sort((a, b) => sign * cmp(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export const sumRows = (rows: DetailRow[]) => rows.reduce((acc, r) => acc + r.ms, 0)

// ---------------------------------------------------------------------------
// «Matriz semanal»
// ---------------------------------------------------------------------------

export interface MatrixRow {
  /** Project id, or NO_PROJECT for «Sin proyecto». */
  projectId: string
  /** Seven unrounded day sums, in display order (week start first). */
  cells: number[]
  total: number
}

export interface WeekMatrix {
  /** First displayed day (the configured week start). */
  weekStart: string
  days: Array<{ key: string; inRange: boolean }>
  rows: MatrixRow[]
  /** Footer: per-day sums of the rows. */
  totals: number[]
  total: number
}

export interface MatrixScope {
  fromKey: string
  toKey: string
  tz: string
  weekStart: number
  projectIds: string[]
  tagIds: string[]
  now?: number
}

/** Calls `cb` with each local-day slice of [a, b): an interval crossing midnight is split there. */
export function splitAtMidnight(a: number, b: number, tz: string, cb: (key: string, ms: number) => void) {
  let t = a
  while (t < b) {
    const key = dayKey(t, tz)
    const next = Math.min(b, endOfDay(key, tz))
    if (next <= t) break
    cb(key, next - t)
    t = next
  }
}

/**
 * One matrix per displayed week touching [fromKey, toKey]. Days outside the range stay in
 * the header (dimmed) but never receive time. Rows: one per project with time that week,
 * longest first, «Sin proyecto» last. Plans are excluded; sums are unrounded ms.
 */
export function weeklyMatrices(entries: TimeEntry[], s: MatrixScope): WeekMatrix[] {
  const now = s.now ?? Date.now()
  const from = startOfDay(s.fromKey, s.tz)
  const to = endOfDay(s.toKey, s.tz)
  const first = weekStartKey(s.fromKey, s.weekStart)
  const nWeeks = Math.floor(diffDays(first, s.toKey) / 7) + 1
  const weeks = Array.from({ length: nWeeks }, (_, w) => {
    const ws = addDays(first, w * 7)
    return {
      weekStart: ws,
      days: Array.from({ length: 7 }, (_, i) => {
        const key = addDays(ws, i)
        return { key, inRange: key >= s.fromKey && key <= s.toKey }
      }),
      byProject: new Map<string, number[]>(),
    }
  })
  const place = (key: string): [number, number] | null => {
    if (key < s.fromKey || key > s.toKey) return null
    const d = diffDays(first, key)
    return [Math.floor(d / 7), d % 7]
  }

  for (const e of filterEntries(entries, s.projectIds, s.tagIds)) {
    if (e.kind !== 'logged') continue
    const pid = e.project_id ?? NO_PROJECT
    for (const [a0, b0] of segmentIntervals(e, now)) {
      const a = Math.max(a0, from)
      const b = Math.min(b0, to)
      if (b <= a) continue
      splitAtMidnight(a, b, s.tz, (key, ms) => {
        const at = place(key)
        if (!at) return
        const wk = weeks[at[0]]
        const cells = wk.byProject.get(pid) ?? Array<number>(7).fill(0)
        cells[at[1]] += ms
        wk.byProject.set(pid, cells)
      })
    }
  }

  return weeks.map((w) => {
    const rows: MatrixRow[] = [...w.byProject.entries()]
      .map(([projectId, cells]) => ({ projectId, cells, total: cells.reduce((x, y) => x + y, 0) }))
      .filter((r) => r.total > 0)
      .sort((a, b) => Number(a.projectId === NO_PROJECT) - Number(b.projectId === NO_PROJECT) || b.total - a.total || (a.projectId < b.projectId ? -1 : 1))
    const totals = Array.from({ length: 7 }, (_, i) => rows.reduce((acc, r) => acc + r.cells[i], 0))
    return { weekStart: w.weekStart, days: w.days, rows, totals, total: totals.reduce((x, y) => x + y, 0) }
  })
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** Exact reading for totals: `2:45:07`, or decimal hours when that is the chosen format. */
export function exactDuration(ms: number, df: DurationFormat): string {
  if (df === 'decimal') return fmtDuration(ms, df)
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
}

/** Timesheet cell: `H:MM` (or decimal hours), rounded only for display. */
export function cellDuration(ms: number, df: DurationFormat): string {
  return fmtDuration(ms, df === 'decimal' ? 'decimal' : 'clock')
}

/** ISO-8601 week number of a local date key (Monday weeks, week 1 holds the first Thursday). */
export function isoWeek(key: string): number {
  const { y, m, d } = parseKey(key)
  const date = new Date(Date.UTC(y, m - 1, d))
  const wd = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - wd)
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1)
  return Math.ceil(((date.getTime() - yearStart) / 86_400_000 + 1) / 7)
}

/** Week label of a displayed week: its midpoint decides, so Sunday-first weeks read like the calendar. */
export const weekNumberOf = (weekStart: string) => isoWeek(addDays(weekStart, 3))
