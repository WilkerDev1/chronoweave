import { useEffect, useRef, useState } from 'react'
import { haptic } from '../../lib/haptics'
import { useLookup, type Lookup } from '../../lib/lookup'
import { useNavIntent } from '../../lib/navigation'
import { describeScope, scopeIdentity } from '../../lib/scope'
import { deleteGoal, refreshProgress, saveGoal, useApp } from '../../lib/store'
import { fmtDateKey, fmtDuration } from '../../lib/time'
import type { DurationFormat, Goal, GoalFilter, GoalPeriod, GoalProgress, PacingStatus } from '../../lib/types'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { GoalFormSheet } from '../../components/GoalFormSheet'
import { ScopeBadge } from '../../components/GoalScopePicker'
import { swatchVar } from '../../lib/colors'
import { useCompact } from '../deck/useMedia'
import { usePomodoroConfig } from '../deck/pomodoroState'
import { GoalFocusChip } from './GoalFocusChip'
import { goalActiveTimer, openGoalPomodoro, showTimerInDeck, startGoalTimer, useLiveGoalProgress, viewGoalInJournal, viewGoalInReports } from './goalActions'
import './goalFocus.css'
import './GoalsCraft.css'

const PERIOD_LABEL: Record<GoalPeriod, string> = { daily: 'Diario', weekly: 'Semanal', monthly: 'Mensual', custom: 'Por fechas' }
/** How long a goal reached through «ver meta» stays highlighted. */
const HIGHLIGHT_MS = 2400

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
  const [createFilter, setCreateFilter] = useState<GoalFilter | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const [highlight, setHighlight] = useState<string | null>(null)
  const df = app.settings.duration_format

  useEffect(() => {
    void refreshProgress()
  }, [app.dataVersion])

  const active = app.goals.filter((g) => !g.archived && !g.deleted_at)
  const archived = app.goals.filter((g) => g.archived && !g.deleted_at)
  const live = useLiveGoalProgress(active)
  const detail = active.find((g) => g.id === detailId) ?? null
  const metCount = active.filter((g) => live[g.id]?.pacing_status === 'met').length
  const create = (filter: GoalFilter | null = null) => {
    setCreateFilter(filter)
    setEditing('new')
  }

  // «Crear meta desde…» and «Ver meta» from other screens.
  useNavIntent('goals', (intent) => {
    if (intent.createFilter) {
      setDetailId(null)
      create(intent.createFilter)
    }
    if (intent.highlightGoalId) setHighlight(intent.highlightGoalId)
  })
  useEffect(() => {
    if (!highlight) return
    const frame = requestAnimationFrame(() => {
      const el = document.getElementById(`goal-${highlight}`)
      el?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
      el?.querySelector<HTMLElement>('.goal-row')?.focus({ preventScroll: true })
    })
    const h = setTimeout(() => setHighlight(null), HIGHLIGHT_MS)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(h)
    }
  }, [highlight])
  const addButton = (
    <button type="button" className="cw-button goals-add" data-tone={compact ? 'tonal' : undefined} onClick={() => create()}>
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
            <button type="button" className="cw-button" onClick={() => create()}>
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
              <GoalRow key={g.id} lead={i === 0} g={g} p={live[g.id]} lk={lk} df={df} highlighted={highlight === g.id} onOpen={() => setDetailId(g.id)} />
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
                  <button type="button" className="text-btn" onClick={() => void saveGoal(g.id, { archived: false })}>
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
            p={live[detail.id]}
            lk={lk}
            df={df}
            onEdit={() => {
              setDetailId(null)
              setEditing(detail)
            }}
          />
        )}
      </Sheet>
      <GoalFormSheet open={!!editing} goal={editing && editing !== 'new' ? editing : null} initialFilter={createFilter} onClose={() => setEditing(null)} />
    </div>
  )
}

/**
 * A goal as a card: realizado / objetivo, remaining or explicit excess, status with icon and
 * progress capped at 100 %. The first one leads the page on sage, with a ring instead of the
 * 8px track. The focus chip is a sibling of the button, inside the same card.
 */
