import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import '../../styles/views.css'
import '../../styles/express.css'
import { haptic } from '../../lib/haptics'
import { storage } from '../../lib/storage'
import { api } from '../../lib/api'
import { useLookup, type Lookup } from '../../lib/lookup'
import { startTimerGuarded } from '../../lib/singleTimer'
import { createEntry, entriesBetween, loadEntries, pauseTimer, resumeTimer, startTimer, stopTimer, useApp, useNow } from '../../lib/store'
import { elapsedMs, segmentIntervals, unionMs } from '../../lib/timer'
import { endOfDay, fmtClock, fmtDuration, fmtTime, fromLocalInput, startOfDay, todayKey, toLocalInput } from '../../lib/time'
import type { Goal, GoalProgress, QuickActivity, TimeEntry } from '../../lib/types'
import { swatchKey, swatchVar } from '../../lib/colors'
import { AssignPicker, type Assignment } from '../../components/AssignPicker'
import { openEditor } from '../../components/EntryEditor'
import { Icon } from '../../components/Icon'
import { CwCombobox } from '../../components/CwCombobox'
import { ActivityMark, markFor } from '../../components/ActivityMark'
import { ProjectLabel } from '../../components/ProjectMark'
import { dirtyAttr } from '../../components/dirty'
import { onTablistKey } from '../../components/tabs'
import { TimeRangeField } from '../../components/dials/TimeRangeField'
import { validateRange } from '../../components/dials/dialMath'
import { clearFocusIntention, FOCUS_PRESETS, focusRemaining, setFocusIntention, useFocusIntentions, type FocusIntention } from './focus'
import { useCompact, useDesktop } from './useMedia'
import { openActiveTimer, selectTimer } from './ActiveTimerSheet'
import { PomodoroPanel } from './Pomodoro'
import { useNavIntent } from '../../lib/navigation'
import { describeScope, scopeIdentity } from '../../lib/scope'
import { ScopeBadge } from '../../components/GoalScopePicker'
import { goalActiveTimer, openGoalInGoals, showTimerInDeck, startGoalTimer, useLiveGoalProgress } from '../goals/goalActions'

/**
 * Scrolls to a timer row, focuses it and highlights it briefly (no animation loop:
 * a static ring that CSS fades out). Retries while the list renders after a tab
 * switch or a fresh start; a tmp-* id is followed to its row by start time.
 */
export function flashTimerRow(id: string, tries = 30) {
  const find = () => document.getElementById(`timer-${id}`)
  const attempt = (left: number) => {
    const el = find()
    if (!el) {
      if (left > 0) setTimeout(() => attempt(left - 1), 60)
      return
    }
    el.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    el.focus({ preventScroll: true })
    el.setAttribute('data-flash', 'true')
    setTimeout(() => el.removeAttribute('data-flash'), 1800)
  }
  requestAnimationFrame(() => attempt(tries))
}

export function focusTimerRow(id: string, delay = 0) {
  const run = () =>
    requestAnimationFrame(() => {
      const el = document.getElementById(`timer-${id}`)
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      el?.focus({ preventScroll: true })
    })
  if (delay) setTimeout(run, delay)
  else run()
}

// ---------------------------------------------------------------------------
// QuickStart draft: lifted so the inline form (expanded) and the sheet
// (compact) share one draft. Rotating or resizing never loses what was typed.
// ---------------------------------------------------------------------------

type Modality = 'live' | 'logged' | 'planned'

interface QuickDraft {
  description: string
  setDescription: Dispatch<SetStateAction<string>>
  assign: Assignment
  setAssign: Dispatch<SetStateAction<Assignment>>
  modality: Modality
  setModality: (m: Modality) => void
  exclusive: boolean
  setExclusive: Dispatch<SetStateAction<boolean>>
  focusMins: number
  setFocusMins: Dispatch<SetStateAction<number>>
  start: string
  setStart: Dispatch<SetStateAction<string>>
  end: string
  setEnd: Dispatch<SetStateAction<string>>
  error: string | null
  setError: Dispatch<SetStateAction<string | null>>
}

const QUARTER = 15 * 60_000

function useQuickDraft(tz: string): QuickDraft {
  const [description, setDescription] = useState('')
  const [assign, setAssign] = useState<Assignment>({ project_id: null, task_id: null, tag_ids: [] })
  const [modality, setModalityState] = useState<Modality>('live')
  const [exclusive, setExclusive] = useState(false)
  const [focusMins, setFocusMins] = useState(0)
  const [start, setStart] = useState(() => toLocalInput(Date.now() - 3_600_000, tz))
  const [end, setEnd] = useState(() => toLocalInput(Date.now(), tz))
  const [error, setError] = useState<string | null>(null)

  const setModality = (m: Modality) => {
    setError(null)
    setModalityState(m)
    const now = Date.now()
    // Sensible default ranges per modality; only replaced while they would be invalid for it.
    if (m === 'planned' && fromLocalInput(start, tz) < now) {
      const s = Math.ceil(now / QUARTER) * QUARTER
      setStart(toLocalInput(s, tz))
      setEnd(toLocalInput(s + 3_600_000, tz))
    } else if (m === 'logged' && fromLocalInput(end, tz) > now) {
      setStart(toLocalInput(now - 3_600_000, tz))
      setEnd(toLocalInput(now, tz))
    }
  }

  return { description, setDescription, assign, setAssign, modality, setModality, exclusive, setExclusive, focusMins, setFocusMins, start, setStart, end, setEnd, error, setError }
}

