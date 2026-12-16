// Shared Wave 5 (front B) helpers: live goal progress for a scope, 1-tap
// timer / Pomodoro launch for a project or tag, and the subtle «meta activa»
// line used by Catálogo, Agenda, Bitácora and Reportes.

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { liveGoalProgress } from '../../lib/analytics'
import { haptic } from '../../lib/haptics'
import type { Lookup } from '../../lib/lookup'
import { navigateWithIntent } from '../../lib/navigation'
import { describeScope, effectiveGoalFilter, goalMatchesEntry, scopeIdentity, scopeToAssignment, type ScopeSource } from '../../lib/scope'
import { startTimerGuarded } from '../../lib/singleTimer'
import { showSnack, useApp, useNow } from '../../lib/store'
import { fmtDuration } from '../../lib/time'
import type { DurationFormat, Goal, GoalProgress } from '../../lib/types'
import { ActivityMark } from '../../components/ActivityMark'
import { Icon } from '../../components/Icon'
import { swatchVar } from '../../lib/colors'
import { setPomodoroDraft } from '../deck/pomodoroState'
import '../../styles/wave5-front-b.css'

/** Goals that are not archived nor deleted. */
export function activeGoals(goals: Goal[]): Goal[] {
  return goals.filter((g) => !g.archived && !g.deleted_at)
}

/** Goals whose scope names this project (directly or through one of its tasks). */
export function goalsForProject(goals: Goal[], projectId: string, lk: Pick<Lookup, 'task'>): Goal[] {
  return activeGoals(goals).filter((g) => {
    const f = effectiveGoalFilter(g)
    if (f.project_id === projectId) return true
    return !!f.task_id && lk.task(f.task_id)?.project_id === projectId
  })
}

/** Goals whose scope names this tag. */
export function goalsForTag(goals: Goal[], tagId: string): Goal[] {
  return activeGoals(goals).filter((g) => effectiveGoalFilter(g).tag_ids.includes(tagId))
}

/**
 * Goals compatible with a report / bitácora filter: every project and tag the
 * goal names is inside the selection (an empty selection side accepts anything).
 * All-time goals only match an unfiltered view.
 */
export function goalsForSelection(goals: Goal[], projectIds: string[], tagIds: string[], lk: Pick<Lookup, 'task'>): Goal[] {
  return activeGoals(goals).filter((g) => {
    const f = effectiveGoalFilter(g)
    const project = f.project_id ?? (f.task_id ? (lk.task(f.task_id)?.project_id ?? null) : null)
    if (!projectIds.length && !tagIds.length) return true
    if (!project && !f.tag_ids.length) return false
    if (projectIds.length && (!project || !projectIds.includes(project))) return false
    if (tagIds.length) {
      // With projects selected, a project goal without tags still matches; otherwise tags must meet.
      if (f.tag_ids.length) return f.tag_ids.some((t) => tagIds.includes(t))
      return projectIds.length > 0
    }
    return true
  })
}

/**
 * Live progress of `goals`: the stored progress plus what running compatible
 * timers added since it was computed. Ticks every second only while one runs.
 */
