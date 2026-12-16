import { useEffect, useMemo, useState } from 'react'
import { haptic } from '../../lib/haptics'
import { useLookup, type Lookup } from '../../lib/lookup'
import { deleteGoal, refreshProgress, saveGoal, useApp } from '../../lib/store'
import { fmtDateKey, fmtDuration, todayKey } from '../../lib/time'
import type { DurationFormat, Goal, GoalInput, GoalPeriod, GoalProgress, GoalScope, PacingStatus } from '../../lib/types'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { CwSelect } from '../../components/CwSelect'
import { dirtyAttr } from '../../components/dirty'
import { GoalTargetField } from '../../components/dials/GoalTargetField'
import { useCompact } from '../deck/useMedia'
import { GoalFocusChip } from './GoalFocusChip'
import './goalFocus.css'
import './GoalsCraft.css'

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
  return (
    <div className={`ring ring--${size}`} data-tone={PACING[status].tone}>
      <RingMeter ratio={ratio} stroke={size === 'xxl' ? 18 : 20} />
      <div className="ring-center">{children}</div>
    </div>
  )
}

function RingMeter({ ratio, stroke }: { ratio: number; stroke: number }) {
  const px = 208
  const r = (px - stroke) / 2
  const c = 2 * Math.PI * r
  const fill = Math.min(1, Math.max(0, ratio))
  return (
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
  const [detailId, setDetailId] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const df = app.settings.duration_format

  useEffect(() => {
    void refreshProgress()
  }, [app.dataVersion])

  const active = app.goals.filter((g) => !g.archived && !g.deleted_at)
  const archived = app.goals.filter((g) => g.archived && !g.deleted_at)
  const detail = active.find((g) => g.id === detailId) ?? null
  const metCount = active.filter((g) => app.progress[g.id]?.pacing_status === 'met').length
  const create = () => setEditing('new')
  const addButton = (
    <button type="button" className="cw-button goals-add" data-tone={compact ? 'tonal' : undefined} onClick={create}>
      <Icon name="add" size={20} /> Meta
    </button>
  )

  return (
    <div className="page goals">
      <header className="page-head">
        <div>
          <h1 className="page-title">Metas</h1>
          <p className="page-sub">Metas de tiempo por día, semana o mes. Zona {app.settings.timezone}.</p>
        </div>
        {!compact && active.length > 0 && addButton}
      </header>

      {active.length === 0 ? (
        <EmptyState
          icon="flag"
          title="Aún no tienes metas"
          body="Define cuántas horas quieres dedicar y ChronoWeave te dirá si vas en ritmo."
          action={
            <button type="button" className="cw-button" onClick={create}>
              <Icon name="add" size={20} /> Crear meta
            </button>
          }
        />
      ) : (
        <section className="goals-list" aria-labelledby="goals-list-title">
          <div className="goals-bar">
            <h2 id="goals-list-title" className="goals-count">
              Vigentes <span className="cw-metric">{active.length}</span>
              <span className="goals-count-met">
                · <span className="cw-metric">{metCount}</span> {metCount === 1 ? 'cumplida' : 'cumplidas'}
              </span>
            </h2>
            {compact && addButton}
          </div>
          <ul className="goal-rows">
            {active.map((g, i) => (
              <GoalRow key={g.id} lead={i === 0} g={g} p={app.progress[g.id]} lk={lk} df={df} onOpen={() => setDetailId(g.id)} />
            ))}
          </ul>
        </section>
      )}

      {archived.length > 0 && (
        <section className="archived">
          <button type="button" className="text-btn" aria-expanded={showArchived} onClick={() => setShowArchived((v) => !v)}>
            <Icon name={showArchived ? 'expand_less' : 'expand_more'} size={20} /> Archivadas ({archived.length})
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
                  <button
                    type="button"
                    className="text-btn text-btn--danger"
                    onClick={() => {
                      haptic.warning()
                      void deleteGoal(g.id)
                    }}
                  >
                    Eliminar
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <Sheet open={!!detail} onClose={() => setDetailId(null)} title="Detalle de la meta" className="goal-detail">
        {detail && (
          <GoalHero
            g={detail}
            p={app.progress[detail.id]}
            lk={lk}
            df={df}
            onEdit={() => {
              setDetailId(null)
              setEditing(detail)
            }}
          />
        )}
      </Sheet>
      <GoalForm editing={editing} onClose={() => setEditing(null)} lk={lk} />
    </div>
  )
}

/**
 * A goal as a card: realizado / objetivo, remaining or explicit excess, status with icon and
 * progress capped at 100 %. The first one leads the page on sage, with a ring instead of the
 * 8px track. The focus chip is a sibling of the button, inside the same card.
 */
function GoalRow({ g, p, lk, df, lead, onOpen }: { g: Goal; p?: GoalProgress; lk: Lookup; df: DurationFormat; lead: boolean; onOpen: () => void }) {
  const over = p ? p.actual_seconds - p.target_seconds : 0
  const pct = p ? Math.round(p.progress_ratio * 100) : 0
  const meter = p && {
    'data-tone': PACING[p.pacing_status].tone,
    role: 'progressbar',
    'aria-label': `Progreso de ${g.name}`,
    'aria-valuemin': 0,
    'aria-valuemax': 100,
    'aria-valuenow': Math.min(100, pct),
    'aria-valuetext': `${pct} %`,
  }
  return (
    <li className="goal-item" data-lead={lead ? 'true' : undefined}>
      <button type="button" className="goal-row" onClick={onOpen} aria-label={`${g.name}. Abrir detalle`}>
        {lead && p && (
          <span className="ring goal-lead-ring" {...meter}>
            <RingMeter ratio={p.progress_ratio} stroke={20} />
            <span className="goal-lead-pct cw-timer">{pct}%</span>
          </span>
        )}
        <span className="goal-row-body">
          <span className="goal-row-top">
            <span className="goal-row-name">{g.name}</span>
            {p && <PacingPill status={p.pacing_status} />}
          </span>
          <span className="goal-row-scope">
            {PERIOD_LABEL[g.period]} · {scopeLabel(g.scope, lk)}
          </span>
          {p ? (
            <>
              {!lead && (
                <span className="track goal-row-track" {...meter}>
                  <span style={{ width: `${Math.min(100, p.progress_ratio * 100)}%` }} />
                </span>
              )}
              <span className="goal-row-numbers">
                <span className="goal-row-figure">
                  <span className="cw-timer goal-row-actual">{fmtDuration(p.actual_seconds * 1000, df)}</span>
                  <span className="muted"> / {fmtDuration(p.target_seconds * 1000, df)}</span>
                </span>
                <span className="goal-row-left cw-metric" data-over={over > 0 ? 'true' : undefined}>
                  {over > 0 ? `+${fmtDuration(over * 1000, df)} sobre la meta (${pct} %)` : `Faltan ${fmtDuration(p.remaining_seconds * 1000, df)}`}
                </span>
              </span>
            </>
          ) : (
            <span className="muted">Calculando progreso…</span>
          )}
        </span>
        <Icon name="chevron_right" size={20} className="goal-row-chevron" />
      </button>
      <GoalFocusChip goal={g} progress={p} />
    </li>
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
        <GoalFocusChip goal={g} progress={p} variant="hero" />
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
    const fail = (msg: string) => {
      haptic.error()
      setError(msg)
    }
    if (!name.trim()) return fail('Ponle un nombre a la meta.')
    if (target <= 0) return fail('La meta debe ser mayor que cero.')
    if (scopeType !== 'all' && !scopeId) return fail('Elige a qué se aplica la meta.')
    if (period === 'custom' && endDate < startDate) return fail('La fecha final no puede ser anterior a la inicial.')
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
      haptic.confirm()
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
      title={g ? 'Editar meta' : 'Nueva meta'}
      footer={
        <>
          {g && (
            <>
              <button
                type="button"
                className="cw-button btn-danger"
                onClick={() => {
                  haptic.warning()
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
        <CwSelect<GoalScope['type']>
          id="goal-form-scope"
          className="field"
          label="Se aplica a"
          value={scopeType}
          onChange={(v) => {
            setScopeType(v)
            setScopeId('')
          }}
          options={[
            { value: 'all', label: 'Todo el tiempo registrado' },
            { value: 'project', label: 'Un proyecto' },
            { value: 'task', label: 'Una tarea' },
            { value: 'tag', label: 'Una etiqueta' },
          ]}
        />
        {scopeType !== 'all' && (
          <CwSelect
            key={scopeType}
            id="goal-form-scope-id"
            className="field"
            label="Elemento"
            value={scopeId}
            onChange={setScopeId}
            searchable={options.length > 12}
            options={[{ value: '', label: 'Elige…' }, ...options.map((o) => ({ value: o.id, label: o.name }))]}
          />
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
