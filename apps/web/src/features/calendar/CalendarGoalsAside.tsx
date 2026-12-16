import { useEffect, useMemo } from 'react'
import { haptic } from '../../lib/haptics'
import { useLookup, type Lookup } from '../../lib/lookup'
import { navigateWithIntent } from '../../lib/navigation'
import { describeScope, goalMatchesEntry, scopeIdentity } from '../../lib/scope'
import { refreshProgress, useApp } from '../../lib/store'
import { fmtDuration } from '../../lib/time'
import { swatchVar } from '../../lib/colors'
import type { DurationFormat, Goal, GoalProgress } from '../../lib/types'
import { ActivityMark } from '../../components/ActivityMark'
import { Icon } from '../../components/Icon'
import { PACING } from '../goals/Goals'
import { progressRatio, startScopeTimer, useLiveGoalProgress } from '../catalog/scopeActions'
import '../../styles/wave5-front-b.css'

const PERIOD: Record<'daily' | 'weekly', string> = { daily: 'Diaria · hoy', weekly: 'Semanal · esta semana' }

/** Small informative ring: the arc stops at 100 %, the number tells the real share. */
function MiniRing({ p, ink }: { p?: GoalProgress; ink: string }) {
  const size = 48
  const stroke = 5
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const ratio = progressRatio(p)
  const fill = Math.min(1, Math.max(0, ratio))
  return (
    <span className="cal-goal-ring" data-tone={p ? PACING[p.pacing_status].tone : undefined} aria-hidden="true" style={{ ['--w5b-ink' as string]: ink }}>
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size}>
        <circle className="cal-goal-ring-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} fill="none" />
        {fill > 0 && (
          <circle
            className="cal-goal-ring-fill"
            cx={size / 2}
            cy={size / 2}
            r={r}
            strokeWidth={stroke}
            fill="none"
            strokeLinecap="round"
            strokeDasharray={`${c * fill} ${c}`}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
          />
        )}
      </svg>
      <span className="cal-goal-ring-pct cw-metric">{p ? `${Math.round(ratio * 100)}%` : '—'}</span>
    </span>
  )
}

function GoalItem({ g, p, lk, df, running }: { g: Goal; p?: GoalProgress; lk: Lookup; df: DurationFormat; running: boolean }) {
  const status = p ? PACING[p.pacing_status] : null
  const over = p ? p.actual_seconds - p.target_seconds : 0
  const ratio = progressRatio(p)
  const scope = describeScope(g, lk)
  const identity = scopeIdentity(g, lk)
  const ink = swatchVar(identity.swatch)
  return (
    <li className="cal-goal w5b-cal-goal" aria-label={`${g.name}: ${p ? `${Math.round(ratio * 100)} %, ${status?.label}` : 'sin progreso'}. ${scope.aria}`}>
      <MiniRing p={p} ink={ink} />
      <div className="cal-goal-main">
        <p className="cal-goal-name">
          {identity.icon && <ActivityMark icon={identity.icon} color={identity.color ?? undefined} size={16} />}
          <button type="button" className="w5b-link" onClick={() => navigateWithIntent({ route: 'goals', highlightGoalId: g.id })}>
            {g.name}
          </button>
        </p>
        <p className="cal-goal-meta" title={scope.label}>
          {PERIOD[g.period as 'daily' | 'weekly']} · {scope.short}
        </p>
        {p ? (
          <p className="cal-goal-nums">
            <span className="cw-metric">{fmtDuration(p.actual_seconds * 1000, df)}</span>
            <span className="cal-goal-of"> / {fmtDuration(p.target_seconds * 1000, df)}</span>
          </p>
        ) : (
          <p className="cal-goal-nums cal-goal-of">Objetivo {fmtDuration(g.target_seconds * 1000, df)}</p>
        )}
        {p && (
          <p className="cal-goal-left">
            {over > 0 ? `+${fmtDuration(over * 1000, df)} de excedente` : `Faltan ${fmtDuration(p.remaining_seconds * 1000, df)}`}
          </p>
        )}
        <div className="w5b-cal-goal-actions">
          {running ? (
            <span className="w5b-live">
              <Icon name="radio_button_checked" size={16} /> Sumando ahora
            </span>
          ) : (
            <button
              type="button"
              className="w5b-start"
              aria-label={`Iniciar temporizador para ${g.name}`}
              onClick={() => {
                haptic.light()
                void startScopeTimer(g, lk)
              }}
            >
              <Icon name="play_arrow" size={18} filled /> Iniciar
            </button>
          )}
        </div>
      </div>
      {status && (
        <span className="cal-goal-status" data-tone={status.tone} title={status.label}>
          <Icon name={status.icon} size={18} filled />
          <span className="cal-goal-status-text">{status.label}</span>
        </span>
      )}
    </li>
  )
}

const newGoal = () => {
  haptic.light()
  navigateWithIntent({ route: 'goals', createFilter: {} })
}

/**
 * Right-hand «Metas» column of the wide Agenda (≥1180px): active daily and weekly goals
 * with live pacing (ticking while a compatible timer runs), «▶ Iniciar» to count
 * toward one, and «+» to create one in Metas.
 */
export function CalendarGoalsAside({ id }: { id: string }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const df = app.settings.duration_format

  useEffect(() => {
    void refreshProgress()
  }, [app.dataVersion])

  const goals = useMemo(
    () =>
      app.goals
        .filter((g) => !g.archived && !g.deleted_at && (g.period === 'daily' || g.period === 'weekly'))
        .sort((a, b) => (a.period === b.period ? a.name.localeCompare(b.name, 'es') : a.period === 'daily' ? -1 : 1)),
    [app.goals],
  )
  const live = useLiveGoalProgress(goals)
  const runningIds = useMemo(() => {
    const running = app.timers.filter((t) => t.state === 'running' && t.kind === 'logged' && !t.deleted_at)
    return new Set(goals.filter((g) => running.some((t) => goalMatchesEntry(g, t))).map((g) => g.id))
  }, [goals, app.timers])

  return (
    <aside id={id} className="cal-goals" aria-labelledby={`${id}-title`}>
      <header className="cal-goals-head">
        <h2 id={`${id}-title`} className="cal-goals-title">
          Metas <span className="cal-goals-count cw-metric">{goals.length}</span>
        </h2>
        <button type="button" className="cw-button w5b-new-goal" data-tone="tonal" onClick={newGoal}>
          <Icon name="add" size={18} /> Nueva meta
        </button>
      </header>
      {goals.length === 0 ? (
        <div className="cal-goals-empty">
          <p>Sin metas diarias ni semanales activas.</p>
          <button type="button" className="cw-button" data-tone="tonal" onClick={newGoal}>
            <Icon name="add" size={20} /> Crear meta
          </button>
        </div>
      ) : (
        <ul className="cal-goals-list">
          {goals.map((g) => (
            <GoalItem key={g.id} g={g} p={live[g.id]} lk={lk} df={df} running={runningIds.has(g.id)} />
          ))}
        </ul>
      )}
      <a className="text-btn cal-goals-all" href="#/objetivos">
        Ver todas las metas <Icon name="arrow_forward" size={18} />
      </a>
    </aside>
  )
}
