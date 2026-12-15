import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { useLookup, type Lookup } from '../../lib/lookup'
import { storage } from '../../lib/storage'
import { entriesBetween, loadEntries, useApp, useNow } from '../../lib/store'
import { elapsedMs, entryEnd, segmentIntervals } from '../../lib/timer'
import {
  addDays,
  endOfDay,
  fmtDayMonth,
  fmtDuration,
  fmtLongDay,
  fmtMonth,
  fmtTime,
  fmtWeekdayShort,
  parseKey,
  startOfDay,
  todayKey,
  weekStartKey,
} from '../../lib/time'
import type { DurationFormat, TimeEntry } from '../../lib/types'
import { swatchVar } from '../../lib/colors'
import { openEditor } from '../../components/EntryEditor'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { ProjectLabel, ProjectMark } from '../../components/ProjectMark'
import { Sheet } from '../../components/Sheet'
import { useCompact } from '../deck/useMedia'
import { WeekGrid } from './WeekGrid'

type Mode = 'week' | 'split' | 'list' | 'timesheet'
const MODES: Array<{ id: Mode; label: string; icon: string }> = [
  { id: 'week', label: 'Semana', icon: 'calendar_view_week' },
  { id: 'split', label: 'Plan y real', icon: 'view_column_2' },
  { id: 'list', label: 'Lista', icon: 'view_agenda' },
  { id: 'timesheet', label: 'Hoja de horas', icon: 'table_view' },
]
const ZOOMS = [48, 64, 80] as const
const DAY_COUNTS = [3, 5, 7] as const
type DayCount = (typeof DAY_COUNTS)[number]

// Date survives mode switches and navigation within the session.
let anchorMemory: string | null = null

function rangeLabel(first: string, last: string): string {
  if (first === last) return fmtDayMonth(first)
  const a = parseKey(first)
  const b = parseKey(last)
  return a.m === b.m && a.y === b.y ? `${a.d}–${fmtDayMonth(last)}` : `${fmtDayMonth(first)} – ${fmtDayMonth(last)}`
}

