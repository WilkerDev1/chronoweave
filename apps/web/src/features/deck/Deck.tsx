import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import '../../styles/views.css'
import { api } from '../../lib/api'
import { useLookup, type Lookup } from '../../lib/lookup'
import { createEntry, entriesBetween, loadEntries, pauseTimer, resumeTimer, startTimer, stopTimer, useApp, useNow } from '../../lib/store'
import { elapsedMs, segmentIntervals, unionMs } from '../../lib/timer'
import { endOfDay, fmtClock, fmtDuration, fmtTime, fromLocalInput, startOfDay, todayKey, toLocalInput } from '../../lib/time'
import type { QuickActivity, TimeEntry } from '../../lib/types'
import { swatchKey, swatchVar } from '../../lib/colors'
import { AssignPicker, type Assignment } from '../../components/AssignPicker'
import { openEditor } from '../../components/EntryEditor'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { ProjectLabel } from '../../components/ProjectMark'
import { Sheet } from '../../components/Sheet'
import { dirtyAttr } from '../../components/dirty'
import { TimeRangeField } from '../../components/dials/TimeRangeField'
import { validateRange } from '../../components/dials/dialMath'
import { clearFocusIntention, FOCUS_PRESETS, focusRemaining, setFocusIntention, useFocusIntentions, type FocusIntention } from './focus'
import { useCompact } from './useMedia'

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

export function Deck({ onManage }: { onManage: () => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const compact = useCompact()
  const now = useNow(1000, app.timers.length > 0)
  const tz = app.settings.timezone
  const today = todayKey(tz)
  const dayFrom = startOfDay(today, tz)
  const dayTo = endOfDay(today, tz)
  const draft = useQuickDraft(tz)
  const [composerOpen, setComposerOpen] = useState(false)
  const focus = useFocusIntentions()

  useEffect(() => {
    void loadEntries(dayFrom, dayTo)
  }, [dayFrom, dayTo, app.dataVersion])

  // The sheet only exists on compact widths; widening the window moves the same draft inline.
  useEffect(() => {
    if (!compact) setComposerOpen(false)
  }, [compact])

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

  return (
    <div className="page deck has-fab">
      <header className="page-head deck-head">
        <div>
          <h1 className="page-title">Temporizadores</h1>
          <p className="page-sub">
            Hoy llevas <strong className="cw-metric">{fmtDuration(todayTotal, df)}</strong> de tiempo único registrado.
          </p>
        </div>
      </header>

      {!compact && <QuickStart draft={draft} variant="inline" />}

      <section className="deck-active" aria-labelledby="active-title">
        <div className="deck-summary" data-multi={timers.length > 1 ? 'true' : undefined}>
          <h2 id="active-title" className="deck-summary-count">
            Activos <span className="count-badge cw-metric">{timers.length}</span>
          </h2>
          {timers.length > 0 && (
            <dl className="deck-summary-totals">
              <div className="deck-total">
                <dt>Tiempo único</dt>
                <dd className="cw-timer">{fmtClock(unique)}</dd>
              </div>
              {timers.length > 1 && (
                <div className="deck-total deck-total--sum">
                  <dt>Suma</dt>
                  <dd className="cw-timer">{fmtClock(sum)}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
        {timers.length === 0 ? (
          <EmptyState
            icon="timer"
            title="No hay nada en marcha"
            body={compact ? 'Pulsa Iniciar o toca una actividad fijada.' : 'Escribe qué vas a hacer y pulsa Iniciar, o toca una actividad fijada.'}
          />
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

      <QuickGrid lk={lk} activities={app.catalog.quick_activities} timers={timers} onManage={onManage} />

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
          <ul className="today-rows">
            {todayDone.map((e) => (
              <li key={e.id} className="today-row">
                <span className="today-stripe" style={{ background: swatchVar(lk.swatch(e.project_id)) }} aria-hidden="true" />
                <button type="button" className="today-main" onClick={() => openEditor({ entryId: e.id })}>
                  <span className="today-title">{e.description || 'Sin descripción'}</span>
                  <ProjectLabel swatch={lk.swatch(e.project_id)} name={lk.projectName(e.project_id)} task={lk.taskName(e.task_id)} />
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
                  onClick={async () => {
                    const id = await startTimer({ description: e.description, project_id: e.project_id, task_id: e.task_id, tag_ids: e.tag_ids })
                    if (id) focusTimerRow(id)
                  }}
                >
                  <Icon name="replay" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {compact && (
        <>
          <button type="button" className="cw-fab deck-fab" onClick={() => setComposerOpen(true)} aria-haspopup="dialog">
            <Icon name="play_arrow" filled size={24} />
            <span>Iniciar</span>
          </button>
          <Sheet
            open={composerOpen}
            onClose={() => setComposerOpen(false)}
            title="Iniciar actividad"
            className="deck-composer-sheet"
            footer={<QuickSubmit draft={draft} formId="quickstart-sheet" />}
          >
            <QuickStart draft={draft} variant="sheet" formId="quickstart-sheet" onDone={() => setComposerOpen(false)} />
          </Sheet>
        </>
      )}
    </div>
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
          <button type="button" className="timer-main" onClick={() => openEditor({ entryId: t.id })}>
            <span className="timer-name">{name}</span>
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
                onClick={() => void pauseTimer(t.id)}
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
                onClick={() => void resumeTimer(t.id)}
              >
                <Icon name="play_arrow" filled size={24} />
              </button>
            )}
            <button
              type="button"
              className="cw-button timer-act timer-act--stop"
              aria-label={`Detener ${name}`}
              title="Detener"
              disabled={busy[`stop:${t.id}`]}
              onClick={() => {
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
      reset()
      onDone?.()
      return
    }
    const id = await startTimer({ description: description.trim(), ...assign, exclusive })
    if (!id) return
    if (focusMins > 0) setFocusIntention(id, focusMins)
    reset()
    onDone?.()
    // In the sheet, wait for it to close and hand focus back before moving it to the new card.
    focusTimerRow(id, variant === 'sheet' ? 80 : 0)
  }

  const descField = (
    <label className="field quickstart-desc">
      <span className={variant === 'sheet' ? 'field-label' : 'sr-only'}>Descripción</span>
      <input
        className="input input--lg"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="¿Qué vas a hacer?"
        list={`${formId}-descriptions`}
        autoComplete="off"
      />
      <datalist id={`${formId}-descriptions`}>
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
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
                  onClick={async () => {
                    if (active) return focusTimerRow(active.id)
                    const id = await startTimer({
                      quick_activity_id: a.id,
                      description: a.description || a.name,
                      project_id: a.project_id,
                      task_id: a.task_id,
                      tag_ids: a.tag_ids,
                    })
                    if (id) focusTimerRow(id)
                  }}
                >
                  <span className="quick-head">
                    <span className="quick-icon" style={{ color: swatchVar(key) }}>
                      <Icon name={a.icon || 'bolt'} filled size={22} />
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
