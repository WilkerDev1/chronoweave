// Goal shortcuts shared by Metas, the Deck strip and the command palette:
// live progress, «▶ Iniciar», «Pomodoro», «Ver en Reportes» and «Ver en
// Bitácora». Every action re-reads the store at the tap, so a stale render
// never starts the wrong thing.

import { useMemo } from 'react'
import { liveGoalProgress } from '../../lib/analytics'
import { haptic } from '../../lib/haptics'
import { makeLookup } from '../../lib/lookup'
import { navigateWithIntent } from '../../lib/navigation'
import { effectiveGoalFilter, goalMatchesEntry, scopeToAssignment, type ScopeAssignment } from '../../lib/scope'
import { startTimerGuarded } from '../../lib/singleTimer'
import { storage } from '../../lib/storage'
import { getState, showSnack, useApp, useNow } from '../../lib/store'
import { todayKey } from '../../lib/time'
import type { Goal, GoalProgress, TimeEntry } from '../../lib/types'
import { selectTimer } from '../deck/ActiveTimerSheet'
import { pomodoroView } from '../deck/pomodoro'
import { getLocalPomodoroSession } from '../deck/Pomodoro'
import { effectivePomodoroConfig, getPomodoroSuggestion, setPomodoroDraft, setPomodoroSuggestion, usePomodoroConfig } from '../deck/pomodoroState'
import { focusMinutes, pomodoroBusy } from './prepareFocus'

// ---------------------------------------------------------------------------
// Live progress
// ---------------------------------------------------------------------------

/** Active (running or paused) logged timers that count toward `goal`. */
export function goalTimers(goal: Goal, timers: TimeEntry[]): TimeEntry[] {
  return timers.filter((t) => (t.state === 'running' || t.state === 'paused') && t.kind === 'logged' && !t.deleted_at && goalMatchesEntry(goal, t))
}

/** The running (else paused) timer already counting toward `goal`, newest first. */
export function goalActiveTimer(goal: Goal, timers: TimeEntry[]): TimeEntry | undefined {
  const list = goalTimers(goal, timers).sort((a, b) => b.start_time.localeCompare(a.start_time))
  return list.find((t) => t.state === 'running') ?? list[0]
}

/**
 * Progress of each goal, advancing every second while a compatible timer runs
 * (`liveGoalProgress` adds only what happened after the server snapshot). A goal
 * without a server snapshot yet stays `undefined` («Calculando progreso…»).
 */
export function useLiveGoalProgress(goals: Goal[]): Record<string, GoalProgress | undefined> {
  const app = useApp()
  const ticking = useMemo(() => goals.some((g) => app.timers.some((t) => t.state === 'running' && t.kind === 'logged' && goalMatchesEntry(g, t))), [goals, app.timers])
  const now = useNow(1000, ticking)
  const tz = app.settings.timezone
  const weekStart = app.settings.week_start ?? 1
  return useMemo(() => {
    const out: Record<string, GoalProgress | undefined> = {}
    for (const g of goals) {
      const base = app.progress[g.id]
      if (!base) {
        out[g.id] = undefined
        continue
      }
      // `progressAt` 0 = unknown snapshot time: add nothing rather than count twice.
      out[g.id] = ticking ? liveGoalProgress(g, base, app.timers, tz, weekStart, now, app.progressAt || now) : base
    }
    return out
  }, [goals, app.progress, app.progressAt, app.timers, tz, weekStart, now, ticking])
}

// ---------------------------------------------------------------------------
// Ranges and destinations
// ---------------------------------------------------------------------------

/** Local date keys of the goal's current period (progress first, then the goal's own dates, else today). */
export function goalDateRange(goal: Goal, p: GoalProgress | undefined, today: string): { from: string; toDate: string } {
  if (p && p.goal_id === goal.id) return { from: p.period_start, toDate: p.period_end }
  const from = goal.start_date?.slice(0, 10) || today
  const to = goal.end_date?.slice(0, 10) || today
  return { from, toDate: to < from ? from : to }
}

/** Project a scope narrows to (its own, else its task's), if any. */
function scopeProjectId(goal: Goal): string | null {
  const f = effectiveGoalFilter(goal)
  if (f.project_id) return f.project_id
  if (!f.task_id) return null
  return getState().catalog.tasks.find((t) => t.id === f.task_id)?.project_id ?? null
}

export function viewGoalInReports(goal: Goal, p?: GoalProgress) {
  const s = getState()
  const f = effectiveGoalFilter(goal)
  const project = scopeProjectId(goal)
  haptic.light()
  navigateWithIntent({
    route: 'reports',
    projectIds: project ? [project] : [],
    tagIds: [...f.tag_ids],
    ...goalDateRange(goal, p ?? s.progress[goal.id], todayKey(s.settings.timezone)),
  })
}