export function useLiveGoalProgress(goals: Goal[]): Record<string, GoalProgress | undefined> {
  const app = useApp()
  const running = useMemo(
    () => app.timers.some((t) => t.state === 'running' && t.kind === 'logged' && !t.deleted_at && goals.some((g) => goalMatchesEntry(g, t))),
    [app.timers, goals],
  )
  const now = useNow(1000, running)
  return useMemo(() => {
    const out: Record<string, GoalProgress | undefined> = {}
    const tz = app.settings.timezone
    const ws = app.settings.week_start
    const at = app.progressAt || now
    for (const g of goals) {
      const base = app.progress[g.id]
      out[g.id] = base ? liveGoalProgress(g, base, app.timers, tz, ws, Math.max(now, Date.now()), at) : undefined
    }
    return out
    // `now` drives the tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goals, app.progress, app.progressAt, app.timers, app.settings.timezone, app.settings.week_start, now])
}

export const progressRatio = (p?: GoalProgress) => (p && p.target_seconds > 0 ? p.actual_seconds / p.target_seconds : 0)

/** Starts a real timer that counts toward the scope (guarded by the single-timer rule). */
export async function startScopeTimer(source: ScopeSource, lk: Lookup, description?: string): Promise<string | undefined> {
  const a = scopeToAssignment(source, lk)
  const id = await startTimerGuarded({ ...a, description: (description ?? a.description).trim(), exclusive: false })
  if (id) showSnack('Temporizador en marcha.')
  return id
}

/** Prefills the Pomodoro with the scope and opens it in Temporizadores. */
export function startScopePomodoro(source: ScopeSource, lk: Lookup, description?: string) {
  const a = scopeToAssignment(source, lk)
  setPomodoroDraft({ description: (description ?? a.description).trim(), project_id: a.project_id, task_id: a.task_id, tag_ids: a.tag_ids })
  haptic.light()
  navigateWithIntent({ route: 'deck', tab: 'pomodoro' })
}

/** Small identity mark of a scope: its emoji / icon, else a colored dot. */
export function ScopeMark({ source, lk, size = 16 }: { source: ScopeSource; lk: Lookup; size?: number }) {
  const id = scopeIdentity(source, lk)
  if (id.icon) return <ActivityMark icon={id.icon} color={id.color ?? undefined} size={size} />
  return <span className="w5b-dot" aria-hidden="true" style={{ ['--w5b-ink' as string]: swatchVar(id.swatch) }} />
}

/**
 * Subtle «meta activa» line of a catalog row: the goal closest to its target
 * (several → «+N»), live percentage and time.
 */
export function GoalLine({ goals, lk, df, onOpen }: { goals: Goal[]; lk: Lookup; df: DurationFormat; onOpen?: (g: Goal) => void }) {
  const live = useLiveGoalProgress(goals)
  if (!goals.length) return null
  const sorted = [...goals].sort((a, b) => progressRatio(live[b.id]) - progressRatio(live[a.id]))
  const g = sorted[0]
  const p = live[g.id]
  const ratio = progressRatio(p)
  const pct = Math.round(ratio * 100)
  const scope = describeScope(g, lk)
  const identity = scopeIdentity(g, lk)
  const text = p ? `${pct} % · ${fmtDuration(p.actual_seconds * 1000, df)} / ${fmtDuration(p.target_seconds * 1000, df)}` : `Objetivo ${fmtDuration(g.target_seconds * 1000, df)}`
  const body = (
    <>
      <Icon name="flag" size={16} />
      <span className="w5b-goal-name">{g.name}</span>
      <span className="w5b-goal-bar" aria-hidden="true">
        <span style={{ inlineSize: `${Math.min(100, pct)}%`, ['--w5b-ink' as string]: swatchVar(identity.swatch) }} />
      </span>
      <span className="w5b-goal-val cw-metric">{text}</span>
      {sorted.length > 1 && <span className="w5b-goal-more">+{sorted.length - 1}</span>}
    </>
  )
  const label = `Meta activa ${g.name} (${scope.short}): ${p ? `${pct} %` : 'sin progreso aún'}`
  return onOpen ? (
    <button type="button" className="w5b-goal-line" aria-label={label} onClick={() => onOpen(g)}>
      {body}
    </button>
  ) : (
    <span className="w5b-goal-line" aria-label={label}>
      {body}
    </span>
  )
}

export interface RowMenuItem {
  key: string
  icon: string
  label: string
  hint?: string
  onSelect: () => void
  danger?: boolean
}

/** «⋯» overflow menu of a row: arrow keys move, Escape / outside press closes. */
export function RowMenu({ label, items, trigger }: { label: string; items: RowMenuItem[]; trigger?: ReactNode }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  useEffect(() => {
    if (!open) return
    const onDown = (ev: PointerEvent) => {
      if (!ref.current?.contains(ev.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    requestAnimationFrame(() => ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus())
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open])
  const pick = (fn: () => void) => {
    setOpen(false)
    fn()
  }
  return (
    <div className="w5b-menu-anchor" ref={ref}>
      <button
        ref={btn}
        type="button"
        className="icon-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title="Más acciones"
        onClick={() => {
          haptic.light()
          setOpen((o) => !o)
        }}
      >
        {trigger ?? <Icon name="more_horiz" />}
      </button>
      {open && (
        <div
          id={menuId}
          className="menu w5b-menu"
          role="menu"
          aria-label={label}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setOpen(false)
              btn.current?.focus()
              return
            }
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
            e.preventDefault()
            const list = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])]
            const i = list.indexOf(document.activeElement as HTMLButtonElement)
            const n = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length
            list[n]?.focus()
          }}
        >
          {items.map((it) => (
            <button key={it.key} type="button" role="menuitem" data-danger={it.danger ? 'true' : undefined} onClick={() => pick(it.onSelect)}>
              <Icon name={it.icon} size={20} />
              <span>{it.label}</span>
              {it.hint && <span className="menu-trailing">{it.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
