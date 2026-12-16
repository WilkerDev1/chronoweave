import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useLookup, type Lookup } from '../../lib/lookup'
import { haptic } from '../../lib/haptics'
import { storage } from '../../lib/storage'
import { startTimerGuarded } from '../../lib/singleTimer'
import { entriesBetween, findEntry, loadEntries, useApp, useNow } from '../../lib/store'
import { useNavIntent } from '../../lib/navigation'
import { elapsedMs, entryEnd, isActive, segmentIntervals, unionMs } from '../../lib/timer'
import {
  addDays,
  endOfDay,
  fmtDayMonth,
  fmtDuration,
  fmtLongDay,
  fmtTime,
  fmtWeekdayShort,
  pad,
  parseKey,
  startOfDay,
  todayKey,
  wallToUtc,
  WEEKDAY_NAMES,
  weekdayOfKey,
  weekStartKey,
} from '../../lib/time'
import type { DefaultView, DurationFormat, TimeEntry } from '../../lib/types'
import { swatchVar } from '../../lib/colors'
import { openEditor } from '../../components/EntryEditor'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { ActivityMark, markFor } from '../../components/ActivityMark'
import { ProjectLabel, ProjectMark } from '../../components/ProjectMark'
import { Sheet } from '../../components/Sheet'
import { useCompact, useMedia } from '../deck/useMedia'
import { WeekGrid } from './WeekGrid'
import { CalendarGoalsAside } from './CalendarGoalsAside'
import { DESKTOP_QUERY, GOALS_QUERY, goalsFit, isoWeek, relativeDay, relativeWeek } from './desktop'
import '../../styles/wave5-front-b.css'

const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/** How the range is drawn. «Plan y real» is an independent option of the grid. */
type ViewMode = 'grid' | 'list' | 'timesheet'
const VIEWS: Array<{ id: ViewMode; label: string; icon: string }> = [
  { id: 'grid', label: 'Calendario', icon: 'calendar_view_day' },
  { id: 'list', label: 'Lista', icon: 'view_agenda' },
  { id: 'timesheet', label: 'Parte de horas', icon: 'table_view' },
]
/** Range length: one day, three days or the configured week. */
type Span = 1 | 3 | 7
const SPANS: Array<{ id: Span; label: string }> = [
  { id: 1, label: 'Día' },
  { id: 3, label: '3 días' },
  { id: 7, label: 'Semana' },
]
const ZOOMS = [48, 64, 80] as const
/** Wide Agenda (≥960px): one row of presentations over the same view / span / split state. */
type DeskSeg = 'week' | 'day' | 'split' | 'list' | 'table'
const DESK_SEGS: Array<{ id: DeskSeg; label: string; icon: string }> = [
  { id: 'week', label: 'Semana', icon: 'view_week' },
  { id: 'day', label: 'Día', icon: 'calendar_view_day' },
  { id: 'split', label: 'Split', icon: 'view_column_2' },
  { id: 'list', label: 'Lista', icon: 'view_agenda' },
  { id: 'table', label: 'Tabla', icon: 'table_view' },
]
/** Weekday initials, Sunday first (Date#getUTCDay order). */
const WD_INITIAL = ['D', 'L', 'M', 'X', 'J', 'V', 'S']

// Date survives mode switches and navigation within the session.
let anchorMemory: string | null = null

function rangeLabel(first: string, last: string): string {
  if (first === last) return fmtDayMonth(first)
  const a = parseKey(first)
  const b = parseKey(last)
  return a.m === b.m && a.y === b.y ? `${a.d}–${fmtDayMonth(last)}` : `${fmtDayMonth(first)} – ${fmtDayMonth(last)}`
}

/** «Martes, 15 dic» */
const dayTitle = (key: string) => `${WEEKDAY_NAMES[weekdayOfKey(key)]}, ${fmtDayMonth(key)}`

/** h:mm:ss without a leading zero on the hours, expanding past 99 h. */
function fmtTotal(msValue: number): string {
  const s = Math.max(0, Math.floor(msValue / 1000))
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
}