function GoalRow({ g, p, lk, df, lead, highlighted, onOpen }: { g: Goal; p?: GoalProgress; lk: Lookup; df: DurationFormat; lead: boolean; highlighted: boolean; onOpen: () => void }) {
  const desc = describeScope(g, lk)
  const identity = scopeIdentity(g, lk)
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
    <li
      id={`goal-${g.id}`}
      className="goal-item cw-goal-card"
      data-lead={lead ? 'true' : undefined}
      data-highlight={highlighted ? 'true' : undefined}
      style={identity.color ? { ['--goal-ink' as string]: swatchVar(identity.swatch) } : undefined}
    >
      <button type="button" className="goal-row" onClick={onOpen} aria-label={`${g.name}. ${desc.aria}. Abrir detalle`}>
        {lead && p && (
          <span className="ring goal-lead-ring" {...meter}>
            <RingMeter ratio={p.progress_ratio} stroke={20} />
            <span className="goal-lead-pct cw-timer">{pct}%</span>
          </span>
        )}
        <span className="goal-row-body">
          <span className="goal-row-top">
            <span className="goal-row-name">
              <ScopeBadge identity={identity} size={20} />
              {g.name}
            </span>
            {p && <PacingPill status={p.pacing_status} />}
          </span>
          <span className="goal-row-scope">
            {PERIOD_LABEL[g.period]} · {desc.short}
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
      <GoalActions g={g} p={p} />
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
        <p className="muted goal-hero-scope">
          <ScopeBadge identity={scopeIdentity(g, lk)} size={18} /> {describeScope(g, lk).label}
        </p>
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
        <GoalActions g={g} p={p} variant="hero" />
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

/**
 * Direct actions of a goal: ▶ start a timer that counts toward it (or go to the one
 * already counting), prepare a Pomodoro block, and open Reportes / Bitácora on its
 * scope and current period.
 */
function GoalActions({ g, p, variant = 'row' }: { g: Goal; p?: GoalProgress; variant?: 'row' | 'hero' }) {
  const app = useApp()
  const config = usePomodoroConfig()
  const running = goalActiveTimer(g, app.timers)
  const busy = useRef(false)
  const start = async () => {
    if (busy.current) return
    busy.current = true
    try {
      await startGoalTimer(g)
    } finally {
      busy.current = false
    }
  }
  return (
    <div className="cw-goal-actions" data-variant={variant} role="group" aria-label={`Acciones de ${g.name}`}>
      {running ? (
        <button type="button" className="cw-goal-act" data-primary="true" data-live="true" onClick={() => showTimerInDeck(running.id)}>
          <span className="live-dot" aria-hidden="true" />
          <span>{running.state === 'running' ? 'En marcha' : 'En pausa'}</span>
        </button>
      ) : (
        <button type="button" className="cw-goal-act" data-primary="true" aria-label={`Iniciar temporizador para ${g.name}`} onClick={() => void start()}>
          <Icon name="play_arrow" size={20} filled />
          <span>Iniciar</span>
        </button>
      )}
      <button type="button" className="cw-goal-act" aria-label={`Pomodoro para ${g.name}`} onClick={() => openGoalPomodoro(g, config, p)}>
        <Icon name="avg_pace" size={20} />
        <span>Pomodoro</span>
      </button>
      <button type="button" className="cw-goal-act" data-quiet="true" aria-label={`Ver ${g.name} en Reportes`} onClick={() => viewGoalInReports(g, p)}>
        <Icon name="bar_chart" size={20} />
        <span>Reportes</span>
      </button>
      <button type="button" className="cw-goal-act" data-quiet="true" aria-label={`Ver ${g.name} en Bitácora`} onClick={() => viewGoalInJournal(g, p)}>
        <Icon name="history_edu" size={20} />
        <span>Bitácora</span>
      </button>
    </div>
  )
}