// ---------------------------------------------------------------------------

export type DeckTab = 'list' | 'pomodoro'
const TABS: readonly DeckTab[] = ['list', 'pomodoro']
const TAB_LABEL: Record<DeckTab, string> = { list: 'Lista', pomodoro: 'Pomodoro' }

/** The sub-tab shown last (persisted); the shell reads it to place the Express bar. */
export const storedDeckTab = (): DeckTab => (storage.getUi<string>('deck.tab', 'list') === 'pomodoro' ? 'pomodoro' : 'list')

/**
 * Timers: «Lista | Pomodoro». On phones the Express bar (App) owns starting; the
 * list stays light: pinned summary and one compact row per active timer, then
 * Metas (n/m), Favoritos and Hoy, omitting empty groups. Wider windows keep the
 * inline quick-start form.
 */
export function Deck({ onManage, onGoals, onTab }: { onManage: () => void; onGoals?: () => void; onTab?: (tab: DeckTab) => void }) {
  const [tab, setTabState] = useState<DeckTab>(storedDeckTab)
  const rootRef = useRef<HTMLDivElement>(null)
  const scrolls = useRef<Record<DeckTab, number>>({ list: 0, pomodoro: 0 })
  const restore = useRef(false)
  const uid = 'deck-tab'

  // Before paint, so the Express bar never flashes under the Pomodoro tab.
  useLayoutEffect(() => onTab?.(tab), [tab, onTab])

  const setTab = (next: DeckTab) => {
    if (next === tab) return
    // Remember where each tab was scrolled; restore it on return.
    const main = rootRef.current?.closest<HTMLElement>('.shell-main')
    if (main) scrolls.current[tab] = main.scrollTop
    restore.current = true
    setTabState(next)
    storage.setUi('deck.tab', next === 'list' ? null : next)
    haptic.light()
  }

  // «Ver en Temporizadores» / «Iniciar meta» from other screens: tab and timer to show.
  useNavIntent('deck', (intent) => {
    if (intent.tab) setTab(intent.tab === 'pomodoro' ? 'pomodoro' : 'list')
    if (intent.focusTimerId) {
      selectTimer(intent.focusTimerId)
      if (intent.tab !== 'pomodoro') {
        if (tab !== 'list' && !intent.tab) setTab('list')
        flashTimerRow(intent.focusTimerId)
      }
    }
  })

  // «+N» in the Express bar asks for every active timer: switch back to Lista.
  useEffect(() => {
    const onShow = () => setTab('list')
    // The command palette's «Pomodoro» / «Iniciar Pomodoro».
    const onPomodoro = () => setTab('pomodoro')
    window.addEventListener('cw-deck-show-list', onShow)
    window.addEventListener('cw-deck-show-pomodoro', onPomodoro)
    return () => {
      window.removeEventListener('cw-deck-show-list', onShow)
      window.removeEventListener('cw-deck-show-pomodoro', onPomodoro)
    }
  })

  useLayoutEffect(() => {
    if (!restore.current) return
    restore.current = false
    const main = rootRef.current?.closest<HTMLElement>('.shell-main')
    if (main) main.scrollTop = scrolls.current[tab]
  }, [tab])

  return (
    <div ref={rootRef} className="page deck cw-deck" data-tab={tab}>
      <header className="page-head deck-head">
        <div>
          <h1 className="page-title">Temporizadores</h1>
        </div>
      </header>

      <div
        className="cw-deck-tabs"
        role="tablist"
        aria-label="Modo de Timers"
        style={{ ['--tab-index' as string]: TABS.indexOf(tab) }}
        onKeyDown={(e) => onTablistKey(e, TABS, tab, setTab)}
      >
        <span className="cw-deck-tabs__indicator" aria-hidden="true" />
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            id={`${uid}-${t}`}
            aria-selected={tab === t}
            aria-controls={`${uid}-panel-${t}`}
            tabIndex={tab === t ? 0 : -1}
            onClick={() => setTab(t)}
          >
            <Icon name={t === 'list' ? 'view_agenda' : 'avg_pace'} size={20} filled={tab === t} />
            {TAB_LABEL[t]}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`${uid}-panel-${tab}`} aria-labelledby={`${uid}-${tab}`} className="cw-deck-panel">
        {tab === 'list' ? <ListTab onManage={onManage} onGoals={onGoals} /> : <PomodoroPanel />}
      </div>
    </div>
  )
}

