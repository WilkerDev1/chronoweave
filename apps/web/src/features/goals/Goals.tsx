import { useEffect, useMemo, useState } from 'react'
import { useLookup, type Lookup } from '../../lib/lookup'
import { deleteGoal, refreshProgress, saveGoal, useApp } from '../../lib/store'
import { fmtDateKey, fmtDuration, todayKey } from '../../lib/time'
import type { DurationFormat, Goal, GoalInput, GoalPeriod, GoalProgress, GoalScope, PacingStatus } from '../../lib/types'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { dirtyAttr } from '../../components/dirty'
import { GoalTargetField } from '../../components/dials/GoalTargetField'
import { useCompact } from '../deck/useMedia'

const PERIOD_LABEL: Record<GoalPeriod, string> = { daily: 'Diario', weekly: 'Semanal', monthly: 'Mensual', custom: 'Personalizado' }

export const PACING: Record<PacingStatus, { label: string; icon: string; tone: string }> = {
  met: { label: 'Cumplido', icon: 'verified', tone: 'met' },
  ahead: { label: 'Adelantado', icon: 'trending_up', tone: 'ahead' },
  on_track: { label: 'En ritmo', icon: 'check_circle', tone: 'on-track' },
  behind: { label: 'Atrasado', icon: 'schedule', tone: 'behind' },
}

export function PacingPill({ status }: { status: PacingStatus }) {
  const p = PACING[status]
  return (
    <span className="pacing-pill" data-tone={p.tone}>
      <Icon name={p.icon} size={18} filled />
      {p.label}
    </span>
  )
}

/** Informative radial meter (not the editing dial). Drawn in a 208 viewBox; CSS sets its rendered size. */
export function Ring({ ratio, size, status, children }: { ratio: number; size: 'xxl' | 'lg'; status: PacingStatus; children?: React.ReactNode }) {
  const px = 208
  const stroke = size === 'xxl' ? 18 : 20
  const r = (px - stroke) / 2
  const c = 2 * Math.PI * r
  const fill = Math.min(1, Math.max(0, ratio))
  return (
    <div className={`ring ring--${size}`} data-tone={PACING[status].tone}>
      <svg viewBox={`0 0 ${px} ${px}`} aria-hidden="true">
        <circle className="ring-track" cx={px / 2} cy={px / 2} r={r} strokeWidth={stroke} fill="none" />
        <circle
          className="ring-fill"
          cx={px / 2}
          cy={px / 2}
          r={r}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={`${c * fill} ${c}`}
          transform={`rotate(-90 ${px / 2} ${px / 2})`}
        />
      </svg>
      <div className="ring-center">{children}</div>
    </div>
  )
}

export function Track({ ratio, status, label }: { ratio: number; status: PacingStatus; label: string }) {
  return (
    <div
      className="track"
      data-tone={PACING[status].tone}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(Math.min(1, ratio) * 100)}
    >
      <span style={{ width: `${Math.min(100, ratio * 100)}%` }} />
    </div>
  )
}

function scopeLabel(scope: GoalScope, lk: Lookup): string {
  if (scope.type === 'all') return 'Todo el tiempo registrado'
  if (scope.type === 'project') return `Proyecto · ${lk.projectName(scope.id)}`
  if (scope.type === 'task') return `Tarea · ${lk.taskName(scope.id) || 'eliminada'}`
  return `Etiqueta · ${lk.tagName(scope.id)}`
}

function GoalNumbers({ p, df }: { p: GoalProgress; df: DurationFormat }) {
  const over = p.actual_seconds - p.target_seconds
  return (
    <div className="goal-numbers">
      <p>
        <span className="cw-metric goal-actual">{fmtDuration(p.actual_seconds * 1000, df)}</span>
        <span className="muted"> / {fmtDuration(p.target_seconds * 1000, df)}</span>
      </p>
      <p className="muted cw-metric goal-left">
        {over > 0 ? `+${fmtDuration(over * 1000, df)} de tiempo extra` : `Faltan ${fmtDuration(p.remaining_seconds * 1000, df)}`}
      </p>
    </div>
  )
}

