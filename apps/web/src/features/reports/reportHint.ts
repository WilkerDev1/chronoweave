// Pure rules behind the actionable hint under «Total registrado», the batch
// classification of unassigned time and the donut / proportion-bar switch.
// No React, no store: everything is derived from the same entries, range and
// filters as the report (see docs/WAVE4_CREATIVE_BLUEPRINT.md §2).

import { filterEntries } from '../../lib/analytics'
import { entryEnd, segmentIntervals } from '../../lib/timer'
import type { TimeEntry } from '../../lib/types'

/** Unassigned time must reach 5:00 … */
export const UNASSIGNED_MIN_MS = 300_000
/** … and strictly exceed this share (in %) of the logged total. */
export const UNASSIGNED_SHARE_PCT = 15
/** Above this share of the largest slice, a donut is one giant ring: show a bar instead. */
export const DOMINANT_SHARE = 0.85

export interface HintScope {
  /** Range bounds in epoch ms, [from, to). */
  from: number
  to: number
  projectIds: string[]
  tagIds: string[]
  now?: number
}

export interface LongestBlock {
  entryId: string
  /** Clipped start of the block (epoch ms). */
  start: number
  ms: number
}

export type ReportHintData =
  | { kind: 'classify'; ms: number }
  | { kind: 'longest'; ms: number; entryId: string; start: number }
  | null

/** Logged, non-deleted entries the report counts under its filters. */
function counted(entries: TimeEntry[], s: HintScope): TimeEntry[] {
  return filterEntries(entries, s.projectIds, s.tagIds).filter((e) => e.kind === 'logged')
}

/** Time of an entry inside [from, to), pauses excluded. */
export function clippedEntryMs(e: TimeEntry, from: number, to: number, now = Date.now()): number {
  let total = 0
  for (const [a, b] of segmentIntervals(e, now)) total += Math.max(0, Math.min(b, to) - Math.max(a, from))
  return total
}

/** Integer comparison: no float rounding between 15 % and «just over». */
export function shouldClassify(unassignedMs: number, totalLogged: number): boolean {
  if (totalLogged <= 0) return false
  return unassignedMs >= UNASSIGNED_MIN_MS && unassignedMs * 100 > totalLogged * UNASSIGNED_SHARE_PCT
}

/**
 * Longest continuous segment of a single entry, clipped to the range. Pauses split
 * segments, so they never count. Ties go to the most recent start, then the ID.
 */
export function longestBlock(entries: TimeEntry[], s: HintScope): LongestBlock | null {
  const now = s.now ?? Date.now()
  let best: LongestBlock | null = null
  for (const e of counted(entries, s)) {
    for (const [a0, b0] of segmentIntervals(e, now)) {
      const a = Math.max(a0, s.from)
      const b = Math.min(b0, s.to)
      const ms = b - a
      if (ms <= 0) continue
      if (!best || ms > best.ms || (ms === best.ms && (a > best.start || (a === best.start && e.id > best.entryId)))) best = { entryId: e.id, start: a, ms }
    }
  }
  return best
}

/** Unique IDs of the unassigned logged entries that add time to this report. */
export function unassignedEntryIds(entries: TimeEntry[], s: HintScope): string[] {
  const now = s.now ?? Date.now()
  const ids = new Set<string>()
  for (const e of counted(entries, s)) if (!e.project_id && clippedEntryMs(e, s.from, s.to, now) > 0) ids.add(e.id)
  return [...ids]
}

/**
 * The one hint the report offers. Nothing without logged time; «Clasificar» first when
 * unassigned time is significant, otherwise the longest block.
 */
export function pickReportHint(totalLogged: number, unassignedMs: number, longest: LongestBlock | null): ReportHintData {
  if (totalLogged <= 0) return null
  if (shouldClassify(unassignedMs, totalLogged)) return { kind: 'classify', ms: unassignedMs }
  if (longest && longest.ms > 0) return { kind: 'longest', ms: longest.ms, entryId: longest.entryId, start: longest.start }
  return null
}

