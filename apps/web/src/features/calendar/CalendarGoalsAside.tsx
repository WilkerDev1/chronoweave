import { useEffect, useState } from 'react'
import { haptic } from '../../lib/haptics'
import { useLookup, type Lookup } from '../../lib/lookup'
import { refreshProgress, saveGoal, useApp } from '../../lib/store'
import { fmtDuration, todayKey } from '../../lib/time'
import type { DurationFormat, Goal, GoalPeriod, GoalProgress, GoalScope } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { GoalTargetField } from '../../components/dials/GoalTargetField'
import { PACING } from '../goals/Goals'

const PERIOD: Record<'daily' | 'weekly', string> = { daily: 'Diaria · hoy', weekly: 'Semanal · esta semana' }

function scopeShort(scope: GoalScope, lk: Lookup): string {
  if (scope.type === 'all') return 'Todo el tiempo'
  if (scope.type === 'project') return lk.projectName(scope.id)
  if (scope.type === 'task') return lk.taskName(scope.id) || 'Tarea eliminada'
  return `#${lk.tagName(scope.id)}`
}

/** Small informative ring: the arc stops at 100 %, the number tells the real share. */
function MiniRing({ p }: { p?: GoalProgress }) {
  const size = 48
  const stroke = 5
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const ratio = p ? (p.target_seconds > 0 ? p.actual_seconds / p.target_seconds : 0) : 0
  const fill = Math.min(1, Math.max(0, ratio))
  return (
    <span className="cal-goal-ring" data-tone={p ? PACING[p.pacing_status].tone : undefined} aria-hidden="true">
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

function GoalItem({ g, p, lk, df }: { g: Goal; p?: GoalProgress; lk: Lookup; df: DurationFormat }) {
  const status = p ? PACING[p.pacing_status] : null
  const over = p ? p.actual_seconds - p.target_seconds : 0
  const ratio = p && p.target_seconds > 0 ? p.actual_seconds / p.target_seconds : 0
  return (
    <li className="cal-goal" aria-label={`${g.name}: ${p ? `${Math.round(ratio * 100)} %, ${status?.label}` : 'sin progreso'}`}>
      <MiniRing p={p} />
      <div className="cal-goal-main">
        <p className="cal-goal-name">{g.name}</p>
        <p className="cal-goal-meta">
          {PERIOD[g.period as 'daily' | 'weekly']} · {scopeShort(g.scope, lk)}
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

/**
 * Right-hand «Metas» column of the wide Agenda (≥1180px): active daily and weekly goals
 * with their pacing, and «+» to create one, also when there are none.
 */
export function CalendarGoalsAside({ id }: { id: string }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const df = app.settings.duration_format
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    void refreshProgress()
  }, [app.dataVersion])

  const goals = app.goals
    .filter((g) => !g.archived && !g.deleted_at && (g.period === 'daily' || g.period === 'weekly'))
    .sort((a, b) => (a.period === b.period ? a.name.localeCompare(b.name, 'es') : a.period === 'daily' ? -1 : 1))

  return (
    <aside id={id} className="cal-goals" aria-labelledby={`${id}-title`}>
      <header className="cal-goals-head">
        <h2 id={`${id}-title`} className="cal-goals-title">
          Metas <span className="cal-goals-count cw-metric">{goals.length}</span>
        </h2>
        <button
          type="button"
          className="icon-btn cal-goals-add"
          aria-label="Nueva meta"
          title="Nueva meta"
          onClick={() => {
            haptic.light()
            setCreating(true)
          }}
        >
          <Icon name="add" size={22} />
        </button>
      </header>
      {goals.length === 0 ? (
        <div className="cal-goals-empty">
          <p>Sin metas diarias ni semanales activas.</p>
          <button type="button" className="cw-button" data-tone="tonal" onClick={() => setCreating(true)}>
            <Icon name="add" size={20} /> Crear meta
          </button>
        </div>
      ) : (
        <ul className="cal-goals-list">
          {goals.map((g) => (
            <GoalItem key={g.id} g={g} p={app.progress[g.id]} lk={lk} df={df} />
          ))}
        </ul>
      )}
      <a className="text-btn cal-goals-all" href="#/objetivos">
        Ver todas las metas <Icon name="arrow_forward" size={18} />
      </a>
      <QuickGoalSheet open={creating} onClose={() => setCreating(false)} lk={lk} />
    </aside>
  )
}

/** Compact creation of a daily or weekly goal (the full form lives in Metas). */
function QuickGoalSheet({ open, onClose, lk }: { open: boolean; onClose: () => void; lk: Lookup }) {
  const { catalog, settings } = useApp()
  const [name, setName] = useState('')
  const [seconds, setSeconds] = useState(20 * 3600)
  const [period, setPeriod] = useState<GoalPeriod>('weekly')
  const [scopeType, setScopeType] = useState<GoalScope['type']>('all')
  const [scopeId, setScopeId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const today = todayKey(settings.timezone)

  useEffect(() => {
    if (!open) return
    setName('')
    setSeconds(20 * 3600)
    setPeriod('weekly')
    setScopeType('all')
    setScopeId('')
    setError(null)
  }, [open])

  const submit = async () => {
    const fail = (m: string) => {
      haptic.error()
      setError(m)
    }
    if (!name.trim()) return fail('Ponle un nombre a la meta.')
    if (seconds <= 0) return fail('La meta debe ser mayor que cero.')
    if (scopeType !== 'all' && !scopeId) return fail('Elige a qué se aplica la meta.')
    const scope: GoalScope = scopeType === 'all' ? { type: 'all' } : { type: scopeType, id: scopeId }
    setSaving(true)
    try {
      await saveGoal(null, { name: name.trim(), target_seconds: seconds, period, scope, start_date: null, end_date: null, archived: false })
      haptic.confirm()
      onClose()
    } catch {
      setError('No se pudo crear la meta. Revisa los datos e inténtalo de nuevo.')
    } finally {
      setSaving(false)
    }
  }

  const options =
    scopeType === 'project'
      ? lk.projects.filter((p) => !p.archived).map((p) => ({ id: p.id, name: p.name }))
      : scopeType === 'tag'
        ? catalog.tags.filter((t) => !t.archived).map((t) => ({ id: t.id, name: t.name }))
        : []

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Nueva meta"
      footer={
        <>
          <span className="spacer" />
          <button type="button" className="cw-button" disabled={saving} onClick={() => void submit()}>
            Guardar
          </button>
        </>
      }
    >
      <form
        className="form-stack"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <label className="field">
          <span className="field-label">Nombre</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ej.: Escritura profunda" required />
        </label>
        <div className="field">
          <span className="field-label" id="cal-goal-period">
            Periodo
          </span>
          <div className="cw-segments" role="group" aria-labelledby="cal-goal-period">
            {(['daily', 'weekly'] as const).map((p) => (
              <button key={p} type="button" aria-pressed={period === p} onClick={() => setPeriod(p)}>
                {period === p && <Icon name="check" size={18} />}
                {p === 'daily' ? 'Diaria' : 'Semanal'}
              </button>
            ))}
          </div>
        </div>
        <GoalTargetField seconds={seconds} period={period} startDate={today} endDate={today} tz={settings.timezone} onChange={setSeconds} />
        <label className="field">
          <span className="field-label">Se aplica a</span>
          <select
            className="input"
            value={scopeType}
            onChange={(e) => {
              setScopeType(e.target.value as GoalScope['type'])
              setScopeId('')
            }}
          >
            <option value="all">Todo el tiempo registrado</option>
            <option value="project">Un proyecto</option>
            <option value="tag">Una etiqueta</option>
          </select>
        </label>
        {scopeType !== 'all' && (
          <label className="field">
            <span className="field-label">{scopeType === 'project' ? 'Proyecto' : 'Etiqueta'}</span>
            <select className="input" value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
              <option value="">Elige…</option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </form>
    </Sheet>
  )
}