export function Calendar() {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const compact = useCompact()
  const tz = app.settings.timezone
  const today = todayKey(tz)
  const now = useNow(30_000)
  const defaultMode: Mode = app.settings.default_view === 'calendar' ? 'week' : app.settings.default_view
  const [mode, setModeState] = useState<Mode>(() => storage.getUi<Mode>('cal.mode', defaultMode))
  const [daysShown, setDaysShownState] = useState<DayCount>(() => {
    const v = storage.getUi<number>('cal.days', app.settings.days_shown)
    return (DAY_COUNTS as readonly number[]).includes(v) ? (v as DayCount) : 7
  })
  const [zoom, setZoomState] = useState<number>(() => storage.getUi<number>('cal.zoom', ZOOMS.includes(app.settings.zoom as 64) ? app.settings.zoom : 64))
  const [anchor, setAnchor] = useState(() => anchorMemory ?? today)
  const [viewOpen, setViewOpen] = useState(false)
  anchorMemory = anchor

  const setMode = (m: Mode) => {
    setModeState(m)
    storage.setUi('cal.mode', m)
  }
  const setDaysShown = (n: DayCount) => {
    setDaysShownState(n)
    storage.setUi('cal.days', n)
  }
  const setZoom = (z: number) => {
    setZoomState(z)
    storage.setUi('cal.zoom', z)
  }

  const weekStart = weekStartKey(anchor, app.settings.week_start)
  const firstDay = daysShown === 3 ? anchor : daysShown === 5 && app.settings.week_start === 0 ? addDays(weekStart, 1) : weekStart
  const step = daysShown === 3 ? 3 : 7
  const days = useMemo(() => Array.from({ length: daysShown }, (_, i) => addDays(firstDay, i)), [firstDay, daysShown])
  const from = startOfDay(days[0], tz)
  const to = endOfDay(days[days.length - 1], tz)

  useEffect(() => {
    void loadEntries(from, to)
  }, [from, to, app.dataVersion])

  // Closing the view sheet when the window grows: the same controls are inline there.
  useEffect(() => {
    if (!compact) setViewOpen(false)
  }, [compact])

  const entries = useMemo(() => entriesBetween(app, from, to), [app, from, to])

  const onTabsKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = MODES.findIndex((m) => m.id === mode)
    let next = idx
    if (e.key === 'ArrowRight') next = (idx + 1) % MODES.length
    else if (e.key === 'ArrowLeft') next = (idx - 1 + MODES.length) % MODES.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = MODES.length - 1
    else return
    e.preventDefault()
    setMode(MODES[next].id)
    requestAnimationFrame(() => document.getElementById(`cal-tab-${MODES[next].id}`)?.focus())
  }

  const loggedTotal = entries
    .filter((e) => e.kind === 'logged')
    .reduce((acc, e) => acc + segmentIntervals(e, now).reduce((a, [s, en]) => a + Math.max(0, Math.min(en, to) - Math.max(s, from)), 0), 0)

  const newEntry = () => openEditor({ draft: { start: Date.now() - 3_600_000, end: Date.now(), kind: 'logged' } })
  const modeInfo = MODES.find((m) => m.id === mode) ?? MODES[0]
  const grid = mode === 'week' || mode === 'split'
  const label = rangeLabel(days[0], days[days.length - 1])
  const stepLabel = step === 3 ? 'días' : 'semana'

  const nav = (
    <div className="cal-nav">
      <button type="button" className="icon-btn" aria-label={step === 3 ? 'Tres días anteriores' : 'Semana anterior'} onClick={() => setAnchor(addDays(anchor, -step))}>
        <Icon name="chevron_left" />
      </button>
      <button type="button" className="cw-button cal-today" data-tone="tonal" onClick={() => setAnchor(today)} disabled={days.includes(today)}>
        Hoy
      </button>
      <button type="button" className="icon-btn" aria-label={step === 3 ? 'Tres días siguientes' : 'Semana siguiente'} onClick={() => setAnchor(addDays(anchor, step))}>
        <Icon name="chevron_right" />
      </button>
      <p className="cal-range" aria-live="polite">
        <span className="sr-only">Mostrando {stepLabel}: </span>
        {label}
      </p>
    </div>
  )

  const dateInput = (id: string) => (
    <label className="field cal-goto" htmlFor={id}>
      <span className={compact ? 'field-label' : 'sr-only'}>Ir a fecha</span>
      <input id={id} className="input input--date" type="date" value={anchor} onChange={(e) => e.target.value && setAnchor(e.target.value)} />
    </label>
  )

  const daysGroup = (
    <div className="cw-segments cw-segments--sm" role="group" aria-label="Días visibles">
      {DAY_COUNTS.map((n) => (
        <button key={n} type="button" aria-pressed={daysShown === n} onClick={() => setDaysShown(n)}>
          {daysShown === n && <Icon name="check" size={18} />}
          {n} días
        </button>
      ))}
    </div>
  )

  const zoomGroup = (
    <div className="cw-segments cw-segments--sm" role="group" aria-label="Escala por hora">
      {ZOOMS.map((z) => (
        <button key={z} type="button" aria-pressed={zoom === z} aria-label={`${z} píxeles por hora`} onClick={() => setZoom(z)}>
          {zoom === z ? <Icon name="check" size={18} /> : <Icon name={z === 48 ? 'zoom_out' : z === 80 ? 'zoom_in' : 'search'} size={18} />}
          {z}
        </button>
      ))}
    </div>
  )

  return (
    <div className="page page--wide calendar has-fab" data-mode={mode}>
      <header className="page-head">
        <div>
          <h1 className="page-title">Calendario</h1>
          <p className="page-sub">
            {fmtMonth(days[0])} · {fmtDayMonth(days[0])} – {fmtDayMonth(days[days.length - 1])} ·{' '}
            <strong className="cw-metric">{fmtDuration(loggedTotal, app.settings.duration_format)}</strong> registradas
          </p>
        </div>
        {!compact && (
          <button type="button" className="cw-button" onClick={newEntry}>
            <Icon name="add" size={20} /> Nuevo registro
          </button>
        )}
      </header>

      {compact ? (
        <div className="cal-toolbar cal-toolbar--compact">
          <div className="cal-toolbar-row">
            {nav}
            <button type="button" className="cw-button cal-view-btn" data-tone="tonal" aria-haspopup="dialog" onClick={() => setViewOpen(true)}>
              <Icon name="tune" size={20} />
              {grid ? 'Vista' : modeInfo.label}
            </button>
          </div>
          <div className="cw-segments cal-mode-switch" role="group" aria-label="Modo del calendario">
            {MODES.slice(0, 2).map((m) => (
              <button key={m.id} type="button" aria-pressed={mode === m.id} onClick={() => setMode(m.id)}>
                <Icon name={mode === m.id ? 'check' : m.icon} size={18} />
                {m.label}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="cal-toolbar">
          {nav}
          {dateInput('cal-date')}
          <div className="cw-segments cal-tabs" role="tablist" aria-label="Vista del calendario" onKeyDown={onTabsKey}>
            {MODES.map((m) => (
              <button
                key={m.id}
                id={`cal-tab-${m.id}`}
                type="button"
                role="tab"
                aria-selected={mode === m.id}
                aria-controls="cal-panel"
                tabIndex={mode === m.id ? 0 : -1}
                onClick={() => setMode(m.id)}
              >
                <Icon name={m.icon} size={20} filled={mode === m.id} />
                <span>{m.label}</span>
              </button>
            ))}
          </div>
          <div className="cal-opts">
            {daysGroup}
            {grid && zoomGroup}
          </div>
        </div>
      )}

      <div
        id="cal-panel"
        role={compact ? 'region' : 'tabpanel'}
        aria-label={compact ? modeInfo.label : undefined}
        aria-labelledby={compact ? undefined : `cal-tab-${mode}`}
        className="cal-panel"
      >
        {grid && (
          <>
            <WeekGrid
              days={days}
              split={mode === 'split'}
              entries={entries}
              pxPerHour={zoom}
              tz={tz}
              timeFormat={app.settings.time_format}
              lk={lk}
              now={now}
              today={today}
              plannedProjectColor={app.settings.planned_project_color}
              compact={compact}
            />
            <details className="cal-help">
              <summary>
                <Icon name="keyboard" size={18} /> Gestos y teclado
              </summary>
              <p className="muted">
                Arrastra para mover, tira de los bordes para cambiar la duración (pasos de 15 min). Con teclado: Espacio toma el bloque, flechas lo mueven,
                Mayús+flechas cambian el fin, Intro confirma, Escape cancela. Toca un hueco para crear.
              </p>
            </details>
          </>
        )}
        {mode === 'list' && <ListView days={days} entries={entries} lk={lk} />}
        {mode === 'timesheet' && <Timesheet days={days} entries={entries} lk={lk} durationFormat={app.settings.duration_format} />}
      </div>

      {compact && (
        <>
          <button type="button" className="cw-fab" onClick={newEntry}>
            <Icon name="add" size={24} />
            <span>Registrar</span>
          </button>
          <Sheet
            open={viewOpen}
            onClose={() => setViewOpen(false)}
            title="Vista"
            footer={
              <button type="button" className="cw-button" onClick={() => setViewOpen(false)}>
                Listo
              </button>
            }
          >
            <div className="cal-view-sheet">
              <div className="field">
                <span className="field-label" id="cal-view-mode">
                  Mostrar
                </span>
                <div className="pick-group" role="group" aria-labelledby="cal-view-mode">
                  {MODES.map((m) => (
                    <button key={m.id} type="button" className="pick-row" aria-pressed={mode === m.id} onClick={() => setMode(m.id)}>
                      <Icon name={m.icon} size={20} filled={mode === m.id} />
                      {m.label}
                      {mode === m.id && <Icon name="check" size={20} className="pick-check" />}
                    </button>
                  ))}
                </div>
              </div>
              <div className="field">
                <span className="field-label">Días</span>
                {daysGroup}
              </div>
              {grid && (
                <div className="field">
                  <span className="field-label">Escala</span>
                  {zoomGroup}
                </div>
              )}
              {dateInput('cal-date-sheet')}
            </div>
          </Sheet>
        </>
      )}
    </div>
  )
}

function ListView({ days, entries, lk }: { days: string[]; entries: TimeEntry[]; lk: Lookup }) {
  const { settings } = useApp()
  const tz = settings.timezone
  const byDay = days.map((d) => {
    const f = startOfDay(d, tz)
    const t = endOfDay(d, tz)
    return { d, list: entries.filter((e) => Date.parse(e.start_time) < t && entryEnd(e) > f).sort((a, b) => a.start_time.localeCompare(b.start_time)) }
  })
  if (!entries.length) return <EmptyState icon="event_busy" title="Semana sin registros" body="Crea un registro o inicia un temporizador." />
  return (
    <div className="agenda">
      {byDay.map(({ d, list }) => (
        <section key={d} className="agenda-day">
          <h3 className="agenda-day-title">{fmtLongDay(d)}</h3>
          {list.length === 0 ? (
            <p className="muted">Sin registros</p>
          ) : (
            <ul className="entry-rows">
              {list.map((e) => (
                <li key={e.id} className="entry-row" data-kind={e.kind}>
                  <span className="entry-stripe" data-kind={e.kind} style={{ ['--ink' as string]: swatchVar(lk.swatch(e.project_id)) }} aria-hidden="true" />
                  <span className="entry-row-time">
                    <time>{fmtTime(Date.parse(e.start_time), tz, settings.time_format)}</time>–
                    <time>{e.end_time ? fmtTime(Date.parse(e.end_time), tz, settings.time_format) : 'ahora'}</time>
                  </span>
                  <button type="button" className="entry-row-main" onClick={() => openEditor({ entryId: e.id })}>
                    <span className="entry-row-title">
                      <Icon name={e.kind === 'planned' ? 'event' : e.state === 'completed' ? 'check' : 'timer'} size={18} />
                      {e.description || 'Sin descripción'}
                    </span>
                    <ProjectLabel swatch={lk.swatch(e.project_id)} name={lk.projectName(e.project_id)} task={lk.taskName(e.task_id)} />
                  </button>
                  <span className="entry-row-dur cw-metric">{fmtDuration(elapsedMs(e), settings.duration_format)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  )
}

function Timesheet({ days, entries, lk, durationFormat }: { days: string[]; entries: TimeEntry[]; lk: Lookup; durationFormat: DurationFormat }) {
  const { settings } = useApp()
  const tz = settings.timezone
  const now = Date.now()
  const rows = new Map<string, { project: string | null; task: string | null; cells: number[] }>()
  const plannedCells = days.map(() => 0)
  for (const e of entries) {
    const key = `${e.project_id ?? ''}|${e.task_id ?? ''}`
    days.forEach((d, i) => {
      const f = startOfDay(d, tz)
      const t = endOfDay(d, tz)
      const ms = segmentIntervals(e, now).reduce((acc, [a, b]) => acc + Math.max(0, Math.min(b, t) - Math.max(a, f)), 0)
      if (!ms) return
      if (e.kind === 'planned') {
        plannedCells[i] += ms
        return
      }
      const row = rows.get(key) ?? { project: e.project_id ?? null, task: e.task_id ?? null, cells: days.map(() => 0) }
      row.cells[i] += ms
      rows.set(key, row)
    })
  }
  const list = [...rows.values()].sort((a, b) => lk.projectName(a.project).localeCompare(lk.projectName(b.project), 'es'))
  const colTotals = days.map((_, i) => list.reduce((acc, r) => acc + r.cells[i], 0))
  const grand = colTotals.reduce((a, b) => a + b, 0)
  const f = (ms: number) => (ms ? fmtDuration(ms, durationFormat) : '—')

  return (
    <div className="table-scroll">
      <table className="data-table timesheet">
        <caption className="sr-only">Hoja de horas: totales registrados por proyecto y tarea; los planificados no suman.</caption>
        <thead>
          <tr>
            <th scope="col" className="sticky-col">
              Proyecto · tarea
            </th>
            {days.map((d) => (
              <th key={d} scope="col">
                {fmtWeekdayShort(d)} {parseKey(d).d}
              </th>
            ))}
            <th scope="col">Total</th>
          </tr>
        </thead>
        <tbody>
          {list.length === 0 && (
            <tr>
              <td colSpan={days.length + 2} className="muted">
                Sin tiempo registrado esta semana.
              </td>
            </tr>
          )}
          {list.map((r) => (
            <tr key={`${r.project}|${r.task}`}>
              <th scope="row" className="sticky-col">
                <span className="project-label">
                  <ProjectMark swatch={lk.swatch(r.project)} />
                  <span>
                    {lk.projectName(r.project)}
                    {r.task && <span className="muted"> · {lk.taskName(r.task)}</span>}
                  </span>
                </span>
              </th>
              {r.cells.map((c, i) => (
                <td key={i} className="cw-metric">
                  {f(c)}
                </td>
              ))}
              <td className="cw-metric strong">{f(r.cells.reduce((a, b) => a + b, 0))}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" className="sticky-col">
              Total registrado
            </th>
            {colTotals.map((c, i) => (
              <td key={i} className="cw-metric strong">
                {f(c)}
              </td>
            ))}
            <td className="cw-metric strong">{f(grand)}</td>
          </tr>
          <tr className="planned-row">
            <th scope="row" className="sticky-col">
              <Icon name="event" size={16} /> Planificado (no suma)
            </th>
            {plannedCells.map((c, i) => (
              <td key={i} className="cw-metric">
                {f(c)}
              </td>
            ))}
            <td className="cw-metric">{f(plannedCells.reduce((a, b) => a + b, 0))}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}