export function viewGoalInJournal(goal: Goal, p?: GoalProgress) {
  const s = getState()
  const f = effectiveGoalFilter(goal)
  haptic.light()
  navigateWithIntent({
    route: 'journal',
    projectId: scopeProjectId(goal),
    taskId: f.task_id,
    tagIds: [...f.tag_ids],
    ...goalDateRange(goal, p ?? s.progress[goal.id], todayKey(s.settings.timezone)),
  })
}

export function openGoalInGoals(goal: Pick<Goal, 'id'>) {
  haptic.light()
  navigateWithIntent({ route: 'goals', highlightGoalId: goal.id })
}

/** Focuses (and highlights) a timer in Temporizadores › Lista. */
export function showTimerInDeck(id: string) {
  selectTimer(id)
  navigateWithIntent({ route: 'deck', tab: 'timers', focusTimerId: id })
}

// ---------------------------------------------------------------------------
// ▶ Iniciar
// ---------------------------------------------------------------------------

function assignmentOf(goal: Goal): ScopeAssignment {
  const s = getState()
  const lk = makeLookup(s.catalog)
  return scopeToAssignment(goal, lk)
}

/**
 * Starts a timer that counts toward `goal` (its project, task and every tag). When
 * one already counts toward it, that timer is focused instead of adding another.
 * `navigate`: open Temporizadores on the new timer; otherwise a snackbar offers it.
 */
export async function startGoalTimer(goal: Goal, opts: { navigate?: boolean } = {}): Promise<string | undefined> {
  const s = getState()
  const g = s.goals.find((x) => x.id === goal.id) ?? goal
  const existing = goalActiveTimer(g, s.timers)
  if (existing) {
    haptic.light()
    showSnack(`Ya cuentas tiempo para «${g.name}».`, { actionLabel: 'Ver', action: () => showTimerInDeck(existing.id) })
    if (opts.navigate) showTimerInDeck(existing.id)
    return existing.id
  }
  const a = assignmentOf(g)
  return startTimerGuarded({ description: a.description, project_id: a.project_id, task_id: a.task_id, tag_ids: a.tag_ids, exclusive: false }, (id) => {
    selectTimer(id)
    if (opts.navigate) showTimerInDeck(id)
    else showSnack(`Temporizador iniciado para «${g.name}».`, { actionLabel: 'Ver', action: () => showTimerInDeck(id) })
  })
}

// ---------------------------------------------------------------------------
// Pomodoro
// ---------------------------------------------------------------------------

/** Current Pomodoro view state (shared session, else the device-only one). */
function pomodoroStateNow(focusConfig: ReturnType<typeof usePomodoroConfig>): string | null {
  const s = getState()
  const session = s.pomodoroSupported ? s.pomodoro : getLocalPomodoroSession()
  if (!session) return null
  const entry = session.entry_id ? (s.timers.find((t) => t.id === session.entry_id) ?? s.entries[session.entry_id]) : undefined
  return pomodoroView(session, entry, Date.now(), effectivePomodoroConfig(focusConfig, getPomodoroSuggestion())).state
}

/**
 * Opens Temporizadores › Pomodoro ready for `goal`: the next block gets the goal's
 * assignment and, when the goal lacks 5–90 min, that duration as a one-off
 * suggestion (the saved preset is never overwritten). A block or break in course
 * is left alone: the tab opens and the person is told why nothing changed.
 */
export function openGoalPomodoro(goal: Goal, config: ReturnType<typeof usePomodoroConfig>, p?: GoalProgress): { ok: boolean } {
  const s = getState()
  const g = s.goals.find((x) => x.id === goal.id) ?? goal
  const open = () => {
    storage.setUi('deck.tab', 'pomodoro')
    navigateWithIntent({ route: 'deck', tab: 'pomodoro' })
  }
  if (pomodoroBusy(pomodoroStateNow(config))) {
    haptic.warning()
    open()
    showSnack('Hay una sesión Pomodoro en curso. Termínala para enfocarte en esta meta; no se cambió nada.')
    return { ok: false }
  }
  const a = assignmentOf(g)
  setPomodoroDraft({ description: a.description, project_id: a.project_id, task_id: a.task_id, tag_ids: a.tag_ids })
  const progress = p ?? s.progress[g.id]
  const minutes = progress ? focusMinutes(progress.target_seconds - progress.actual_seconds) : null
  setPomodoroSuggestion(minutes ? { focus_seconds: minutes * 60, goalId: g.id, goalName: g.name } : null)
  haptic.confirm()
  open()
  return { ok: true }
}