function initialView(defaultView: DefaultView, desktop: boolean): { view: ViewMode; split: boolean } {
  // Older builds stored one combined mode (week | split | list | timesheet).
  const legacy = storage.getUi<string | null>('cal.mode', null)
  const view = storage.getUi<ViewMode | null>('cal.view', null)
  const split = storage.getUi<boolean | null>('cal.split', null)
  if (view && VIEWS.some((v) => v.id === view)) return { view, split: split ?? (!desktop && legacy === 'split') }
  const base = legacy ?? (defaultView === 'calendar' ? 'week' : defaultView)
  if (base === 'list' || base === 'timesheet') return { view: base, split: split ?? false }
  // Desktop opens in the clean 7-column «Semana» (all days fit beside «Metas»); «Split»
  // stays one click away and is remembered once chosen.
  return { view: 'grid', split: split ?? (!desktop && base === 'split') }
}

const isDesktopNow = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(DESKTOP_QUERY).matches

/** Unique logged time (overlaps counted once) inside [from, to). Ticks every second only while a clock runs. */
function RangeTotal({ entries, from, to, label }: { entries: TimeEntry[]; from: number; to: number; label: string }) {
  const logged = entries.filter((e) => e.kind === 'logged')
  const running = logged.some((e) => isActive(e) && e.state === 'running')
  const now = useNow(running ? 1000 : 60_000)
  const intervals: Array<[number, number]> = []
  for (const e of logged)
    for (const [a, b] of segmentIntervals(e, now)) {
      const s = Math.max(a, from)
      const en = Math.min(b, to)
      if (en > s) intervals.push([s, en])
    }
  const total = unionMs(intervals)
  return (
    <p className="cal-day-total">
      <span className="sr-only">{label}: </span>
      <span className="cw-timer cw-metric">
        {fmtTotal(total)}
      </span>
    </p>
  )
}

