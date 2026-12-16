// «Completar con X min de enfoque»: prepares the next Pomodoro block so it covers
// what a daily or weekly goal still lacks. It only sets the configuration and the
// assignment of the next block and opens Timers on «Iniciar enfoque»; it never starts
// a block, never touches a session in course and never marks the goal as met.
//
// Pure: the Pomodoro store, storage and navigation arrive as `deps`, so the rules
// run under `node --test` (see prepareFocus.test.mjs). GoalFocusChip wires the real
// `usePomodoroConfig` / `setPomodoroConfig` / `setPomodoroDraft` of ../deck/pomodoroState.

import type { Goal, GoalProgress } from '../../lib/types'

/** Below 5:00 left a block is not worth preparing; above 1 h 30 min it would not fit one. */
export const FOCUS_MIN_REMAINING = 300
export const FOCUS_MAX_REMAINING = 5400
export const FOCUS_MIN_MINUTES = 5
export const FOCUS_MAX_MINUTES = 90

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Whole minutes covering `remaining` seconds (residual seconds round up), or null outside 300…5400 s. */
export function focusMinutes(remainingSeconds: number): number | null {
  if (!Number.isFinite(remainingSeconds)) return null
  if (remainingSeconds < FOCUS_MIN_REMAINING || remainingSeconds > FOCUS_MAX_REMAINING) return null
  return clamp(Math.ceil(remainingSeconds / 60), FOCUS_MIN_MINUTES, FOCUS_MAX_MINUTES)
}

/**
 * Minutes to offer for this goal, or null. Only active daily or weekly goals with
 * current progress (the period that contains `today`, when given).
 */
export function goalFocusMinutes(goal: Goal, p: GoalProgress | undefined, today?: string): number | null {
  if (goal.archived || goal.deleted_at) return null
  if (goal.period !== 'daily' && goal.period !== 'weekly') return null
  if (!p || p.goal_id !== goal.id) return null
  if (today && (today < p.period_start || today > p.period_end)) return null
  return focusMinutes(p.target_seconds - p.actual_seconds)
}

export interface FocusAssignment {
  description: string
  project_id: string | null
  task_id: string | null
  tag_ids: string[]
}

export interface ScopeCatalog {
  project: (id: string) => { id: string } | undefined
  task: (id: string) => { id: string; project_id: string } | undefined
  tag: (id: string) => { id: string } | undefined
}

/** Next block's assignment from the goal's scope; null when the scope's item no longer exists. */
export function focusAssignment(goal: Goal, c: ScopeCatalog): FocusAssignment | null {
  const base: FocusAssignment = { description: goal.name.trim(), project_id: null, task_id: null, tag_ids: [] }
  // Combined scope (project/task + tags, several tags): the filter is the source of truth.
  const f = goal.filter && typeof goal.filter === 'object' ? goal.filter : null
  if (f) {
    const task = f.task_id ? c.task(f.task_id) : undefined
    if (f.task_id && !task) return null
    const projectId = task?.project_id ?? f.project_id ?? null
    if (projectId && !c.project(projectId)) return null
    const tags = [...new Set(Array.isArray(f.tag_ids) ? f.tag_ids : [])]
    const live = tags.filter((id) => !!c.tag(id))
    if (tags.length && !live.length && !projectId) return null
    return { ...base, project_id: projectId, task_id: task?.id ?? null, tag_ids: live }
  }
  const s = goal.scope
  switch (s.type) {
    case 'all':
      return base
    case 'project':
      return c.project(s.id) ? { ...base, project_id: s.id } : null
    case 'task': {
      const t = c.task(s.id)
      return t ? { ...base, project_id: t.project_id, task_id: t.id } : null
    }
    case 'tag':
      return c.tag(s.id) ? { ...base, tag_ids: [s.id] } : null
    default:
      return null
  }
}

/** Pomodoro view states (see deck/pomodoro.ts) in which a block or break is in course or paused. */
export function pomodoroBusy(state: string | null | undefined): boolean {
  return !!state && state !== 'ready' && state !== 'break_done'
}

export interface FocusConfig {
  focus_seconds: number
  short_seconds: number
  long_seconds: number
  cycles_per_long_break: number
}

export interface PrepareDeps<C extends FocusConfig = FocusConfig> {
  /** Current Pomodoro configuration (`usePomodoroConfig()`). */
  config: C
  setConfig: (next: C) => void
  setDraft: (next: FocusAssignment) => void
  setUi: (key: string, value: unknown) => void
  /** Moves to Timers and focuses «Iniciar enfoque» once it renders. */
  open: () => void
  catalog: ScopeCatalog
  /** View state of the current Pomodoro session, read at the moment of the tap. */
  pomodoroState: string | null
  today?: string
}

export type PrepareResult =
  | { ok: true; minutes: number; assignment: FocusAssignment }
  | { ok: false; reason: 'ineligible' | 'scope' | 'session'; message: string }

export const BLOCK_MESSAGES = {
  ineligible: 'Esta meta ya no tiene un tramo de 5 a 90 minutos por cubrir.',
  scope: 'El proyecto, la tarea o la etiqueta de esta meta ya no existe. Edita la meta para elegir otro alcance.',
  session: 'Hay una sesión Pomodoro en curso o en pausa. Termínala antes de preparar este enfoque; no se ha cambiado nada.',
} as const

/**
 * Re-validates at tap time and, when everything holds, stores the next block (only
 * `focus_seconds` changes; breaks and cycles stay) and its assignment, remembers the
 * Pomodoro tab and opens Timers. On any block nothing is written.
 */
export function prepareFocus<C extends FocusConfig>(goal: Goal, p: GoalProgress | undefined, deps: PrepareDeps<C>): PrepareResult {
  const minutes = goalFocusMinutes(goal, p, deps.today)
  if (minutes == null) return { ok: false, reason: 'ineligible', message: BLOCK_MESSAGES.ineligible }
  if (pomodoroBusy(deps.pomodoroState)) return { ok: false, reason: 'session', message: BLOCK_MESSAGES.session }
  const assignment = focusAssignment(goal, deps.catalog)
  if (!assignment) return { ok: false, reason: 'scope', message: BLOCK_MESSAGES.scope }
  deps.setConfig({ ...deps.config, focus_seconds: minutes * 60 })
  deps.setDraft(assignment)
  deps.setUi('deck.tab', 'pomodoro')
  deps.open()
  return { ok: true, minutes, assignment }
}