function ListTab({ onManage, onGoals }: { onManage: () => void; onGoals?: () => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const compact = useCompact()
  const desktop = useDesktop()
  const now = useNow(1000, app.timers.length > 0)
  const tz = app.settings.timezone
  const today = todayKey(tz)
  const dayFrom = startOfDay(today, tz)
  const dayTo = endOfDay(today, tz)
  const draft = useQuickDraft(tz)
  const focus = useFocusIntentions()

  useEffect(() => {
    void loadEntries(dayFrom, dayTo)
  }, [dayFrom, dayTo, app.dataVersion])

  // Stable start order.
  const timers = useMemo(() => [...app.timers].sort((a, b) => a.start_time.localeCompare(b.start_time) || a.id.localeCompare(b.id)), [app.timers])
  const running = timers.filter((t) => t.state === 'running').length
  const sum = timers.reduce((acc, t) => acc + elapsedMs(t, now), 0)
  const unique = unionMs(timers.flatMap((t) => segmentIntervals(t, now)))

  const todayDone = entriesBetween(app, dayFrom, dayTo)
    .filter((e) => e.state === 'completed' && e.kind === 'logged')
    .sort((a, b) => b.start_time.localeCompare(a.start_time))
  const todayTotal = unionMs(
    entriesBetween(app, dayFrom, dayTo)
      .filter((e) => e.kind === 'logged')
      .flatMap((e) => segmentIntervals(e, now))
      .map(([a, b]) => [Math.max(a, dayFrom), Math.min(b, dayTo)] as [number, number]),
  )
  const df = app.settings.duration_format
  const quick = app.catalog.quick_activities.filter((a) => !a.archived)
  const empty = timers.length === 0 && todayDone.length === 0

  return (
    <>
      {!compact && !desktop && <QuickStart draft={draft} variant="inline" />}

      {timers.length > 0 ? (
        <section className="deck-active cw-deck-active" aria-labelledby="active-title">
          <div className="cw-deck-pin" data-multi={timers.length > 1 ? 'true' : undefined}>
            <h2 id="active-title" className="cw-deck-pin__title">
              Activos <span className="cw-metric">{timers.length}</span>
            </h2>
            <dl className="cw-deck-pin__totals">
              <div>
                <dt>Único</dt>
                <dd className="cw-timer">{fmtClock(unique)}</dd>
              </div>
              {timers.length > 1 && (
                <div data-kind="sum">
                  <dt>Suma</dt>
                  <dd className="cw-timer">{fmtClock(sum)}</dd>
                </div>
              )}
            </dl>
          </div>
          {compact ? (
            <ul className="cw-trows" aria-live="off">
              {timers.map((t) => (
                <TimerRow key={t.id} t={t} lk={lk} now={now} busy={app.busy} focus={focus[t.id]} />
              ))}
            </ul>
          ) : (
            <ul className="timer-list" aria-live="off">
              {timers.map((t) => (
                <TimerCard key={t.id} t={t} lk={lk} now={now} busy={app.busy} focus={focus[t.id]} />
              ))}
            </ul>
          )}
          <p className="sr-only" aria-live="polite">
            {running} en marcha, {timers.length - running} en pausa
          </p>
        </section>
      ) : (
        empty && (
          <p className="cw-deck-empty">
            <span className="cw-deck-empty__go" aria-hidden="true">
              <Icon name="play_arrow" filled size={20} />
            </span>
            {compact ? 'Empieza con ▶ en la barra inferior: cuenta desde el primer toque.' : 'Empieza con Iniciar: cuenta desde el primer toque.'}
          </p>
        )
      )}

      <GoalsStrip goals={app.goals} progress={app.progress} lk={lk} df={df} onGoals={onGoals} />

      {(quick.length > 0 || !compact) && <QuickGrid lk={lk} activities={app.catalog.quick_activities} timers={timers} onManage={onManage} />}

      {(todayDone.length > 0 || !compact) && (
        <section aria-labelledby="today-title" className="deck-today">
          <div className="section-head">
            <h2 id="today-title" className="section-title">
              Hoy
            </h2>
            <span className="deck-today-total muted">
              <span className="cw-metric">{fmtDuration(todayTotal, df)}</span> tiempo único
            </span>
          </div>
          {todayDone.length === 0 ? (
            <p className="muted">Los registros que detengas hoy aparecerán aquí.</p>
          ) : (
            <TodayGroups entries={todayDone} lk={lk} />
          )}
        </section>
      )}
    </>
  )
}

/** Quick activity → project mark, only when one of them has an icon (rows already carry a color stripe). */
function EntryMark({ lk, src, size = 18 }: { lk: Lookup; src: { quick_activity_id?: string | null; project_id?: string | null }; size?: number }) {
  const m = markFor(lk, src)
  return m.icon ? <ActivityMark icon={m.icon} color={m.color} size={size} className="cw-inline-mark" /> : null
}

/** Hoy, grouped by project in order of the most recent entry of each group. */
function TodayGroups({ entries, lk }: { entries: TimeEntry[]; lk: Lookup }) {
  const app = useApp()
  const tz = app.settings.timezone
  const df = app.settings.duration_format
  const groups = useMemo(() => {
    const map = new Map<string, TimeEntry[]>()
    for (const e of entries) {
      const k = e.project_id ?? ''
      const list = map.get(k)
      if (list) list.push(e)
      else map.set(k, [e])
    }
    return [...map.entries()]
  }, [entries])
  return (
    <div className="cw-today-groups">
      {groups.map(([pid, list]) => (
        <section key={pid || 'none'} className="cw-today-group" aria-label={lk.projectName(pid || null)}>
          <h3 className="cw-today-group__head">
            <ProjectLabel swatch={lk.swatch(pid || null)} name={lk.projectName(pid || null)} />
            <span className="cw-metric">{fmtDuration(list.reduce((a, e) => a + elapsedMs(e), 0), df)}</span>
          </h3>
          <ul className="today-rows">
            {list.map((e) => (
              <li key={e.id} className="today-row">
                <span className="today-stripe" style={{ background: swatchVar(lk.swatch(e.project_id)) }} aria-hidden="true" />
                <button type="button" className="today-main" onClick={() => openEditor({ entryId: e.id })}>
                  <span className="today-title">
                    <EntryMark lk={lk} src={e} />
                    {e.description || 'Sin descripción'}
                  </span>
                  {lk.taskName(e.task_id) && <span className="muted small">{lk.taskName(e.task_id)}</span>}
                </button>
                <span className="today-meta">
                  <span className="today-range">
                    <time>{fmtTime(Date.parse(e.start_time), tz, app.settings.time_format)}</time>–
                    <time>{e.end_time ? fmtTime(Date.parse(e.end_time), tz, app.settings.time_format) : ''}</time>
                  </span>
                  <span className="today-dur cw-metric">{fmtDuration(elapsedMs(e), df)}</span>
                  {e._pending && <span className="pending-badge">Pendiente</span>}
                </span>
                <button
                  type="button"
                  className="icon-btn today-repeat"
                  aria-label={`Continuar ${e.description || 'registro'}`}
                  title="Continuar"
                  onClick={() =>
                    void startTimerGuarded({ description: e.description, project_id: e.project_id, task_id: e.task_id, tag_ids: e.tag_ids, quick_activity_id: e.quick_activity_id ?? null }, (id) => {
                      selectTimer(id)
                      focusTimerRow(id)
                    })
                  }
                >
                  <Icon name="replay" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

/**
 * «Metas (cumplidas/vigentes)», collapsible, remembered; hidden without goals. Progress
 * ticks live while a compatible timer runs. Tapping a goal starts a timer that counts
 * toward it (or shows the one already counting); the flag opens it in Metas.
 */
function GoalsStrip({ goals, lk, df, onGoals }: { goals: Goal[]; progress?: Record<string, GoalProgress>; lk: Lookup; df: ReturnType<typeof useApp>['settings']['duration_format']; onGoals?: () => void }) {
  const app = useApp()
  const [open, setOpen] = useState(() => storage.getUi<boolean>('deck.goals.open', false) === true)
  // The user's calendar day (account time zone), not UTC: late evening in the Americas is
  // already «tomorrow» in UTC and would hide a goal ending today.
  const todayLocal = todayKey(app.settings.timezone)
  const live = useMemo(() => goals.filter((g) => !g.archived && !g.deleted_at && !(g.end_date && g.end_date.slice(0, 10) < todayLocal)), [goals, todayLocal])
  const progress = useLiveGoalProgress(live)
  if (!live.length) return null
  const met = live.filter((g) => {
    const p = progress[g.id]
    return p && (p.pacing_status === 'met' || p.progress_ratio >= 1)
  }).length
  const toggle = () => {
    const next = !open
    setOpen(next)
    storage.setUi('deck.goals.open', next || null)
    haptic.light()
  }
  return (
    <section className="cw-goals-strip" aria-labelledby="deck-goals-title">
      <h2 id="deck-goals-title" className="cw-goals-strip__head">
        <button type="button" aria-expanded={open} aria-controls="deck-goals-body" onClick={toggle}>
          <Icon name="flag" size={20} filled={met === live.length} />
          <span>
            Metas{' '}
            <span className="cw-metric">
              ({met}/{live.length})
            </span>
          </span>
          <span className="sr-only">
            : {met} cumplidas de {live.length}
          </span>
          <Icon name={open ? 'expand_less' : 'expand_more'} size={20} className="cw-goals-strip__chev" />
        </button>
      </h2>
      <div id="deck-goals-body" hidden={!open}>
        {open && (
          <>
            <ul className="cw-goals-strip__list">
              {live.map((g) => {
                const p = progress[g.id]
                const ratio = p ? Math.min(1, Math.max(0, p.progress_ratio)) : 0
                const done = p ? p.actual_seconds * 1000 : 0
                const isMet = !!p && (p.pacing_status === 'met' || p.progress_ratio >= 1)
                const desc = describeScope(g, lk)
                const identity = scopeIdentity(g, lk)
                const name = g.name || desc.short
                const running = goalActiveTimer(g, app.timers)
                return (
                  <li
                    key={g.id}
                    className="cw-goal-row cw-goal-row--w5"
                    data-met={isMet ? 'true' : undefined}
                    data-live={running?.state === 'running' ? 'true' : undefined}
                    style={identity.color ? { ['--goal-ink' as string]: swatchVar(identity.swatch) } : undefined}
                  >
                    <button
                      type="button"
                      className="cw-goal-row__main"
                      aria-label={running ? `${name}: ${running.state === 'running' ? 'en marcha' : 'en pausa'}. Ver temporizador` : `${name}. ${desc.aria}. Iniciar temporizador`}
                      onClick={() => (running ? showTimerInDeck(running.id) : void startGoalTimer(g, { navigate: true }))}
                    >
                      <span className="cw-goal-row__name">
                        <ScopeBadge identity={identity} size={18} />
                        <span className="cw-goal-row__title">{name}</span>
                        {isMet && <Icon name="check_circle" size={16} filled label="Cumplida" />}
                      </span>
                      <span className="cw-goal-row__val cw-metric">
                        {fmtDuration(done, df)} / {fmtDuration(g.target_seconds * 1000, df)}
                      </span>
                      <span className="cw-goal-row__scope">{desc.compact}</span>
                      <span className="cw-goal-row__go" aria-hidden="true">
                        {running ? <span className="live-dot" /> : <Icon name="play_arrow" size={18} filled />}
                      </span>
                      <span
                        className="cw-goal-row__track"
                        role="progressbar"
                        aria-label={`Progreso de ${name}`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(ratio * 100)}
                      >
                        <span style={{ inlineSize: `${ratio * 100}%` }} />
                      </span>
                    </button>
                    <button type="button" className="icon-btn cw-goal-row__open" aria-label={`Abrir ${name} en Metas`} title="Ver meta" onClick={() => openGoalInGoals(g)}>
                      <Icon name="chevron_right" size={20} />
                    </button>
                  </li>
                )
              })}
            </ul>
            {onGoals && (
              <button type="button" className="text-btn" onClick={onGoals}>
                <Icon name="arrow_forward" size={18} /> Ver Metas
              </button>
            )}
          </>
        )}
      </div>
    </section>
  )
}

/** Compact one-row card: tap opens the quick-edit sheet; Pause/Resume and Stop stay separate. */
function TimerRow({ t, lk, now, busy, focus }: { t: TimeEntry; lk: Lookup; now: number; busy: Record<string, boolean>; focus?: FocusIntention }) {
  const isRunning = t.state === 'running'
  const swatch = lk.swatch(t.project_id)
  const name = t.description || lk.quick(t.quick_activity_id)?.name || 'Sin descripción'
  const elapsed = elapsedMs(t, now)
  const remaining = focus ? focusRemaining(focus, elapsed) : 0
  return (
    <li className="cw-trow" data-state={t.state} id={`timer-${t.id}`} tabIndex={-1} aria-label={`${name}, ${isRunning ? 'en marcha' : 'en pausa'}`}>
      <span className="cw-trow__stripe" style={{ background: swatchVar(swatch) }} aria-hidden="true" />
      <button type="button" className="cw-trow__main" onClick={() => openActiveTimer(t.id)} aria-haspopup="dialog">
        <span className="cw-trow__name">
          <EntryMark lk={lk} src={t} />
          {name}
        </span>
        <span className="cw-trow__meta">
          {isRunning ? <span className="live-dot" aria-hidden="true" /> : <span className="pause-bars" aria-hidden="true" />}
          <span className="cw-trow__state">{isRunning ? 'En marcha' : 'En pausa'}</span>
          <span className="cw-trow__project">· {lk.projectName(t.project_id)}</span>
          {focus && remaining > 0 && <span className="cw-trow__focus">· enfoque {Math.ceil(remaining / 60_000)} min</span>}
          {t._pending && <span className="pending-badge">Pendiente</span>}
        </span>
      </button>
      <span className="cw-timer cw-trow__clock">{fmtClock(elapsed)}</span>
      <span className="cw-trow__actions">
        {isRunning ? (
          <button
            type="button"
            className="cw-trow__btn"
            data-state="running"
            aria-label={`Pausar ${name}`}
            title="Pausar"
            disabled={busy[`pause:${t.id}`]}
            onClick={() => {
              haptic.light()
              void pauseTimer(t.id)
            }}
          >
            <Icon name="pause" filled size={22} />
          </button>
        ) : (
          <button
            type="button"
            className="cw-trow__btn"
            data-state="paused"
            aria-label={`Reanudar ${name}`}
            title="Reanudar"
            disabled={busy[`resume:${t.id}`]}
            onClick={() => {
              haptic.confirm()
              void resumeTimer(t.id)
            }}
          >
            <Icon name="resume" filled size={22} />
          </button>
        )}
        <button
          type="button"
          className="cw-trow__btn"
          data-kind="stop"
          aria-label={`Detener ${name}`}
          title="Detener"
          disabled={busy[`stop:${t.id}`]}
          onClick={() => {
            haptic.confirm()
            clearFocusIntention(t.id)
            void stopTimer(t.id)
          }}
        >
          <Icon name="stop" filled size={22} />
        </button>
      </span>
    </li>
  )
}

// ---------------------------------------------------------------------------

function TimerCard({ t, lk, now, busy, focus }: { t: TimeEntry; lk: Lookup; now: number; busy: Record<string, boolean>; focus?: FocusIntention }) {
  const runningState = t.state === 'running'
  const swatch = lk.swatch(t.project_id)
  const name = t.description || lk.quick(t.quick_activity_id)?.name || 'Sin descripción'
  const elapsed = elapsedMs(t, now)
  const remaining = focus ? focusRemaining(focus, elapsed) : 0
  return (
    <li className="timer-card" data-state={t.state} id={`timer-${t.id}`} tabIndex={-1} aria-label={`${name}, ${runningState ? 'en marcha' : 'en pausa'}`}>
      <span className="timer-stripe" style={{ background: swatchVar(swatch) }} aria-hidden="true" />
      <div className="timer-body">
        <div className="timer-top">
          <button type="button" className="timer-main" onClick={() => openActiveTimer(t.id)} aria-haspopup="dialog">
            <span className="timer-name">
              <EntryMark lk={lk} src={t} size={20} />
              {name}
            </span>
            <ProjectLabel swatch={swatch} name={lk.projectName(t.project_id)} task={lk.taskName(t.task_id)} />
          </button>
          <span className="timer-state">
            {runningState ? <span className="live-dot" aria-hidden="true" /> : <span className="pause-bars" aria-hidden="true" />}
            {runningState ? 'En marcha' : 'En pausa'}
            {t._pending && <span className="pending-badge">Pendiente</span>}
          </span>
        </div>
        <div className="timer-bottom">
          <div className="timer-readout">
            <span className="cw-timer timer-clock">{fmtClock(elapsed)}</span>
            {focus && (
              <span className="timer-focus" data-done={remaining <= 0 ? 'true' : undefined}>
                <Icon name={remaining <= 0 ? 'check_circle' : 'center_focus_strong'} size={16} filled={remaining <= 0} />
                {remaining <= 0 ? (
                  <>Bloque de {focus.minutes} min cumplido</>
                ) : (
                  <>
                    Enfoque {focus.minutes} min · quedan <span className="cw-timer">{fmtClock(remaining + 999)}</span>
                  </>
                )}
              </span>
            )}
          </div>
          <div className="timer-actions">
            {runningState ? (
              <button
                type="button"
                className="cw-button timer-act"
                data-state="running"
                aria-label={`Pausar ${name}`}
                title="Pausar"
                disabled={busy[`pause:${t.id}`]}
                onClick={() => {
                  haptic.light()
                  void pauseTimer(t.id)
                }}
              >
                <Icon name="pause" filled size={24} />
              </button>
            ) : (
              <button
                type="button"
                className="cw-button timer-act timer-act--resume"
                data-state="paused"
                aria-label={`Reanudar ${name}`}
                title="Reanudar"
                disabled={busy[`resume:${t.id}`]}
                onClick={() => {
                  haptic.confirm()
                  void resumeTimer(t.id)
                }}
              >
                <Icon name="resume" filled size={24} />
              </button>
            )}
            <button
              type="button"
              className="cw-button timer-act timer-act--stop"
              aria-label={`Detener ${name}`}
              title="Detener"
              disabled={busy[`stop:${t.id}`]}
              onClick={() => {
                haptic.confirm()
                clearFocusIntention(t.id)
                void stopTimer(t.id)
              }}
            >
              <Icon name="stop" filled size={24} />
            </button>
          </div>
        </div>
      </div>
    </li>
  )
}

// ---------------------------------------------------------------------------

const MODALITIES: Array<{ id: Modality; label: string; icon: string }> = [
  { id: 'live', label: 'En vivo', icon: 'timer' },
  { id: 'logged', label: 'Registro', icon: 'history' },
  { id: 'planned', label: 'Plan', icon: 'event' },
]

const submitLabel = (m: Modality) => (m === 'live' ? 'Iniciar' : m === 'logged' ? 'Registrar' : 'Planificar')
const submitIcon = (m: Modality) => (m === 'live' ? 'play_arrow' : m === 'logged' ? 'add' : 'event')

function QuickSubmit({ draft, formId, className }: { draft: QuickDraft; formId: string; className?: string }) {
  const { busy } = useApp()
  const starting = Object.keys(busy).some((k) => k.startsWith('start:'))
  return (
    <button type="submit" form={formId} className={`cw-button btn-start${className ? ' ' + className : ''}`} disabled={starting}>
      <Icon name={submitIcon(draft.modality)} filled size={24} />
      {submitLabel(draft.modality)}
    </button>
  )
}

function QuickStart({ draft, variant, formId = 'quickstart-inline', onDone }: { draft: QuickDraft; variant: 'inline' | 'sheet'; formId?: string; onDone?: () => void }) {
  const { settings } = useApp()
  const tz = settings.timezone
  const [suggestions, setSuggestions] = useState<string[]>([])
  const { description, setDescription, assign, setAssign, modality, setModality, exclusive, setExclusive, focusMins, setFocusMins, start, setStart, end, setEnd, error, setError } = draft
  const manual = modality !== 'live'
  const manualKind = modality === 'planned' ? 'planned' : 'logged'
  const rangeRef = useRef<HTMLDivElement>(null)
  const revealRange = useRef(false)

  // The draft outlives the sheet (it is lifted to Deck), so "dirty" means changed since
  // this form mounted, i.e. since the sheet opened.
  const draftState = { description, assign, modality, exclusive, focusMins, start, end }
  const [initial] = useState(() => draftState)

  // Choosing Registro or Plan mounts the interval field below the fold of the sheet:
  // bring it (both dial handles when it fits) into view once it has rendered.
  useEffect(() => {
    if (!manual || !revealRange.current) return
    revealRange.current = false
    const frame = requestAnimationFrame(() => {
      const field = rangeRef.current
      if (!field) return
      const port = field.closest<HTMLElement>('.sheet-body, .shell-main')
      const stage = field.querySelector<HTMLElement>('.cw-dial__stage')
      const target = port && stage && field.getBoundingClientRect().height > port.clientHeight ? stage : field
      const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
      target.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' })
    })
    return () => cancelAnimationFrame(frame)
  }, [manual, modality])

  useEffect(() => {
    if (description.trim().length < 2) return
    const h = setTimeout(() => api.descriptions(description.trim()).then((l) => setSuggestions(l.slice(0, 8)), () => undefined), 250)
    return () => clearTimeout(h)
  }, [description])

  const reset = () => {
    setDescription('')
    setError(null)
  }

  const submit = async () => {
    setError(null)
    if (manual) {
      // Same gate as the entry editor: skipped or invalid wall times never reach the store.
      const blocking = validateRange(start, end, tz).find((i) => i.level === 'error')
      if (blocking) {
        setError(blocking.message)
        return
      }
      const s = fromLocalInput(start, tz)
      const e = fromLocalInput(end, tz)
      if (!(e > s)) {
        setError('El fin debe ser posterior al inicio.')
        return
      }
      const created = await createEntry({ kind: manualKind, description: description.trim(), ...assign, start_time: new Date(s).toISOString(), end_time: new Date(e).toISOString() })
      if (!created) return
      haptic.confirm()
      reset()
      onDone?.()
      return
    }
    const id = await startTimer({ description: description.trim(), ...assign, exclusive })
    if (!id) return
    haptic.confirm()
    selectTimer(id)
    if (focusMins > 0) setFocusIntention(id, focusMins)
    reset()
    onDone?.()
    // In the sheet, wait for it to close and hand focus back before moving it to the new card.
    focusTimerRow(id, variant === 'sheet' ? 80 : 0)
  }

  const descField = (
    <label className="field quickstart-desc">
      <span className={variant === 'sheet' ? 'field-label' : 'sr-only'}>Descripción</span>
      <CwCombobox
        id={`${formId}-description`}
        className="input input--lg"
        value={description}
        onChange={setDescription}
        suggestions={suggestions}
        placeholder="¿Qué vas a hacer?"
      />
    </label>
  )

  return (
    <form
      id={formId}
      className={`quickstart quickstart--${variant}${variant === 'inline' ? ' cw-card' : ''}`}
      data-dirty={dirtyAttr(draftState, initial)}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      aria-label="Iniciar actividad"
    >
      <div className="quickstart-row">
        {descField}
        <div className="quickstart-assign">
          {variant === 'sheet' && <span className="field-label">Proyecto, tarea y etiquetas</span>}
          <AssignPicker value={assign} onChange={setAssign} compact />
        </div>
        {variant === 'inline' && <QuickSubmit draft={draft} formId={formId} />}
      </div>

      <div className="quickstart-modes">
        <div className="cw-segments quickstart-modality" role="group" aria-label="Modalidad">
          {MODALITIES.map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={modality === m.id}
              onClick={() => {
                if (m.id !== modality && m.id !== 'live') revealRange.current = true
                setModality(m.id)
              }}
            >
              <Icon name={modality === m.id ? 'check' : m.icon} size={18} />
              {m.label}
            </button>
          ))}
        </div>
        {!manual && settings.allow_multiple_timers && (
          <button type="button" className="cw-chip" aria-pressed={exclusive} onClick={() => setExclusive((x) => !x)}>
            {exclusive && <Icon name="check" size={18} />}
            Detener los demás
          </button>
        )}
        {!manual && !settings.allow_multiple_timers && <span className="muted small">Un solo temporizador a la vez (Ajustes)</span>}
      </div>

      {!manual && (
        <div className="field quickstart-focus">
          <span className="field-label" id={`${formId}-focus`}>
            Bloque de enfoque
          </span>
          <div className="focus-strip" role="group" aria-labelledby={`${formId}-focus`}>
            {FOCUS_PRESETS.map((m) => (
              <button key={m} type="button" aria-pressed={focusMins === m} onClick={() => setFocusMins(m)}>
                {focusMins === m && <Icon name="check" size={18} />}
                {m === 0 ? 'Libre' : `${m}m`}
              </button>
            ))}
          </div>
          {focusMins > 0 && (
            <p className="quickstart-hint muted small">Aviso único en esta app al cumplir {focusMins} min. No detiene el temporizador ni los demás.</p>
          )}
        </div>
      )}

      {manual && (
        <div ref={rangeRef} className="quickstart-range">
          <TimeRangeField
            start={start}
            end={end}
            tz={tz}
            kind={manualKind}
            timeFormat={settings.time_format}
            label={manualKind === 'planned' ? 'Intervalo planificado' : 'Intervalo registrado'}
            onChange={({ start: s, end: e }) => {
              setStart(s)
              setEnd(e)
            }}
          />
        </div>
      )}

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </form>
  )
}

// ---------------------------------------------------------------------------

function QuickGrid({ lk, activities, timers, onManage }: { lk: Lookup; activities: QuickActivity[]; timers: TimeEntry[]; onManage: () => void }) {
  const list = activities.filter((a) => !a.archived).sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'es'))
  return (
    <section aria-labelledby="quick-title" className="quick-section">
      <div className="section-head">
        <h2 id="quick-title" className="section-title">
          Favoritos
        </h2>
        <button type="button" className="text-btn" onClick={onManage}>
          <Icon name="tune" size={18} /> Gestionar
        </button>
      </div>
      {list.length === 0 ? (
        <p className="muted">Crea actividades rápidas para iniciarlas con un toque (también aparecen en Wear OS si las fijas al reloj).</p>
      ) : (
        <ul className="quick-grid">
          {list.map((a) => {
            const active = timers.find((t) => t.quick_activity_id === a.id)
            const key = swatchKey(a.color)
            const project = a.project_id ? lk.projectName(a.project_id) : 'Sin proyecto'
            return (
              <li key={a.id}>
                <button
                  type="button"
                  className="quick-tile"
                  data-state={active?.state}
                  title={a.name}
                  aria-label={`${a.name}, ${project}. ${active ? (active.state === 'running' ? 'En marcha: ir al temporizador' : 'En pausa: ir al temporizador') : 'Iniciar'}`}
                  onClick={() => {
                    if (active) {
                      haptic.light()
                      return focusTimerRow(active.id)
                    }
                    void startTimerGuarded(
                      {
                        quick_activity_id: a.id,
                        description: a.description || a.name,
                        project_id: a.project_id,
                        task_id: a.task_id,
                        tag_ids: a.tag_ids,
                      },
                      (id) => {
                        selectTimer(id)
                        focusTimerRow(id)
                      },
                    )
                  }}
                >
                  <span className="quick-head">
                    <span className="quick-icon" style={{ color: swatchVar(key) }}>
                      <ActivityMark icon={a.icon || 'bolt'} color={a.color} size={22} />
                    </span>
                    {a.pinned_to_wear && <Icon name="watch" size={16} className="quick-wear" label="Fijada en Wear OS" />}
                  </span>
                  <span className="quick-name">{a.name}</span>
                  <span className="quick-sub">{project}</span>
                  <span className="quick-status">
                    {active ? (
                      active.state === 'running' ? (
                        <>
                          <span className="live-dot" aria-hidden="true" /> En marcha
                        </>
                      ) : (
                        <>
                          <span className="pause-bars" aria-hidden="true" /> En pausa
                        </>
                      )
                    ) : (
                      <>
                        <Icon name="play_arrow" filled size={18} /> Iniciar
                      </>
                    )}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