export function Calendar() {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const compact = useCompact()
  const desktop = useMedia(DESKTOP_QUERY)
  const goalsWide = useMedia(GOALS_QUERY)
  const tz = app.settings.timezone
  const weekStartSetting = app.settings.week_start
  const today = todayKey(tz)
  const now = useNow(30_000)

  const [{ view, split: splitWide }, setViewState] = useState(() => initialView(app.settings.default_view, isDesktopNow()))
  // Compact windows default to clean single-column timeline (Plan y real is 1 tap away in Vista).
  const [splitCompact, setSplitCompact] = useState<boolean>(() => storage.getUi<boolean>('cal.split.compact', false))
  const split = compact ? splitCompact : splitWide
  // Compact windows open in «Día» unless the person chose another range there; wide windows keep their own choice.
  const [spanCompact, setSpanCompact] = useState<Span | null>(() => storage.getUi<Span | null>('cal.span.compact', null))
  const [spanWide, setSpanWide] = useState<Span>(() => {
    const v = storage.getUi<number | null>('cal.span', null) ?? app.settings.days_shown
    return v === 1 || v === 3 ? v : 7
  })
  const span: Span = compact ? (spanCompact ?? 1) : spanWide
  const [zoom, setZoomState] = useState<number>(() => storage.getUi<number>('cal.zoom', ZOOMS.includes(app.settings.zoom as 64) ? app.settings.zoom : 64))
  const [anchor, setAnchorState] = useState(() => anchorMemory ?? today)
  const [viewOpen, setViewOpen] = useState(false)
  anchorMemory = anchor

  const setAnchor = (k: string) => {
    if (k === anchor) return
    setAnchorState(k)
    haptic.light()
  }
  // «Ver en Agenda» from Reportes, Metas or Bitácora: jump to the day (its week stays
  // around it) and open the record when one is named, loading its day first if needed.
  useNavIntent('calendar', (intent) => {
    const key = intent.dateKey && DATE_KEY_RE.test(intent.dateKey) ? intent.dateKey : null
    if (key) setAnchorState(key)
    const id = intent.editEntryId
    if (!id) return
    if (findEntry(id) || !key) {
      openEditor({ entryId: id })
      return
    }
    void loadEntries(startOfDay(key, tz), endOfDay(key, tz)).finally(() => openEditor({ entryId: id }))
  })
  const setView = (v: ViewMode) => {
    if (v === view) return
    setViewState({ view: v, split: splitWide })
    storage.setUi('cal.view', v)
    haptic.light()
  }
  const setSplit = (s: boolean) => {
    if (compact) {
      setSplitCompact(s)
      storage.setUi('cal.split.compact', s)
    } else {
      setViewState({ view, split: s })
      storage.setUi('cal.split', s)
    }
    haptic.light()
  }
  const setSpan = (n: Span) => {
    if (n === span) return
    if (compact) {
      setSpanCompact(n)
      storage.setUi('cal.span.compact', n)
    } else {
      setSpanWide(n)
      storage.setUi('cal.span', n)
    }
    haptic.light()
  }
  const setZoom = (z: number) => {
    setZoomState(z)
    storage.setUi('cal.zoom', z)
    haptic.light()
  }

  const weekStart = weekStartKey(anchor, weekStartSetting)
  const firstDay = span === 7 ? weekStart : anchor
  const days = useMemo(() => Array.from({ length: span }, (_, i) => addDays(firstDay, i)), [firstDay, span])
  const week = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart])
  // Continuously scrollable multi-week strip (5 weeks = 35 days centered on current week).
  const stripOrigin = useMemo(() => addDays(weekStart, -14), [weekStart])
  const stripDays = useMemo(() => Array.from({ length: 35 }, (_, i) => addDays(stripOrigin, i)), [stripOrigin])
  const stripScrollRef = useRef<HTMLDivElement>(null)
  const from = startOfDay(days[0], tz)
  const to = endOfDay(days[days.length - 1], tz)

  useEffect(() => {
    const el = stripScrollRef.current
    if (!el) return
    // Snap cleanly to the center week (page index 2 of 5) whenever anchor week changes.
    const targetLeft = el.clientWidth * 2
    if (Math.abs(el.scrollLeft - targetLeft) > 8) {
      el.scrollTo({ left: targetLeft, behavior: 'instant' as ScrollBehavior })
    }
  }, [weekStart])

  useEffect(() => {
    void loadEntries(from, to)
  }, [from, to, app.dataVersion])

  // Closing the view sheet when the window grows: the same controls are inline there.
  useEffect(() => {
    if (!compact) setViewOpen(false)
  }, [compact])

  const entries = useMemo(() => entriesBetween(app, from, to), [app, from, to])

  // Wide: «Total semanal» covers the whole week of the anchor whatever the span (plans never count).
  const weekFrom = startOfDay(week[0], tz)
  const weekTo = endOfDay(week[6], tz)
  const weekOutside = weekFrom < from || weekTo > to
  useEffect(() => {
    if (desktop && weekOutside) void loadEntries(weekFrom, weekTo)
  }, [desktop, weekOutside, weekFrom, weekTo, app.dataVersion])
  const weekEntries = useMemo(() => (desktop ? entriesBetween(app, weekFrom, weekTo) : []), [desktop, app, weekFrom, weekTo])

  // Metas beside the grid from 1180px, only while the axis and days keep ≥728px; the choice is remembered.
  const deskBodyRef = useRef<HTMLDivElement>(null)
  const [deskW, setDeskW] = useState(0)
  const [goalsOpen, setGoalsOpen] = useState<boolean>(() => storage.getUi<boolean>('cal.desk.goals', true))
  useLayoutEffect(() => {
    const el = deskBodyRef.current
    if (!desktop || !el) return
    const measure = () => setDeskW(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [desktop])
  const goalsRoom = desktop && goalsWide && goalsFit(deskW)
  const showGoals = goalsRoom && goalsOpen
  const toggleGoals = () => {
    const next = !goalsOpen
    setGoalsOpen(next)
    storage.setUi('cal.desk.goals', next)
    haptic.light()
  }

  const grid = view === 'grid'
  const viewInfo = VIEWS.find((v) => v.id === view) ?? VIEWS[0]
  const viewSummary = `${SPANS.find((s) => s.id === span)?.label ?? ''}${grid ? (split ? ' · Plan y real' : '') : ` · ${viewInfo.label}`}`
  const label = rangeLabel(days[0], days[days.length - 1])
  const weekLabel = rangeLabel(week[0], week[6])
  const shiftWeek = (dir: -1 | 1) => setAnchor(addDays(anchor, dir * 7))

  const deskSeg: DeskSeg = view === 'list' ? 'list' : view === 'timesheet' ? 'table' : split ? 'split' : span === 1 ? 'day' : 'week'
  const pickDeskSeg = (id: DeskSeg) => {
    if (id === deskSeg && !(id === 'week' && span !== 7)) return
    const nextView: ViewMode = id === 'list' ? 'list' : id === 'table' ? 'timesheet' : 'grid'
    const nextSplit = id === 'split' ? true : id === 'week' || id === 'day' ? false : splitWide
    setViewState({ view: nextView, split: nextSplit })
    storage.setUi('cal.view', nextView)
    storage.setUi('cal.split', nextSplit)
    const nextSpan: Span | null = id === 'week' ? 7 : id === 'day' ? 1 : null
    if (nextSpan && nextSpan !== spanWide) {
      setSpanWide(nextSpan)
      storage.setUi('cal.span', nextSpan)
    }
    haptic.light()
  }
  /** Arrows step by the span shown: a week, three days or a day. */
  const shiftDesk = (dir: -1 | 1) => setAnchor(addDays(anchor, dir * span))
  const todayWeekStart = weekStartKey(today, weekStartSetting)
  const deskLabel =
    span === 7
      ? `${relativeWeek(weekStart, todayWeekStart) ?? weekLabel} · S${isoWeek(addDays(weekStart, 3))}`
      : span === 1
        ? `${relativeDay(anchor, today) ?? dayTitle(anchor)} · S${isoWeek(anchor)}`
        : `${label} · S${isoWeek(anchor)}`
  const deskDates = span === 1 ? fmtLongDay(anchor) : `${rangeLabel(days[0], days[days.length - 1])} ${parseKey(days[days.length - 1]).y}`
  const stepName = span === 7 ? 'Semana' : span === 1 ? 'Día' : 'Tramo'
  /** Today: the hour that just ended. Any other selected day: 09:00–10:00 of that day, as a plan when it is ahead. */
  const newEntry = () => {
    if (anchor === today) return openEditor({ draft: { start: Date.now() - 3_600_000, end: Date.now(), kind: 'logged' } })
    const start = wallToUtc(anchor, 9 * 60, tz)
    openEditor({ draft: { start, end: start + 3_600_000, kind: anchor > today ? 'planned' : 'logged' } })
  }

  const onStripKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = week.indexOf(anchor)
    let next: string | null = null
    if (e.key === 'ArrowRight') next = idx < 0 ? week[0] : addDays(anchor, 1)
    else if (e.key === 'ArrowLeft') next = idx < 0 ? week[6] : addDays(anchor, -1)
    else if (e.key === 'Home') next = week[0]
    else if (e.key === 'End') next = week[6]
    else return
    e.preventDefault()
    setAnchor(next)
    requestAnimationFrame(() => document.getElementById(`cal-strip-${next}`)?.focus())
  }

  const onViewTabsKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = VIEWS.findIndex((v) => v.id === view)
    let next = idx
    if (e.key === 'ArrowRight') next = (idx + 1) % VIEWS.length
    else if (e.key === 'ArrowLeft') next = (idx - 1 + VIEWS.length) % VIEWS.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = VIEWS.length - 1
    else return
    e.preventDefault()
    setView(VIEWS[next].id)
    requestAnimationFrame(() => document.getElementById(`cal-tab-${VIEWS[next].id}`)?.focus())
  }

  const dayHead = (
    <div className="cal-dayhead">
      <div className="cal-dayhead-left">
        <h2 className="cal-date-title" aria-live="polite">
          {span === 1 ? dayTitle(anchor) : label}
        </h2>
        {compact && anchor !== today && (
          <button type="button" className="cal-today-pill" onClick={() => setAnchor(today)}>
            Hoy
          </button>
        )}
      </div>
      <div className="cal-dayhead-right">
        <RangeTotal entries={entries} from={from} to={to} label={span === 1 ? 'Total único del día' : 'Total único del rango'} />
        {compact && (
          <button
            type="button"
            className="icon-btn cal-tune-btn"
            aria-haspopup="dialog"
            aria-label={`Opciones de Agenda (${viewSummary})`}
            title={`Vista: ${viewSummary}`}
            onClick={() => {
              haptic.light()
              setViewOpen(true)
            }}
          >
            <Icon name="tune" size={20} />
          </button>
        )}
      </div>
    </div>
  )

  const strip = (
    <div className="cal-strip">
      <div
        ref={stripScrollRef}
        className="cal-strip-days"
        role="tablist"
        aria-label={`Días alrededor del ${weekLabel}. Desliza horizontalmente para ver otras semanas`}
        onKeyDown={onStripKey}
      >
        {(compact ? stripDays : week).map((d) => {
          const inRange = span > 1 && days.includes(d)
          return (
            <button
              key={d}
              id={`cal-strip-${d}`}
              type="button"
              role="tab"
              className="cal-strip-day"
              aria-selected={d === anchor}
              aria-current={d === today ? 'date' : undefined}
              aria-label={fmtLongDay(d)}
              tabIndex={d === anchor ? 0 : -1}
              data-range={inRange ? 'true' : undefined}
              onClick={() => setAnchor(d)}
            >
              <span className="cal-strip-wd" aria-hidden="true">
                {WD_INITIAL[weekdayOfKey(d)]}
              </span>
              <span className="cal-strip-dn" aria-hidden="true">
                {parseKey(d).d}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )

  const weekNav = (
    <div className="cal-nav">
      <button type="button" className="icon-btn" aria-label="Semana anterior" onClick={() => shiftWeek(-1)}>
        <Icon name="chevron_left" />
      </button>
      <button type="button" className="cw-button cal-today" data-tone="tonal" onClick={() => setAnchor(today)} disabled={anchor === today}>
        Hoy
      </button>
      <button type="button" className="icon-btn" aria-label="Semana siguiente" onClick={() => shiftWeek(1)}>
        <Icon name="chevron_right" />
      </button>
    </div>
  )

  const dateInput = (id: string) => (
    <label className="field cal-goto" htmlFor={id}>
      <span className={compact ? 'field-label' : 'sr-only'}>Ir a fecha</span>
      <input id={id} className="input input--date" type="date" value={anchor} onChange={(e) => e.target.value && setAnchor(e.target.value)} />
    </label>
  )

  const spanGroup = (
    <div className="cw-segments cw-segments--sm cal-span" role="group" aria-label="Extensión">
      {SPANS.map((s) => (
        <button key={s.id} type="button" aria-pressed={span === s.id} onClick={() => setSpan(s.id)}>
          {span === s.id && <Icon name="check" size={18} />}
          {s.label}
        </button>
      ))}
    </div>
  )

  const splitToggle = (
    <label className="switch cal-split-switch">
      <input type="checkbox" role="switch" checked={split} onChange={(e) => setSplit(e.target.checked)} />
      <Icon name="view_column_2" size={20} /> Plan y real
    </label>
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

  const deskBar = (
    <div className="cal-deskbar">
      <div className="cal-desk-nav">
        <button type="button" className="icon-btn" aria-label={`${stepName} anterior`} onClick={() => shiftDesk(-1)}>
          <Icon name="chevron_left" />
        </button>
        <div className="cal-desk-when">
          <h2 className="cal-desk-label" aria-live="polite">
            {deskLabel}
          </h2>
          <span className="cal-desk-dates">{deskDates}</span>
        </div>
        <button type="button" className="icon-btn" aria-label={`${stepName} siguiente`} onClick={() => shiftDesk(1)}>
          <Icon name="chevron_right" />
        </button>
        <button type="button" className="cw-button cal-today" data-tone="tonal" onClick={() => setAnchor(today)} disabled={anchor === today}>
          Hoy
        </button>
      </div>
      <div className="cal-desk-total">
        <span className="cal-desk-total-label">Total semanal</span>
        <RangeTotal entries={weekEntries} from={weekFrom} to={weekTo} label="Total semanal registrado" />
      </div>
      <div className="cal-desk-tools">
        <div className="cw-segments cw-segments--sm cal-desk-segs" role="group" aria-label="Vista">
          {DESK_SEGS.map((sg) => (
            <button key={sg.id} type="button" aria-pressed={deskSeg === sg.id} aria-controls="cal-panel" onClick={() => pickDeskSeg(sg.id)}>
              <Icon name={sg.icon} size={18} filled={deskSeg === sg.id} />
              {sg.label}
            </button>
          ))}
        </div>
        {grid && zoomGroup}
        {dateInput('cal-date-desk')}
        {goalsRoom && (
          <button
            type="button"
            className="cw-button cal-desk-goals-toggle"
            data-tone={goalsOpen ? 'tonal' : undefined}
            aria-expanded={goalsOpen}
            aria-controls="cal-goals-aside"
            onClick={toggleGoals}
          >
            <Icon name="flag" size={20} filled={goalsOpen} /> Metas
          </button>
        )}
      </div>
    </div>
  )

  const panel = (
    <div
      id="cal-panel"
      role={compact || desktop ? 'region' : 'tabpanel'}
      aria-label={compact ? viewInfo.label : desktop ? `Agenda · ${DESK_SEGS.find((sg) => sg.id === deskSeg)?.label ?? ''}` : undefined}
      aria-labelledby={compact || desktop ? undefined : `cal-tab-${view}`}
      className="cal-panel"
    >
      {grid && (
        <>
          <WeekGrid
            days={days}
            split={split}
            entries={entries}
            pxPerHour={zoom}
            tz={tz}
            timeFormat={app.settings.time_format}
            lk={lk}
            now={now}
            today={today}
            plannedProjectColor={app.settings.planned_project_color}
            selectedDay={anchor}
            compact={compact}
            desktop={desktop}
          />
          {!compact && (
            <details className="cal-help">
              <summary>
                <Icon name="keyboard" size={18} /> Gestos y teclado
              </summary>
              <p className="muted">
                {desktop
                  ? 'Clic en un hueco para marcarlo (15 min de precisión, 1 h o el hueco libre entre dos registros) y ajusta sus bordes; clic o Intro sobre el hueco o sobre un bloque abre el editor contextual junto a él (descripción, proyecto, etiquetas y horas al minuto; Intro guarda, Escape cierra). Arrastra un bloque para moverlo y tira de sus bordes para cambiar la duración. '
                  : 'Toca un hueco para marcarlo (15 min de precisión, 1 h o el hueco libre entre dos registros), ajusta sus bordes y tócalo otra vez para registrar; Mayús+clic, doble clic o mantener pulsado lo abren al instante. Arrastra un bloque para moverlo y tira de sus bordes para cambiar la duración. '}
                Con teclado: el tabulador llega al hueco del día elegido; flechas cambian hora y día, Intro crea ahí. Sobre un bloque, Espacio lo toma, flechas lo mueven, Mayús+flechas cambian el fin, Intro confirma, Escape cancela.
              </p>
            </details>
          )}
        </>
      )}
      {view === 'list' && <ListView days={days} entries={entries} lk={lk} />}
      {view === 'timesheet' && <Timesheet days={days} entries={entries} lk={lk} durationFormat={app.settings.duration_format} />}
    </div>
  )

  return (
    <div
      className={`page page--wide calendar${desktop ? ' cal-desktop' : ''}`}
      data-mode={grid ? (split ? 'split' : 'week') : view}
      data-span={span}
    >
      <header className="page-head">
        <div>
          <h1 className="page-title">Agenda</h1>
          <p className="page-sub">
            {label} · {viewSummary}
          </p>
        </div>
        {!compact && (
          <button type="button" className="cw-button" onClick={newEntry} title={`Nuevo registro · ${dayTitle(anchor)}`}>
            <Icon name="add" size={20} /> Nuevo registro
          </button>
        )}
      </header>

      {desktop ? (
        <>
          <div className="cal-top">{deskBar}</div>
          <div className="cal-desk-body" ref={deskBodyRef} data-goals={showGoals ? 'open' : undefined}>
            {panel}
            {showGoals && <CalendarGoalsAside id="cal-goals-aside" />}
          </div>
        </>
      ) : (
        <>
          <div className="cal-top">
            {dayHead}
            {strip}
            {!compact && (
              <div className="cal-toolbar">
                {weekNav}
                {dateInput('cal-date')}
                {spanGroup}
                <div className="cw-segments cw-segments--sm cal-tabs" role="tablist" aria-label="Presentación" onKeyDown={onViewTabsKey}>
                  {VIEWS.map((v) => (
                    <button
                      key={v.id}
                      id={`cal-tab-${v.id}`}
                      type="button"
                      role="tab"
                      aria-selected={view === v.id}
                      aria-controls="cal-panel"
                      tabIndex={view === v.id ? 0 : -1}
                      onClick={() => setView(v.id)}
                    >
                      <Icon name={v.icon} size={20} filled={view === v.id} />
                      <span>{v.label}</span>
                    </button>
                  ))}
                </div>
                {grid && (
                  <div className="cal-opts">
                    {splitToggle}
                    {zoomGroup}
                  </div>
                )}
              </div>
            )}
          </div>
          {panel}
        </>
      )}

      {compact && (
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
              <span className="field-label">Extensión</span>
              {spanGroup}
            </div>
            <div className="field">
              <span className="field-label" id="cal-view-mode">
                Presentación
              </span>
              <div className="pick-group" role="group" aria-labelledby="cal-view-mode">
                {VIEWS.map((v) => (
                  <button key={v.id} type="button" className="pick-row" aria-pressed={view === v.id} onClick={() => setView(v.id)}>
                    <Icon name={v.icon} size={20} filled={view === v.id} />
                    {v.label}
                    {view === v.id && <Icon name="check" size={20} className="pick-check" />}
                  </button>
                ))}
              </div>
            </div>
            {grid && (
              <>
                <div className="field">
                  {splitToggle}
                  <p className="muted small">Divide cada día en un carril planificado (discontinuo) y otro registrado (sólido).</p>
                </div>
                <div className="field">
                  <span className="field-label">Escala</span>
                  {zoomGroup}
                </div>
              </>
            )}
            {dateInput('cal-date-sheet')}
          </div>
        </Sheet>
      )}
    </div>
  )
}

/**
 * «Continuar» (Toggl): one tap starts a new timer with the same description and
 * assignments. Notes and attachments stay with the original.
 */
async function continueEntry(e: TimeEntry) {
  await startTimerGuarded({
    description: e.description,
    project_id: e.project_id ?? null,
    task_id: e.task_id ?? null,
    tag_ids: e.tag_ids,
    quick_activity_id: e.quick_activity_id ?? null,
  })
}

function ListView({ days, entries, lk }: { days: string[]; entries: TimeEntry[]; lk: Lookup }) {
  const { settings } = useApp()
  const tz = settings.timezone
  const byDay = days.map((d) => {
    const f = startOfDay(d, tz)
    const t = endOfDay(d, tz)
    return { d, list: entries.filter((e) => Date.parse(e.start_time) < t && entryEnd(e) > f).sort((a, b) => a.start_time.localeCompare(b.start_time)) }
  })
  if (!entries.length) return <EmptyState icon="event_busy" title="Sin registros en este rango" body="Toca un hueco en la vista Calendario o inicia un temporizador abajo." />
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
                      {(() => {
                        const m = markFor(lk, e)
                        return m.icon ? <ActivityMark icon={m.icon} color={m.color} size={18} className="cw-inline-mark" /> : null
                      })()}
                      {e.description || 'Sin descripción'}
                    </span>
                    <ProjectLabel swatch={lk.swatch(e.project_id)} name={lk.projectName(e.project_id)} task={lk.taskName(e.task_id)} />
                  </button>
                  <span className="entry-row-dur cw-metric">{fmtDuration(elapsedMs(e), settings.duration_format)}</span>
                  {e.state === 'completed' && e.kind === 'logged' && (
                    <button
                      type="button"
                      className="icon-btn entry-row-continue"
                      aria-label={`Continuar ${e.description || 'registro'}`}
                      title="Continuar"
                      onClick={() => void continueEntry(e)}
                    >
                      <Icon name="replay" />
                    </button>
                  )}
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
                Sin tiempo registrado en este rango.
              </td>
            </tr>
          )}
          {list.map((r) => (
            <tr key={`${r.project}|${r.task}`}>
              <th scope="row" className="sticky-col">
                <span className="project-label">
                  {lk.project(r.project)?.icon?.trim() ? (
                    <ActivityMark icon={lk.project(r.project)?.icon} color={lk.project(r.project)?.color} size={18} />
                  ) : (
                    <ProjectMark swatch={lk.swatch(r.project)} />
                  )}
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