export function Goals() {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const compact = useCompact()
  const [editing, setEditing] = useState<Goal | 'new' | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const df = app.settings.duration_format

  useEffect(() => {
    void refreshProgress()
  }, [app.dataVersion])

  const active = app.goals.filter((g) => !g.archived && !g.deleted_at)
  const archived = app.goals.filter((g) => g.archived && !g.deleted_at)
  const [featured, ...rest] = active

  return (
    <div className="page goals has-fab">
      <header className="page-head">
        <div>
          <h1 className="page-title">Objetivos</h1>
          <p className="page-sub">Metas de tiempo por día, semana o mes. Zona {app.settings.timezone}.</p>
        </div>
        {!compact && (
          <button type="button" className="cw-button" onClick={() => setEditing('new')}>
            <Icon name="add" size={20} /> Nuevo objetivo
          </button>
        )}
      </header>

      {active.length === 0 ? (
        <EmptyState
          icon="flag"
          title="Aún no tienes objetivos"
          body="Define cuántas horas quieres dedicar y ChronoWeave te dirá si vas en ritmo."
          action={
            <button type="button" className="cw-button" onClick={() => setEditing('new')}>
              Crear objetivo
            </button>
          }
        />
      ) : (
        <>
          {featured && <GoalHero g={featured} p={app.progress[featured.id]} lk={lk} df={df} onEdit={() => setEditing(featured)} />}
          {rest.length > 0 && (
            <ul className="goal-grid">
              {rest.map((g) => (
                <GoalCard key={g.id} g={g} p={app.progress[g.id]} lk={lk} df={df} onEdit={() => setEditing(g)} />
              ))}
            </ul>
          )}
        </>
      )}

      {archived.length > 0 && (
        <section className="archived">
          <button type="button" className="text-btn" aria-expanded={showArchived} onClick={() => setShowArchived((v) => !v)}>
            <Icon name={showArchived ? 'expand_less' : 'expand_more'} size={20} /> Archivados ({archived.length})
          </button>
          {showArchived && (
            <ul className="plain-list">
              {archived.map((g) => (
                <li key={g.id} className="plain-row">
                  <span className="plain-name">{g.name}</span>
                  <span className="muted">{PERIOD_LABEL[g.period]}</span>
                  <span className="spacer" />
                  <button type="button" className="text-btn" onClick={() => void saveGoal(g.id, { ...toInput(g), archived: false })}>
                    Restaurar
                  </button>
                  <button type="button" className="text-btn text-btn--danger" onClick={() => void deleteGoal(g.id)}>
                    Eliminar
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {compact && (
        <button type="button" className="cw-fab" onClick={() => setEditing('new')}>
          <Icon name="add" size={24} />
          <span>Meta</span>
        </button>
      )}

      <GoalForm editing={editing} onClose={() => setEditing(null)} lk={lk} />
    </div>
  )
}

function GoalHero({ g, p, lk, df, onEdit }: { g: Goal; p?: GoalProgress; lk: Lookup; df: DurationFormat; onEdit: () => void }) {
  const { settings } = useApp()
  const pct = p ? Math.round(Math.min(1, p.progress_ratio) * 100) : 0
  return (
    <section className="goal-hero" aria-labelledby="goal-hero-title">
      <div className="goal-hero-ring">
        {p ? (
          <Ring ratio={p.progress_ratio} size="xxl" status={p.pacing_status}>
            <span className="ring-pct cw-metric">{pct}%</span>
            <span className="ring-cap">{PERIOD_LABEL[g.period]}</span>
          </Ring>
        ) : (
          <div className="ring ring--xxl ring--empty" />
        )}
      </div>
      <div className="goal-hero-head">
        <h2 id="goal-hero-title" className="goal-hero-title">
          {g.name}
        </h2>
        <p className="muted goal-hero-scope">{scopeLabel(g.scope, lk)}</p>
      </div>
      <div className="goal-hero-data">
        {p ? (
          <>
            <GoalNumbers p={p} df={df} />
            <Streaks p={p} />
          </>
        ) : (
          <p className="muted">Calculando progreso…</p>
        )}
      </div>
      <div className="goal-hero-pace">
        {p && (
          <>
            <PacingPill status={p.pacing_status} />
            <p className="muted small">
              Esperado a esta hora <span className="cw-metric">{fmtDuration(p.expected_seconds * 1000, df)}</span>
            </p>
            <p className="muted small goal-hero-period">
              {fmtDateKey(p.period_start, settings.date_format)} – {fmtDateKey(p.period_end, settings.date_format)} · {settings.timezone}
            </p>
          </>
        )}
        <button type="button" className="cw-button goal-hero-edit" data-tone="tonal" onClick={onEdit} aria-label={`Editar ${g.name}`}>
          <Icon name="edit" size={20} /> Editar
        </button>
      </div>
    </section>
  )
}

function Streaks({ p }: { p: GoalProgress }) {
  return (
    <div className="streaks">
      <span>
        <Icon name="local_fire_department" size={20} filled />
        Racha <strong className="cw-metric">{p.current_streak}</strong>
      </span>
      <span>
        <Icon name="military_tech" size={20} filled />
        Mejor <strong className="cw-metric">{p.best_streak}</strong>
      </span>
    </div>
  )
}

function GoalCard({ g, p, lk, df, onEdit }: { g: Goal; p?: GoalProgress; lk: Lookup; df: DurationFormat; onEdit: () => void }) {
  const pct = p ? Math.round(Math.min(1, p.progress_ratio) * 100) : 0
  return (
    <li className="goal-card cw-card">
      <div className="goal-card-top">
        <div className="goal-card-body">
          <h3 className="goal-card-title">{g.name}</h3>
          <p className="muted small">
            {PERIOD_LABEL[g.period]} · {scopeLabel(g.scope, lk)}
          </p>
        </div>
        <button type="button" className="icon-btn" aria-label={`Editar ${g.name}`} onClick={onEdit}>
          <Icon name="edit" />
        </button>
      </div>
      {p ? (
        <>
          <div className="goal-card-progress">
            <span className="cw-metric goal-card-pct">{pct}%</span>
            <PacingPill status={p.pacing_status} />
          </div>
          <Track ratio={p.progress_ratio} status={p.pacing_status} label={`Progreso de ${g.name}`} />
          <GoalNumbers p={p} df={df} />
          <Streaks p={p} />
        </>
      ) : (
        <p className="muted">Calculando progreso…</p>
      )}
    </li>
  )
}

function toInput(g: Goal): GoalInput {
  return { name: g.name, target_seconds: g.target_seconds, period: g.period, scope: g.scope, start_date: g.start_date ?? null, end_date: g.end_date ?? null, archived: g.archived }
}

function GoalForm({ editing, onClose, lk }: { editing: Goal | 'new' | null; onClose: () => void; lk: Lookup }) {
  const { catalog, settings } = useApp()
  const g = editing && editing !== 'new' ? editing : null
  const [name, setName] = useState('')
  const [hours, setHours] = useState(20)
  const [mins, setMins] = useState(0)
  const [period, setPeriod] = useState<GoalPeriod>('weekly')
  const [scopeType, setScopeType] = useState<GoalScope['type']>('all')
  const [scopeId, setScopeId] = useState('')
  const [startDate, setStartDate] = useState(todayKey(settings.timezone))
  const [endDate, setEndDate] = useState(todayKey(settings.timezone))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!editing) return
    setError(null)
    setName(g?.name ?? '')
    const t = g?.target_seconds ?? 20 * 3600
    setHours(Math.floor(t / 3600))
    setMins(Math.round((t % 3600) / 60))
    setPeriod(g?.period ?? 'weekly')
    setScopeType(g?.scope.type ?? 'all')
    setScopeId(g && g.scope.type !== 'all' ? g.scope.id : '')
    setStartDate(g?.start_date ?? todayKey(settings.timezone))
    setEndDate(g?.end_date ?? todayKey(settings.timezone))
  }, [editing, g, settings.timezone])

  // Baseline mirrors the effect above, so a freshly opened form is clean.
  const initial = useMemo(() => {
    const t = g?.target_seconds ?? 20 * 3600
    return {
      name: g?.name ?? '',
      hours: Math.floor(t / 3600),
      mins: Math.round((t % 3600) / 60),
      period: g?.period ?? 'weekly',
      scopeType: g?.scope.type ?? 'all',
      scopeId: g && g.scope.type !== 'all' ? g.scope.id : '',
      startDate: g?.start_date ?? todayKey(settings.timezone),
      endDate: g?.end_date ?? todayKey(settings.timezone),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, g, settings.timezone])
  const dirty = dirtyAttr({ name, hours, mins, period, scopeType, scopeId, startDate, endDate }, initial)

  const submit = async () => {
    const target = hours * 3600 + mins * 60
    if (!name.trim()) return setError('Ponle un nombre al objetivo.')
    if (target <= 0) return setError('La meta debe ser mayor que cero.')
    if (scopeType !== 'all' && !scopeId) return setError('Elige a qué se aplica el objetivo.')
    if (period === 'custom' && endDate < startDate) return setError('La fecha final no puede ser anterior a la inicial.')
    const scope: GoalScope = scopeType === 'all' ? { type: 'all' } : { type: scopeType, id: scopeId }
    const body: GoalInput = {
      name: name.trim(),
      target_seconds: target,
      period,
      scope,
      start_date: period === 'custom' ? startDate : null,
      end_date: period === 'custom' ? endDate : null,
      archived: g?.archived ?? false,
    }
    try {
      await saveGoal(g?.id ?? null, body)
      onClose()
    } catch {
      /* reported by the store */
    }
  }

  const options =
    scopeType === 'project'
      ? lk.projects.map((p) => ({ id: p.id, name: p.name }))
      : scopeType === 'task'
        ? catalog.tasks.map((t) => ({ id: t.id, name: `${lk.projectName(t.project_id)} · ${t.name}` }))
        : scopeType === 'tag'
          ? catalog.tags.map((t) => ({ id: t.id, name: t.name }))
          : []

  return (
    <Sheet
      open={!!editing}
      onClose={onClose}
      title={g ? 'Editar objetivo' : 'Nuevo objetivo'}
      footer={
        <>
          {g && (
            <>
              <button
                type="button"
                className="cw-button btn-danger"
                onClick={() => {
                  void deleteGoal(g.id)
                  onClose()
                }}
              >
                Eliminar
              </button>
              <button
                type="button"
                className="cw-button"
                data-tone="tonal"
                onClick={() => {
                  void saveGoal(g.id, { ...toInput(g), archived: true })
                  onClose()
                }}
              >
                <Icon name="archive" size={20} /> Archivar
              </button>
            </>
          )}
          <span className="spacer" />
          <button type="button" className="cw-button" onClick={() => void submit()}>
            Guardar
          </button>
        </>
      }
    >
      <form
        className="form-stack"
        data-dirty={dirty}
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <label className="field">
          <span className="field-label">Nombre</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ej.: Escritura profunda" required />
        </label>
        <div className="field">
          <span className="field-label" id="goal-period">
            Periodo
          </span>
          <div className="cw-segments" role="group" aria-labelledby="goal-period">
            {(Object.keys(PERIOD_LABEL) as GoalPeriod[]).map((p) => (
              <button key={p} type="button" aria-pressed={period === p} onClick={() => setPeriod(p)}>
                {PERIOD_LABEL[p]}
              </button>
            ))}
          </div>
        </div>
        {period === 'custom' && (
          <div className="field-row">
            <label className="field">
              <span className="field-label">Desde</span>
              <input className="input" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Hasta</span>
              <input className="input" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </label>
          </div>
        )}
        <GoalTargetField
          seconds={hours * 3600 + mins * 60}
          period={period}
          startDate={startDate}
          endDate={endDate}
          tz={settings.timezone}
          onChange={(secs) => {
            setHours(Math.floor(secs / 3600))
            setMins(Math.round((secs % 3600) / 60))
          }}
        />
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
            <option value="task">Una tarea</option>
            <option value="tag">Una etiqueta</option>
          </select>
        </label>
        {scopeType !== 'all' && (
          <label className="field">
            <span className="field-label">Elemento</span>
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
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Sheet>
  )
}