export function deriveReportHint(entries: TimeEntry[], totalLogged: number, unassignedMs: number, s: HintScope): ReportHintData {
  if (totalLogged <= 0) return null
  // The longest block is only scanned when «Clasificar» does not win.
  return pickReportHint(totalLogged, unassignedMs, shouldClassify(unassignedMs, totalLogged) ? null : longestBlock(entries, s))
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export const NO_DESCRIPTION = 'Sin descripción'

export interface ClassifyGroup {
  /** Normalized description (trimmed, lower case); '' for empty. */
  key: string
  label: string
  ids: string[]
  /** Time inside the range. */
  ms: number
  /** Some entry starts before or ends after the range: the whole entry gets the project. */
  crosses: boolean
}

export const descriptionKey = (d: string | null | undefined) => (d ?? '').trim().toLocaleLowerCase('es')

/** Groups the frozen IDs by description; largest time first, then label. */
export function groupUnassigned(entries: TimeEntry[], ids: string[], s: HintScope): ClassifyGroup[] {
  const now = s.now ?? Date.now()
  const byId = new Map(entries.map((e) => [e.id, e]))
  const groups = new Map<string, ClassifyGroup>()
  for (const id of new Set(ids)) {
    const e = byId.get(id)
    if (!e) continue
    const key = descriptionKey(e.description)
    const g = groups.get(key) ?? { key, label: key ? e.description.trim() : NO_DESCRIPTION, ids: [], ms: 0, crosses: false }
    g.ids.push(id)
    g.ms += clippedEntryMs(e, s.from, s.to, now)
    if (Date.parse(e.start_time) < s.from || entryEnd(e, now) > s.to) g.crosses = true
    groups.set(key, g)
  }
  return [...groups.values()].sort((a, b) => b.ms - a.ms || a.label.localeCompare(b.label, 'es'))
}

export type SkipReason = 'missing' | 'reclassified' | 'task'

/**
 * Re-check an entry right before assigning it. A deleted or vanished entry, one that
 * already got a project elsewhere, or one whose task belongs to another project is skipped.
 */
export function assignBlocker(
  e: Pick<TimeEntry, 'deleted_at' | 'project_id' | 'task_id' | 'kind'> | undefined,
  projectId: string,
  taskProject: (taskId: string) => string | undefined,
): SkipReason | null {
  if (!e || e.deleted_at || e.kind !== 'logged') return 'missing'
  if (e.project_id) return 'reclassified'
  if (e.task_id && taskProject(e.task_id) !== projectId) return 'task'
  return null
}

/** Undo only touches entries that still hold the project this batch assigned. */
export const canRevert = (e: Pick<TimeEntry, 'deleted_at' | 'project_id'> | undefined, assigned: string) => !!e && !e.deleted_at && e.project_id === assigned

export type AssignOutcome = 'confirmed' | 'queued' | 'failed'

export interface BatchSummary {
  confirmed: string[]
  queued: string[]
  failed: string[]
  skipped: string[]
}

/** Aggregated sentence for the result line and the screen reader. */
export function summaryText(s: Pick<BatchSummary, 'confirmed' | 'queued' | 'failed' | 'skipped'>): string {
  const parts: string[] = []
  const applied = s.confirmed.length + s.queued.length
  parts.push(`${applied} ${applied === 1 ? 'asignada' : 'asignadas'}`)
  if (s.queued.length) parts.push(`${s.queued.length} ${s.queued.length === 1 ? 'pendiente' : 'pendientes'} sin conexión`)
  if (s.failed.length) parts.push(`${s.failed.length} ${s.failed.length === 1 ? 'fallida' : 'fallidas'}`)
  if (s.skipped.length) parts.push(`${s.skipped.length} ${s.skipped.length === 1 ? 'omitida' : 'omitidas'}`)
  return parts.join(' · ')
}

// ---------------------------------------------------------------------------
// Donut or bar
// ---------------------------------------------------------------------------

/** True when the largest value is more than 85 % of the sum (a near single-slice donut). */
export function prefersBar(values: number[]): boolean {
  const sum = values.reduce((a, b) => a + Math.max(0, b), 0)
  if (sum <= 0) return false
  return Math.max(...values) / sum > DOMINANT_SHARE
}
