import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { buildReport, entriesToCsv, filterEntries, monthBuckets, NO_PROJECT, type Report } from '../../lib/analytics'
import { api, downloadBlob, errorMessage } from '../../lib/api'
import { haptic } from '../../lib/haptics'
import { useLookup } from '../../lib/lookup'
import { storage } from '../../lib/storage'
import { entriesBetween, findEntry, loadEntries, showSnack, useApp } from '../../lib/store'
import { addDays, dayKey, diffDays, endOfDay, fmtBytes, fmtDayMonth, fmtDuration, fmtMonth, fmtTime, pad, parseKey, startOfDay, todayKey, weekStartKey } from '../../lib/time'
import { keyForIndex, swatchKey, swatchVar } from '../../lib/colors'
import type { Lookup } from '../../lib/lookup'
import type { AttachmentMeta, DurationFormat, ReportAttachmentItem as EvidenceItem, ReportAttachmentsQuery as EvidenceQuery, Tag, TimeFormat } from '../../lib/types'
import { ActivityMark } from '../../components/ActivityMark'
import { openEditor } from '../../components/EntryEditor'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { ProjectMark } from '../../components/ProjectMark'
import { Sheet } from '../../components/Sheet'
import { CwSelect } from '../../components/CwSelect'
import { useCompact, useMedia } from '../deck/useMedia'
import { onTablistKey } from '../../components/tabs'
import { ActivityGrid, Donut, Heatmap, ProportionBar, StackedBars, type DonutSlice } from './Charts'
import { ReportHint } from './ReportHint'
import { ReportGoals } from './ReportGoals'
import { useNavIntent } from '../../lib/navigation'
import { prefersBar } from './reportHint'
import './reportActions.css'
import './reports-desktop.css'
import './ReportsCraft.css'
import { BreakdownTable } from './BreakdownTable'
import { DescriptionSearch, FilterMenu } from './DesktopToolbar'
import { DetailedTable } from './DetailedTable'
import { WeeklyMatrix } from './WeeklyMatrix'
import { detailRows, filterByDescription, matchesDescription, normalizeQuery, weekNumberOf, weeklyMatrices } from './desktopReports'
import { AttachmentViewer, AudioPill, isAudio, Thumb } from '../journal/Attachments'

type Period = 'week' | 'month' | 'year' | 'custom'
const PERIODS: Array<{ id: Exclude<Period, 'custom'>; label: string; unit: string; current: string }> = [
  { id: 'week', label: 'Semana', unit: 'semana', current: 'Esta semana' },
  { id: 'month', label: 'Mes', unit: 'mes', current: 'Este mes' },
  { id: 'year', label: 'Año', unit: 'año', current: 'Este año' },
]
/** Columns of the activity matrix. */
const ACTIVITY_WEEKS = 14
/** Project names listed under the bars; the breakdown card carries the full list. */
const LEGEND_MAX = 4
const FOCUS = [25, 30, 45, 60, 90] as const
const DEFAULT_FOCUS = 30

/** Wide desktop Reportes (D3): same reactive query as the other desktop fronts. */
const DESKTOP_QUERY = '(min-width: 960px)'
type DeskTab = 'summary' | 'detail' | 'matrix'
const DESK_TABS: readonly DeskTab[] = ['summary', 'detail', 'matrix']
const DESK_TAB_LABEL: Record<DeskTab, string> = { summary: 'Resumen', detail: 'Detallado', matrix: 'Matriz semanal' }
/** Distribution rows shown beside the bars before «+N más»; the breakdown table lists all. */
const DESK_LEGEND_MAX = 6

interface FilterDraft {
  projectIds: string[]
  tagIds: string[]
}

function initialPeriod(): Period {
  const v = storage.getUi<string | null>('reports.period', null) ?? storage.getUi<string | null>('reports.preset', null)
  if (v === 'month' || v === '30d') return 'month'
  if (v === 'year' || v === 'custom') return v
  return 'week'
}

/** First day of the month `offset` months away from `key`'s month. */
function monthFrom(key: string, offset: number): string {
  const { y, m } = parseKey(key)
  const idx = y * 12 + (m - 1) + offset
  return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}-01`
}

function shortRange(fromKey: string, toKey: string): string {
  if (fromKey === toKey) return fmtDayMonth(fromKey)
  const a = parseKey(fromKey)
  const b = parseKey(toKey)
  return a.m === b.m && a.y === b.y ? `${a.d}–${fmtDayMonth(toKey)}` : `${fmtDayMonth(fromKey)} – ${fmtDayMonth(toKey)}`
}

/** Exact reading for totals and rows: `2:45:07`, or decimal hours when that is the chosen format. */
function exact(ms: number, df: DurationFormat): string {
  if (df === 'decimal') return fmtDuration(ms, df)
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
}

/** Project and task rows: time under a minute reads «<1 min», never a zero-looking total. */
const rowTotal = (ms: number, df: DurationFormat) => (ms > 0 && ms < 60_000 ? '<1 min' : exact(ms, df))

const percent = (share: number) => (share > 0 && share < 0.01 ? '<1 %' : `${Math.round(share * 100)} %`)
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** «GMT-4» style badge; the full IANA name stays in the title and the export. */
function tzBadge(tz: string): string {
  try {
    return new Intl.DateTimeFormat('es', { timeZone: tz, timeZoneName: 'short' }).formatToParts(Date.now()).find((p) => p.type === 'timeZoneName')?.value ?? tz
  } catch {
    return tz
  }
}

export function Reports() {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const tz = app.settings.timezone
  const df = app.settings.duration_format
  const today = todayKey(tz)
  const [period, setPeriodState] = useState<Period>(initialPeriod)
  const [offset, setOffset] = useState(0)
  const [customFrom, setCustomFrom] = useState(addDays(today, -13))
  const [customTo, setCustomTo] = useState(today)
  const [focusMins, setFocusMinsState] = useState<number>(() => storage.getUi<number>('reports.focus', DEFAULT_FOCUS))
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [tagIds, setTagIds] = useState<string[]>([])
  const [exporting, setExporting] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [draft, setDraft] = useState<FilterDraft | null>(null)
  const [periodOpen, setPeriodOpen] = useState(false)
  const [group, setGroupState] = useState<'projects' | 'tags'>(() => (storage.getUi<string>('reports.group', 'projects') === 'tags' ? 'tags' : 'projects'))
  const compact = useCompact()
  const desktop = useMedia(DESKTOP_QUERY)
  const pageRef = useRef<HTMLDivElement>(null)
  // Desktop-only state lives here, so resizing across 960 px keeps tab, search and filters.
  const [deskTab, setDeskTabState] = useState<DeskTab>(() => {
    const v = storage.getUi<string>('reports.desktop.tab', 'summary')
    return (DESK_TABS as readonly string[]).includes(v) ? (v as DeskTab) : 'summary'
  })
  const [visited, setVisited] = useState<ReadonlySet<DeskTab>>(() => new Set([deskTab]))
  const tabScroll = useRef<Partial<Record<DeskTab, number>>>({})
  const [query, setQuery] = useState('')
  // Below 960 px the search is not shown, so it does not filter either (mobile stays as it was).
  const deferredQuery = useDeferredValue(query)
  const q = desktop ? normalizeQuery(deferredQuery) : ''

  const setPeriod = (p: Period, nextOffset = 0) => {
    setPeriodState(p)
    setOffset(nextOffset)
    storage.setUi('reports.period', p)
    haptic.light()
    pageRef.current?.closest('.shell-main')?.scrollTo({ top: 0 })
  }
  const setGroup = (g: 'projects' | 'tags') => {
    if (g === group) return
    setGroupState(g)
    storage.setUi('reports.group', g)
    haptic.light()
  }
  const setFocusMins = (m: number) => {
    if (m === focusMins) return
    setFocusMinsState(m)
    storage.setUi('reports.focus', m)
    haptic.light()
  }

  // «Ver en Reportes» (Catálogo, Metas, Bitácora): the intent's filters and range replace the current ones.
  useNavIntent('reports', (intent) => {
    const uniq = (ids?: string[]) => (ids ?? []).filter((id, i, all) => !!id && all.indexOf(id) === i)
    setProjectIds(uniq(intent.projectIds))
    setTagIds(uniq(intent.tagIds))
    const isKey = (k?: string) => !!k && /^\d{4}-\d{2}-\d{2}$/.test(k)
    if (isKey(intent.from) || isKey(intent.toDate)) {
      const a = isKey(intent.from) ? intent.from! : intent.toDate!
      const b = isKey(intent.toDate) ? intent.toDate! : today
      setCustomFrom(a <= b ? a : b)
      setCustomTo(a <= b ? b : a)
      // Not remembered as the default period: it is this visit's range.
      setPeriodState('custom')
      setOffset(0)
    }
    pageRef.current?.closest('.shell-main')?.scrollTo({ top: 0 })
  })

  const openFilters = () => {
    haptic.light()
    setDraft({ projectIds, tagIds })
    setFiltersOpen(true)
  }
  const closeFilters = () => {
    setFiltersOpen(false)
    setDraft(null)
  }
  const applyFilters = () => {
    if (draft) {
      setProjectIds(draft.projectIds)
      setTagIds(draft.tagIds)
      haptic.light()
    }
    closeFilters()
  }
  const toggleDraft = (key: 'projectIds' | 'tagIds', id: string) => {
    if (!draft) return
    const list = draft[key]
    setDraft({ ...draft, [key]: list.includes(id) ? list.filter((x) => x !== id) : [...list, id] })
    haptic.light()
  }

  const weekStart = app.settings.week_start
  const rangeOf = useCallback(
    (p: Period, off: number): [string, string] => {
      switch (p) {
        case 'week': {
          const s = addDays(weekStartKey(today, weekStart), off * 7)
          return [s, addDays(s, 6)]
        }
        case 'month': {
          const s = monthFrom(today, off)
          return [s, addDays(monthFrom(s, 1), -1)]
        }
        case 'year': {
          const y = parseKey(today).y + off
          return [`${y}-01-01`, `${y}-12-31`]
        }
        default:
          return customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom]
      }
    },
    [today, weekStart, customFrom, customTo],
  )
  const [fromKey, toKey] = useMemo(() => rangeOf(period, offset), [rangeOf, period, offset])

  const shift = (dir: -1 | 1) => {
    haptic.light()
    if (period === 'custom') {
      const len = diffDays(fromKey, toKey) + 1
      setCustomFrom(addDays(fromKey, dir * len))
      setCustomTo(addDays(toKey, dir * len))
    } else setOffset((o) => o + dir)
  }

  const from = startOfDay(fromKey, tz)
  const to = endOfDay(toKey, tz)

  // The activity matrix ends in the week of the range's last elapsed day.
  const gridEnd = fromKey > today || toKey > today ? today : toKey
  const gridFromKey = addDays(weekStartKey(gridEnd, weekStart), -7 * (ACTIVITY_WEEKS - 1))
  const gridToKey = addDays(gridFromKey, 7 * ACTIVITY_WEEKS - 1)
  const gridFrom = startOfDay(gridFromKey, tz)
  const gridTo = endOfDay(gridToKey, tz)

  useEffect(() => {
    // One request while both windows touch (every range but a future one).
    if (from <= gridTo) void loadEntries(Math.min(from, gridFrom), Math.max(to, gridTo))
    else {
      void loadEntries(from, to)
      void loadEntries(gridFrom, gridTo)
    }
  }, [from, to, gridFrom, gridTo, app.dataVersion])

  // A running timer keeps adding time: refresh the figures every 30 s, only while it counts here.
  const [beat, setBeat] = useState(0)
  const counting = fromKey <= today && toKey >= today && app.timers.some((t) => t.kind === 'logged' && t.state === 'running')
  useEffect(() => {
    if (!counting) return
    const id = window.setInterval(() => setBeat((b) => b + 1), 30_000)
    return () => window.clearInterval(id)
  }, [counting])

  // One filtered source: the description search applies before buildReport, the activity
  // grid, «Detallado», the matrices and the export.
  const entries = useMemo(() => filterByDescription(entriesBetween(app, from, to), q), [app, from, to, beat, q])
  // One shared instant per recompute: the hero «Total registrado» and the «Detallado» footer
  // clip a running timer at the same `now`, so they always agree to the second.
  const tickNow = useMemo(() => Date.now(), [entries])
  const report = useMemo(
    () => buildReport(entries, { fromKey, toKey, tz, focusMins, projectIds, tagIds, now: tickNow }),
    [entries, fromKey, toKey, tz, focusMins, projectIds, tagIds, tickNow],
  )
  const activity = useMemo(
    () =>
      buildReport(filterByDescription(entriesBetween(app, gridFrom, gridTo), q), {
        fromKey: gridFromKey,
        toKey: gridToKey,
        tz,
        focusMins: DEFAULT_FOCUS,
        projectIds,
        tagIds,
      }),
    [app, gridFrom, gridTo, gridFromKey, gridToKey, tz, projectIds, tagIds, beat, q],
  )
  const bars = useMemo(() => (period === 'year' ? monthBuckets(report.days) : report.days), [period, report.days])

  // «Detallado» and «Matriz semanal» derive from the same filtered entries (computed once visited).
  const detail = useMemo(
    () => (desktop && visited.has('detail') ? detailRows(entries, { from, to, projectIds, tagIds, now: tickNow }) : []),
    [desktop, visited, entries, from, to, projectIds, tagIds, tickNow],
  )
  const matrices = useMemo(
    () => (desktop && visited.has('matrix') ? weeklyMatrices(entries, { fromKey, toKey, tz, weekStart, projectIds, tagIds }) : []),
    [desktop, visited, entries, fromKey, toKey, tz, weekStart, projectIds, tagIds],
  )

  const scroller = () => pageRef.current?.closest<HTMLElement>('.shell-main') ?? null
  const setDeskTab = (t: DeskTab) => {
    if (t === deskTab) return
    const sc = scroller()
    if (sc) tabScroll.current[deskTab] = sc.scrollTop
    setDeskTabState(t)
    setVisited((v) => (v.has(t) ? v : new Set([...v, t])))
    storage.setUi('reports.desktop.tab', t)
    haptic.light()
  }
  // Each tab keeps its own scroll position; the pinned toolbar stays in view.
  useLayoutEffect(() => {
    const sc = scroller()
    if (!desktop || !sc) return
    const y = tabScroll.current[deskTab]
    if (y !== undefined) {
      sc.scrollTop = y
      return
    }
    // First visit: start at the top of the panel, right under the pinned toolbar.
    const head = pageRef.current?.querySelector('.page-head')
    if (head) sc.scrollTop = Math.min(sc.scrollTop, head.getBoundingClientRect().bottom - sc.getBoundingClientRect().top + sc.scrollTop)
  }, [deskTab])

  const activeFilters = projectIds.length + tagIds.length
  const unit = PERIODS.find((p) => p.id === period)?.unit ?? 'rango'
  const unitLabel = PERIODS.find((p) => p.id === period)?.label ?? 'Rango'
  const textOf = (p: Period, [a, b]: [string, string]) => (p === 'year' ? String(parseKey(a).y) : p === 'month' ? fmtMonth(a) : shortRange(a, b))
  const rangeText = textOf(period, [fromKey, toKey])
  // «Dic 2026» keeps the control row within a phone's width.
  const pillText = period === 'month' ? `${fmtDayMonth(fromKey).replace(/^\d+\s*/, '').replace(/^./, (c) => c.toUpperCase())} ${parseKey(fromKey).y}` : rangeText
  const overlap = report.totalLogged - report.uniqueLogged > 1000

  const exportCsv = async () => {
    setExporting(true)
    const name = `chronoweave_${fromKey}_${toKey}.csv`
    try {
      // The server export knows nothing of the description search: only unfiltered ranges use it.
      if (!projectIds.length && !tagIds.length && !q) {
        try {
          downloadBlob(await api.exportCsv({ from: fromKey, to: toKey }), name)
          haptic.confirm()
          return
        } catch {
          /* fall back to the filtered client export below */
        }
      }
      const rows = filterEntries(entries, projectIds, tagIds).sort((a, b) => a.start_time.localeCompare(b.start_time))
      const csv = entriesToCsv(rows, tz, { project: (id) => (id ? lk.projectName(id) : ''), task: lk.taskName, tag: lk.tagName })
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), name)
      haptic.confirm()
    } catch (e) {
      haptic.error()
      showSnack(errorMessage(e), { tone: 'error' })
    } finally {
      setExporting(false)
    }
  }

  const exportJson = () => {
    const sec = (ms: number) => Math.round(ms / 1000)
    const doc = {
      format: 'chronoweave-report',
      range: { from: fromKey, to: toKey, timezone: tz, period },
      units: 'seconds',
      filters: {
        projects: projectIds.map((id) => (id === NO_PROJECT ? null : lk.projectName(id))),
        tags: tagIds.map(lk.tagName),
        description: q || null,
      },
      focus_threshold_minutes: focusMins,
      totals: {
        logged: sec(report.totalLogged),
        unique_logged: sec(report.uniqueLogged),
        elapsed_days: report.elapsedDays,
        daily_average: report.dailyAvg === null ? null : sec(report.dailyAvg),
        deep_focus: sec(report.focus.totalMs),
        deep_focus_sessions: report.focus.sessions,
        avg_focus_block: sec(report.focus.avgMs),
        longest_focus_block: sec(report.focus.longestMs),
        planned: sec(report.adherence.plannedMs),
        planned_matched: sec(report.adherence.matchedMs),
        adherence_ratio: report.adherence.ratio,
        streak_current_days: report.streak.current,
        streak_best_days: report.streak.best,
      },
      daily: report.days.map((d) => ({
        date: d.key,
        logged: sec(d.total),
        projects: Object.fromEntries([...d.byProject.entries()].map(([p, v]) => [p === NO_PROJECT ? 'Sin proyecto' : lk.projectName(p), sec(v)])),
      })),
      projects: report.projects.map((p) => ({
        project: p.id === NO_PROJECT ? 'Sin proyecto' : lk.projectName(p.id),
        logged: sec(p.ms),
        tasks: p.children.map((t) => ({ task: t.id === NO_PROJECT ? 'Sin tarea' : lk.taskName(t.id), logged: sec(t.ms) })),
      })),
      tags: report.tags.map((t) => ({ tag: lk.tagName(t.id), logged: sec(t.ms) })),
      heatmap_weekday_hour: report.heatmap.map((row) => row.map(sec)),
    }
    downloadBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `chronoweave_${fromKey}_${toKey}.json`)
    haptic.confirm()
  }

  const adherence = report.adherence.ratio

  const planBlock =
    report.adherence.plannedMs === 0 || adherence === null ? (
      // No plan: one honest row with its next action instead of an empty card.
      <a className="report-noplan" href="#/calendario">
        <Icon name="event_available" size={20} />
        <span className="report-noplan-text">Sin bloques planificados</span>
        <span className="report-noplan-action">
          <span aria-hidden="true">· </span>Ir a Agenda
          <Icon name="chevron_right" size={20} />
        </span>
      </a>
    ) : (
      <section className="report-section" aria-labelledby="plan-title">
        <h2 id="plan-title" className="report-section-title">
          <Icon name="event_available" size={20} /> Plan vs real
        </h2>
        <p className="report-figure cw-metric">{`${Math.round(adherence * 100)} %`}</p>
        <p className="muted small">
          {`${fmtDuration(report.adherence.matchedMs, df)} cumplidas de ${fmtDuration(report.adherence.plannedMs, df)} planificadas`}
        </p>
      </section>
    )

  const heatBlock = (
    <details className="report-section report-heat">
      <summary>
        <Icon name="grid_on" size={20} />
        <span className="report-heat-title">Mapa semanal 7 × 24</span>
        <span className="report-section-hint" title={tz}>
          Hora local
        </span>
        <Icon name="expand_more" size={20} className="report-heat-chevron" />
      </summary>
      <Heatmap data={report.heatmap} max={report.heatMax} weekStart={weekStart} df={df} covered={report.weekdaysCovered} />
    </details>
  )

  const filterPanel = draft && (
    <div className="report-filter-panel">
      {app.catalog.projects.length > 0 && (
        <div className="filter-group">
          <span className="field-label">Proyectos</span>
          <div className="chip-row">
            {lk.projects.map((p) => (
              <button key={p.id} type="button" className="cw-chip" aria-pressed={draft.projectIds.includes(p.id)} onClick={() => toggleDraft('projectIds', p.id)}>
                {draft.projectIds.includes(p.id) && <Icon name="check" size={18} />}
                <ProjectMark swatch={lk.swatch(p.id)} size="sm" /> {p.name}
              </button>
            ))}
            <button type="button" className="cw-chip" aria-pressed={draft.projectIds.includes(NO_PROJECT)} onClick={() => toggleDraft('projectIds', NO_PROJECT)}>
              {draft.projectIds.includes(NO_PROJECT) && <Icon name="check" size={18} />} Sin proyecto
            </button>
          </div>
        </div>
      )}
      {app.catalog.tags.length > 0 && (
        <div className="filter-group">
          <span className="field-label">Etiquetas</span>
          <div className="chip-row">
            {app.catalog.tags.map((t) => (
              <button key={t.id} type="button" className="cw-chip" aria-pressed={draft.tagIds.includes(t.id)} onClick={() => toggleDraft('tagIds', t.id)}>
                {draft.tagIds.includes(t.id) && <Icon name="check" size={18} />}
                {t.name}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )

  const filterActions = (
    <>
      <button
        type="button"
        className="cw-button btn-outline"
        onClick={() => draft && (setDraft({ projectIds: [], tagIds: [] }), haptic.light())}
      >
        Limpiar
      </button>
      <span className="spacer" />
      <button type="button" className="cw-button" onClick={applyFilters}>
        Aplicar
      </button>
    </>
  )

  const empty = report.entryCount === 0
  // Planned blocks can carry files too: a range with only plans still offers «Evidencias».
  const showEvidence = !empty || report.adherence.plannedMs > 0
  const evidence = showEvidence ? (
    <Evidence fromKey={fromKey} toKey={toKey} tz={tz} tf={app.settings.time_format} projectIds={projectIds} tagIds={tagIds} lk={lk} description={q} />
  ) : null

  const activeDays = activity.days.filter((d) => d.total > 0).length
  const activityCard = activity.entryCount > 0 && (
    <section className="report-section report-activity" aria-labelledby="activity-title">
      <h2 id="activity-title" className="report-section-title">
        Actividad
        <span className="report-section-hint">{ACTIVITY_WEEKS} semanas</span>
      </h2>
      <ActivityGrid days={activity.days} today={today} df={df} />
      <ul className="report-facts">
        <li>
          <span className="cw-metric">{plural(activeDays, 'día', 'días')}</span> con registro
        </li>
        <li>
          Mejor racha <span className="cw-metric">{plural(activity.streak.best, 'día', 'días')}</span>
        </li>
      </ul>
    </section>
  )

  const periodSheet = (
    <Sheet open={periodOpen} onClose={() => setPeriodOpen(false)} title="Periodo">
      <PeriodPanel
        period={period}
        options={PERIODS.map((p) => ({ id: p.id, label: p.label, hint: `${p.current} · ${textOf(p.id, rangeOf(p.id, 0))}` }))}
        customFrom={customFrom}
        customTo={customTo}
        tz={tz}
        onPick={(p) => {
          setPeriodOpen(false)
          setPeriod(p)
        }}
        onCustom={(a, b) => {
          setCustomFrom(a)
          setCustomTo(b)
          setPeriodOpen(false)
          setPeriod('custom')
        }}
      />
    </Sheet>
  )

  if (desktop) {
    const anyFilter = activeFilters > 0 || q.length > 0
    const clearAll = () => {
      setProjectIds([])
      setTagIds([])
      setQuery('')
      haptic.light()
    }
    const weekLabel = `S${weekNumberOf(fromKey)}`
    const deskPeriodText =
      period === 'week'
        ? `${offset === 0 ? 'Esta semana' : offset === -1 ? 'Semana pasada' : rangeText} · ${weekLabel}`
        : period !== 'custom' && offset === 0
          ? `${PERIODS.find((p) => p.id === period)?.current} · ${rangeText}`
          : rangeText
    const projectOptions = [
      ...lk.projects.map((p) => ({ id: p.id, label: p.name, mark: <ProjectMark swatch={lk.swatch(p.id)} size="sm" /> })),
      { id: NO_PROJECT, label: 'Sin proyecto', mark: <ProjectMark swatch="slate" size="sm" /> },
    ]
    const tagOptions = app.catalog.tags.map((t) => ({ id: t.id, label: t.name, mark: <Icon name="sell" size={18} /> }))
    const legendRest = report.projects.length - DESK_LEGEND_MAX

    const summary = empty ? (
      <>
        <EmptyState
          icon="bar_chart"
          title={`Sin registros · ${rangeText}`}
          body={anyFilter ? 'Ningún registro coincide con los filtros en este periodo.' : 'No hay tiempo registrado en este periodo.'}
          action={
            anyFilter ? (
              <button type="button" className="cw-button" data-tone="tonal" onClick={clearAll}>
                <Icon name="filter_alt_off" size={20} /> Quitar filtros
              </button>
            ) : (
              <button type="button" className="cw-button" data-tone="tonal" onClick={() => shift(-1)}>
                <Icon name="history" size={20} /> Ver {period === 'custom' ? 'rango' : unit} anterior
              </button>
            )
          }
        />
        {activityCard}
        {evidence}
      </>
    ) : (
      <>
        <section className="rd-kpis" aria-label="Indicadores del periodo">
          <div className="rd-kpi">
            <h2 id="rd-total-title" className="rd-kpi-label" tabIndex={-1}>
              Total registrado
            </h2>
            <p className="rd-kpi-value cw-timer">{exact(report.totalLogged, df)}</p>
            <p className="rd-kpi-note">
              {overlap ? (
                <>
                  Único <span className="cw-metric">{exact(report.uniqueLogged, df)}</span> · con solapes
                </>
              ) : (
                plural(report.entryCount, 'registro', 'registros')
              )}
            </p>
          </div>
          <div className="rd-kpi">
            <h2 className="rd-kpi-label">Promedio diario</h2>
            <p className="rd-kpi-value cw-timer">{report.dailyAvg === null ? '—' : exact(report.dailyAvg, df)}</p>
            <p className="rd-kpi-note">{report.elapsedDays > 0 ? `Sobre ${plural(report.elapsedDays, 'día', 'días')} del periodo` : 'El periodo aún no empieza'}</p>
          </div>
          <div className="rd-kpi">
            <h2 className="rd-kpi-label">Enfoque profundo</h2>
            <p className="rd-kpi-value cw-timer">{exact(report.focus.totalMs, df)}</p>
            <div className="rd-kpi-note rd-kpi-focus">
              <span>{plural(report.focus.sessions, 'tramo', 'tramos')}</span>
              <CwSelect<number>
                id="rd-focus-threshold"
                className="rd-focus-select"
                label="Umbral de enfoque profundo"
                hideLabel
                value={focusMins}
                onChange={setFocusMins}
                haptics={false}
                options={FOCUS.map((m) => ({ value: m, label: `≥ ${m} min` }))}
              />
            </div>
          </div>
          <div className="rd-kpi">
            <h2 className="rd-kpi-label">Racha</h2>
            <p className="rd-kpi-value cw-metric">{plural(report.streak.current, 'día', 'días')}</p>
            <p className="rd-kpi-note">Mejor {plural(report.streak.best, 'día', 'días')}</p>
          </div>
        </section>
        <ReportHint
          entries={entries}
          report={report}
          from={from}
          to={to}
          projectIds={projectIds}
          tagIds={tagIds}
          df={df}
          fallbackFocusId="rd-total-title"
        />
        <ReportGoals projectIds={projectIds} tagIds={tagIds} lk={lk} df={df} />
        <div className="rd-charts">
          <section className="report-section rd-bars" aria-labelledby="rd-bars-title">
            <h2 id="rd-bars-title" className="report-section-title">
              <Icon name="bar_chart" size={20} /> {period === 'year' ? 'Horas por mes' : 'Horas por día'}
              <span className="report-section-hint">apiladas por proyecto</span>
            </h2>
            <StackedBars
              days={bars}
              lk={lk}
              df={df}
              height={232}
              granularity={period === 'year' ? 'month' : 'day'}
              onPick={period === 'year' ? (key) => setPeriod('month', diffMonths(today, key)) : undefined}
            />
            {period === 'year' && <p className="report-section-hint">Elige un mes para ver sus días</p>}
            <ul className="rd-legend" aria-label="Leyenda por proyecto">
              {report.projects.slice(0, DESK_LEGEND_MAX).map((p) => (
                <li key={p.id}>
                  <ProjectMark swatch={p.id === NO_PROJECT ? 'slate' : lk.swatch(p.id)} size="sm" />
                  <span className="rd-legend-name">{p.id === NO_PROJECT ? 'Sin proyecto' : lk.projectName(p.id)}</span>
                  <span className="cw-metric rd-legend-value">{fmtDuration(p.ms, df)}</span>
                </li>
              ))}
              {legendRest > 0 && (
                <li>
                  <a href="#rd-breakdown-title" className="rd-legend-more">
                    +{legendRest} más en el desglose
                  </a>
                </li>
              )}
            </ul>
          </section>
          <GroupCard report={report} lk={lk} df={df} group={group} onGroup={setGroup} legend />
        </div>
        <BreakdownTable report={report} lk={lk} df={df} />
        <div className="rd-pair">
          {activityCard}
          {planBlock}
        </div>
        {heatBlock}
        {evidence}
      </>
    )

    return (
      <div className="page page--wide reports reports-desktop" ref={pageRef}>
        <header className="page-head">
          <div>
            <h1 className="page-title">Reportes</h1>
            <p className="page-sub">Total, ritmo y enfoque del periodo elegido.</p>
          </div>
        </header>

        <div className="rd-head">
          <div className="cw-segments rd-tabs" role="tablist" aria-label="Vista de reportes" onKeyDown={(e) => onTablistKey(e, DESK_TABS, deskTab, setDeskTab)}>
            {DESK_TABS.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                id={`rd-tab-${t}`}
                aria-selected={deskTab === t}
                aria-controls={`rd-panel-${t}`}
                tabIndex={deskTab === t ? 0 : -1}
                onClick={() => setDeskTab(t)}
              >
                {DESK_TAB_LABEL[t]}
              </button>
            ))}
          </div>
          <div className="report-bar rd-toolbar" role="region" aria-label="Periodo y filtros">
            <div className="report-stepper">
              <button type="button" className="icon-btn" aria-label={`${unitLabel} anterior`} onClick={() => shift(-1)}>
                <Icon name="chevron_left" />
              </button>
              <button type="button" className="report-pill report-period-btn" aria-haspopup="dialog" onClick={() => (setPeriodOpen(true), haptic.light())}>
                <span className="sr-only">Periodo: </span>
                <span className="report-range-label" aria-live="polite">
                  {deskPeriodText}
                </span>
                <Icon name="arrow_drop_down" size={20} />
              </button>
              <button type="button" className="icon-btn" aria-label={`${unitLabel} siguiente`} onClick={() => shift(1)}>
                <Icon name="chevron_right" />
              </button>
            </div>
            <span className="rd-tz" title={`Zona horaria: ${tz.replace(/_/g, ' ')}`}>
              <Icon name="public" size={18} />
              <span className="sr-only">Zona horaria: </span>
              {tzBadge(tz)}
            </span>
            <FilterMenu label="Proyecto" icon="folder" options={projectOptions} selected={projectIds} onChange={setProjectIds} emptyText="Aún no hay proyectos." />
            <FilterMenu label="Etiqueta" icon="sell" options={tagOptions} selected={tagIds} onChange={setTagIds} emptyText="Aún no hay etiquetas." />
            <DescriptionSearch value={query} onChange={setQuery} />
            {anyFilter && (
              <button type="button" className="report-pill rd-clear" onClick={clearAll}>
                <Icon name="filter_alt_off" size={20} /> Limpiar
              </button>
            )}
            <div className="report-bar-actions">
              <ExportMenu disabled={exporting} compact={false} onCsv={() => void exportCsv()} onJson={exportJson} />
            </div>
          </div>
        </div>

        {DESK_TABS.map(
          (t) =>
            visited.has(t) && (
              <div key={t} role="tabpanel" id={`rd-panel-${t}`} aria-labelledby={`rd-tab-${t}`} hidden={deskTab !== t} className={`rd-panel rd-panel--${t}`}>
                {t === 'summary' && summary}
                {t === 'detail' && (
                  <DetailedTable rows={detail} lk={lk} tz={tz} tf={app.settings.time_format} df={df} totalLogged={report.totalLogged} />
                )}
                {t === 'matrix' && <WeeklyMatrix weeks={matrices} lk={lk} df={df} today={today} totalLogged={report.totalLogged} />}
              </div>
            ),
        )}
        {periodSheet}
      </div>
    )
  }

  return (
    <div className="page page--wide reports" ref={pageRef}>
      <header className="page-head">
        <div>
          <h1 className="page-title">Reportes</h1>
          <p className="page-sub">Total, ritmo y enfoque del periodo elegido.</p>
        </div>
      </header>

      {/* One row of controls that scrolls away with the page. */}
      <div className="report-bar" role="region" aria-label="Periodo y filtros">
        <div className="report-stepper">
          <button type="button" className="icon-btn" aria-label={`${unitLabel} anterior`} onClick={() => shift(-1)}>
            <Icon name="chevron_left" />
          </button>
          <button type="button" className="report-pill report-period-btn" aria-haspopup="dialog" onClick={() => (setPeriodOpen(true), haptic.light())}>
            <span className="sr-only">Periodo: </span>
            <span className="report-range-label" aria-live="polite">
              {pillText}
            </span>
            <span className="report-period-unit">
              <span aria-hidden="true">· </span>
              {unitLabel}
            </span>
            <Icon name="arrow_drop_down" size={20} />
          </button>
          <button type="button" className="icon-btn" aria-label={`${unitLabel} siguiente`} onClick={() => shift(1)}>
            <Icon name="chevron_right" />
          </button>
        </div>
        <div className="report-bar-actions">
          <button
            type="button"
            className="report-pill report-filters-btn"
            data-active={activeFilters > 0 ? 'true' : undefined}
            aria-expanded={!compact ? filtersOpen : undefined}
            aria-controls={!compact ? 'report-filter-drawer' : undefined}
            aria-haspopup={compact ? 'dialog' : undefined}
            onClick={() => (filtersOpen ? closeFilters() : openFilters())}
          >
            {!compact && <Icon name="tune" size={20} />}
            Filtros
            {activeFilters > 0 && <span className="cw-metric">({activeFilters})</span>}
          </button>
          <ExportMenu disabled={exporting} compact={compact} onCsv={() => void exportCsv()} onJson={exportJson} />
        </div>
      </div>

      <div className="report-body">
        {!compact && filtersOpen && (
          <section id="report-filter-drawer" className="report-drawer" aria-label="Editar filtros">
            {filterPanel}
            <div className="report-drawer-foot">{filterActions}</div>
          </section>
        )}

        {empty ? (
          <>
          <EmptyState
            icon="bar_chart"
            title={`Sin registros · ${rangeText}`}
            body={activeFilters > 0 ? 'Ningún registro coincide con los filtros en este periodo.' : 'No hay tiempo registrado en este periodo.'}
            action={
              activeFilters > 0 ? (
                <button type="button" className="cw-button" data-tone="tonal" onClick={() => (setProjectIds([]), setTagIds([]), haptic.light())}>
                  <Icon name="filter_alt_off" size={20} /> Quitar filtros
                </button>
              ) : (
                <button type="button" className="cw-button" data-tone="tonal" onClick={() => shift(-1)}>
                  <Icon name="history" size={20} /> Ver {period === 'custom' ? 'rango' : unit} anterior
                </button>
              )
            }
          />
          {activityCard}
          {evidence}
          </>
        ) : (
          <>
            <div className="report-lead">
              <div className="report-col">
                <section className="report-section report-hero" aria-labelledby="total-title">
                  <div className="report-hero-kpi">
                    <h2 id="total-title" className="report-hero-label" tabIndex={-1}>
                      Total registrado
                    </h2>
                    <p className="report-hero-total cw-timer">{exact(report.totalLogged, df)}</p>
                    <ul className="report-facts">
                      <li>
                        {overlap ? (
                          <>
                            Único <span className="cw-metric">{fmtDuration(report.uniqueLogged, df)}</span>
                          </>
                        ) : (
                          plural(report.entryCount, 'registro', 'registros')
                        )}
                      </li>
                      {report.dailyAvg !== null && (
                        <li>
                          Promedio <span className="cw-metric">{fmtDuration(report.dailyAvg, df)}</span>/día
                        </li>
                      )}
                      <li>
                        Racha <span className="cw-metric">{plural(report.streak.current, 'día', 'días')}</span>
                      </li>
                    </ul>
                  </div>
                  <ReportHint
                    entries={entries}
                    report={report}
                    from={from}
                    to={to}
                    projectIds={projectIds}
                    tagIds={tagIds}
                    df={df}
                    fallbackFocusId="total-title"
                  />
                  <ReportGoals projectIds={projectIds} tagIds={tagIds} lk={lk} df={df} />
                  <StackedBars
                    days={bars}
                    lk={lk}
                    df={df}
                    granularity={period === 'year' ? 'month' : 'day'}
                    onPick={period === 'year' ? (key) => setPeriod('month', diffMonths(today, key)) : undefined}
                  />
                  {period === 'year' && <p className="report-section-hint">Toca un mes para ver sus días</p>}
                  {report.projects.length > 1 && (
                    <ul className="legend">
                      {report.projects.slice(0, LEGEND_MAX).map((p) => (
                        <li key={p.id}>
                          <ProjectMark swatch={p.id === NO_PROJECT ? 'slate' : lk.swatch(p.id)} size="sm" />
                          {p.id === NO_PROJECT ? 'Sin proyecto' : lk.projectName(p.id)}
                        </li>
                      ))}
                      {report.projects.length > LEGEND_MAX && <li>+{report.projects.length - LEGEND_MAX} más</li>}
                    </ul>
                  )}
                </section>

                {activityCard}
              </div>
              <div className="report-col">
                <GroupCard report={report} lk={lk} df={df} group={group} onGroup={setGroup} />
                <div className="report-split">
                  <section className="report-section" aria-labelledby="focus-title">
                    <h2 id="focus-title" className="report-section-title">
                      <Icon name="center_focus_strong" size={20} /> Enfoque profundo
                    </h2>
                    <p className="report-figure cw-metric">{fmtDuration(report.focus.totalMs, df)}</p>
                    <p className="muted small">
                      {report.focus.sessions} {report.focus.sessions === 1 ? 'tramo continuo' : 'tramos continuos'} de {focusMins} min o más
                      {report.focus.sessions > 0 && (
                        <>
                          {' '}
                          · promedio <span className="cw-metric">{fmtDuration(report.focus.avgMs, df)}</span> · el más largo{' '}
                          <span className="cw-metric">{fmtDuration(report.focus.longestMs, df)}</span>
                        </>
                      )}
                    </p>
                    <div className="cw-segments cw-segments--sm report-focus-presets" role="group" aria-label="Umbral de enfoque profundo">
                      {FOCUS.map((m) => (
                        <button key={m} type="button" aria-pressed={focusMins === m} aria-label={`${m} minutos`} onClick={() => setFocusMins(m)}>
                          ≥{m}
                        </button>
                      ))}
                    </div>
                  </section>
                  {planBlock}
                </div>
              </div>
            </div>

            {heatBlock}

            {evidence}
          </>
        )}
      </div>

      {periodSheet}
      {compact && (
        <Sheet open={filtersOpen} onClose={closeFilters} title="Filtros" footer={filterActions}>
          {filterPanel}
        </Sheet>
      )}
    </div>
  )
}

/** Whole months from `today`'s month to `key`'s month. */
function diffMonths(today: string, key: string): number {
  const a = parseKey(today)
  const b = parseKey(key)
  return (b.y - a.y) * 12 + (b.m - a.m)
}

/**
 * «Agrupar por»: the same selection drives the donut and its rows. A project row also
 * unfolds its tasks. Tags are not additive, so their shares compare tags with each other.
 */
function GroupCard({
  report,
  lk,
  df,
  group,
  onGroup,
  legend = false,
}: {
  report: Report
  lk: Lookup
  df: DurationFormat
  group: 'projects' | 'tags'
  onGroup: (g: 'projects' | 'tags') => void
  /** Wide desktop: rows act as the chart legend (with values); project → task lives in the breakdown table. */
  legend?: boolean
}) {
  const [picked, setPicked] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)
  const byProject = group === 'projects'
  const expandable = byProject && !legend
  const slices: DonutSlice[] = byProject
    ? report.projects.map((p) => ({
        id: p.id,
        label: p.id === NO_PROJECT ? 'Sin proyecto' : lk.projectName(p.id),
        value: p.ms,
        ink: swatchVar(p.id === NO_PROJECT ? 'slate' : lk.swatch(p.id)),
      }))
    : report.tags.map((t, i) => {
        const color = lk.tag(t.id)?.color
        return { id: t.id, label: lk.tagName(t.id), value: t.ms, ink: swatchVar(color ? swatchKey(color) : keyForIndex(i)) }
      })
  const rawSum = slices.reduce((acc, s) => acc + s.value, 0)
  const sum = Math.max(1, rawSum)
  // One slice above 85 %: a donut would be a single ring, a 12px bar reads better.
  const bar = prefersBar(slices.map((s) => s.value))
  const current = slices.find((s) => s.id === hovered) ?? slices.find((s) => s.id === picked) ?? slices[0]

  const chartLabel = slices.length
    ? `Reparto por ${byProject ? 'proyecto' : 'etiqueta'}. Mayor parte: ${slices[0].label}, ${percent(slices[0].value / sum)}`
    : ''
  const pick = (id: string) => {
    setPicked(id)
    haptic.light()
  }
  const switchTo = (g: 'projects' | 'tags') => {
    setPicked(null)
    setHovered(null)
    setExpanded(null)
    setShowAll(false)
    onGroup(g)
  }
  const mark = (s: DonutSlice) => {
    const icon = byProject ? lk.project(s.id)?.icon?.trim() : tagIcon(lk, s.id)
    const color = byProject ? lk.project(s.id)?.color : lk.tag(s.id)?.color
    if (icon) return <ActivityMark icon={icon} color={color} size={20} />
    return byProject ? <ProjectMark swatch={s.id === NO_PROJECT ? 'slate' : lk.swatch(s.id)} /> : <Icon name="sell" size={18} />
  }

  return (
    <section className={`report-section report-group${legend ? ' rd-group' : ''}`} aria-labelledby="group-title">
      <div className="report-group-head">
        <h2 id="group-title" className="report-section-title">
          Agrupar por
        </h2>
        <div className="cw-segments cw-segments--sm" role="group" aria-labelledby="group-title">
          <button type="button" aria-pressed={byProject} onClick={() => switchTo('projects')}>
            Proyectos
          </button>
          <button type="button" aria-pressed={!byProject} onClick={() => switchTo('tags')}>
            Etiquetas
          </button>
        </div>
      </div>
      {!current ? (
        <p className="muted report-group-empty">Ningún registro de este periodo lleva etiquetas.</p>
      ) : (
        <>
          {rawSum <= 0 ? null : bar ? (
            <div className="pbar-block">
              <p className="pbar-reading">
                <span className="cw-metric pbar-pct">{percent(current.value / sum)}</span>
                <span className="pbar-name">{current.label}</span>
              </p>
              <ProportionBar slices={slices} activeId={current.id} label={chartLabel} onActive={setHovered} onPick={pick} />
            </div>
          ) : (
            <Donut slices={slices} activeId={current.id} label={chartLabel} onActive={setHovered} onPick={pick}>
              <span className="donut-pct cw-metric">{percent(current.value / sum)}</span>
              <span className="donut-name">{current.label}</span>
            </Donut>
          )}
          {!byProject && <p className="report-section-hint report-group-note">Un registro con varias etiquetas cuenta en cada una.</p>}
          <ul className="breakdown">
            {(legend && !showAll ? slices.slice(0, DESK_LEGEND_MAX) : slices).map((s) => {
              const open = expandable && expanded === s.id
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    className="breakdown-row"
                    data-active={s.id === current.id ? 'true' : undefined}
                    aria-expanded={expandable ? open : undefined}
                    aria-pressed={expandable ? undefined : s.id === current.id}
                    onMouseEnter={() => setHovered(s.id)}
                    onMouseLeave={() => setHovered(null)}
                    onClick={() => {
                      pick(s.id)
                      if (expandable) setExpanded(open ? null : s.id)
                    }}
                  >
                    <span className="breakdown-key" style={{ background: s.ink }} aria-hidden="true" />
                    {mark(s)}
                    <span className="breakdown-name">{s.label}</span>
                    <span className="cw-metric breakdown-pct">{percent(s.value / sum)}</span>
                    <span className="cw-timer breakdown-value">{rowTotal(s.value, df)}</span>
                    {expandable && <Icon name={open ? 'expand_less' : 'expand_more'} size={20} />}
                  </button>
                  {open && (
                    <ul className="breakdown-children">
                      {report.projects
                        .find((p) => p.id === s.id)
                        ?.children.map((t) => (
                          <li key={t.id}>
                            <span className="breakdown-name">{t.id === NO_PROJECT ? 'Sin tarea' : lk.taskName(t.id) || 'Tarea eliminada'}</span>
                            <span className="cw-timer breakdown-value">{rowTotal(t.ms, df)}</span>
                          </li>
                        ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
          {legend && slices.length > DESK_LEGEND_MAX && (
            <button type="button" className="cw-button btn-outline rd-group-more" aria-expanded={showAll} onClick={() => (setShowAll((v) => !v), haptic.light())}>
              <Icon name={showAll ? 'expand_less' : 'expand_more'} size={20} />
              {showAll ? 'Mostrar menos' : `Ver ${slices.length - DESK_LEGEND_MAX} más`}
            </button>
          )}
        </>
      )}
    </section>
  )
}

/** Body of the «Periodo» sheet. Presets apply at once; a custom range waits for «Aplicar». */
function PeriodPanel({
  period,
  options,
  customFrom,
  customTo,
  tz,
  onPick,
  onCustom,
}: {
  period: Period
  options: Array<{ id: Period; label: string; hint: string }>
  customFrom: string
  customTo: string
  tz: string
  onPick: (p: Period) => void
  onCustom: (from: string, to: string) => void
}) {
  const [custom, setCustom] = useState(period === 'custom')
  const [a, setA] = useState(customFrom)
  const [b, setB] = useState(customTo)
  const invalid = a > b
  return (
    <div className="report-period-panel" data-dirty={custom && (a !== customFrom || b !== customTo) ? 'true' : 'false'}>
      <div className="report-period-list" role="group" aria-label="Periodo">
        {options.map((o) => (
          <button key={o.id} type="button" aria-pressed={!custom && period === o.id} onClick={() => onPick(o.id)}>
            <span className="report-period-name">{o.label}</span>
            <span className="report-period-hint">{o.hint}</span>
            {!custom && period === o.id && <Icon name="check" size={20} />}
          </button>
        ))}
        <button type="button" aria-pressed={custom} aria-expanded={custom} onClick={() => (setCustom(true), haptic.light())}>
          <span className="report-period-name">Personalizado</span>
          <span className="report-period-hint">{custom && invalid ? 'Elige las fechas' : shortRange(a, b)}</span>
          {custom && <Icon name="check" size={20} />}
        </button>
      </div>
      {custom && (
        <div className="report-period-custom">
          <label className="field">
            <span className="field-label">Desde</span>
            <input className="input" type="date" value={a} onChange={(e) => e.target.value && setA(e.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">Hasta</span>
            <input className="input" type="date" value={b} aria-invalid={invalid || undefined} onChange={(e) => e.target.value && setB(e.target.value)} />
          </label>
          {invalid && (
            <p className="field-error" role="alert">
              La fecha final no puede ser anterior a la inicial.
            </p>
          )}
          <button type="button" className="cw-button" disabled={invalid} onClick={() => onCustom(a, b)}>
            Aplicar
          </button>
        </div>
      )}
      <p className="report-period-tz">
        <Icon name="public" size={18} />
        <span>
          Zona horaria: {tz.replace(/_/g, ' ')} ({tzBadge(tz)})
        </span>
      </p>
    </div>
  )
}

/** Exports of the current selection, CSV and JSON: a sheet on phones, an anchored menu elsewhere. */
function ExportMenu({ disabled, compact, onCsv, onJson }: { disabled: boolean; compact: boolean; onCsv: () => void; onJson: () => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open || compact) return
    const onDoc = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      ref.current?.querySelector<HTMLButtonElement>('.report-export-btn')?.focus()
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    requestAnimationFrame(() => ref.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus())
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, compact])
  const pick = (fn: () => void) => {
    setOpen(false)
    fn()
  }
  return (
    <div className="report-export" ref={ref}>
      <button
        type="button"
        className="report-pill report-export-btn"
        aria-haspopup={compact ? 'dialog' : 'menu'}
        aria-expanded={open}
        aria-label="Exportar"
        title="Exportar"
        disabled={disabled}
        onClick={() => (setOpen((o) => !o), haptic.light())}
      >
        <Icon name="download" size={20} />
        {!compact && 'Exportar'}
      </button>
      {compact && (
        <Sheet open={open} onClose={() => setOpen(false)} title="Exportar">
          <div className="report-period-panel">
            <div className="report-period-list">
              <button type="button" onClick={() => pick(onCsv)}>
                <span className="report-period-name">CSV</span>
                <span className="report-period-hint">Registros filtrados</span>
                <Icon name="table" size={20} />
              </button>
              <button type="button" onClick={() => pick(onJson)}>
                <span className="report-period-name">JSON</span>
                <span className="report-period-hint">Totales y desgloses</span>
                <Icon name="data_object" size={20} />
              </button>
            </div>
          </div>
        </Sheet>
      )}
      {!compact && open && (
        <div
          className="menu report-export-menu"
          role="menu"
          aria-label="Exportar selección"
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
            e.preventDefault()
            const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])]
            const i = items.indexOf(document.activeElement as HTMLButtonElement)
            items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
          }}
        >
          <button type="button" role="menuitem" onClick={() => pick(onCsv)}>
            <Icon name="table" size={20} /> CSV
            <span className="muted small">Registros filtrados</span>
          </button>
          <button type="button" role="menuitem" onClick={() => pick(onJson)}>
            <Icon name="data_object" size={20} /> JSON
            <span className="muted small">Totales y desgloses</span>
          </button>
        </div>
      )}
    </div>
  )
}

/** Emoji / symbol of a tag when the catalog carries one. */
function tagIcon(lk: Lookup, id: string): string | null {
  const t = lk.tag(id) as (Tag & { icon?: string | null }) | undefined
  return t?.icon?.trim() || null
}

// ---------------------------------------------------------------------------
// «Evidencias»
// ---------------------------------------------------------------------------

const EVIDENCE_PAGE = 12

const asMeta = (it: EvidenceItem): AttachmentMeta => ({
  id: it.id,
  entry_id: it.entry_id,
  project_id: it.project_id ?? null,
  name: it.filename,
  filename: it.filename,
  mime_type: it.mime_type,
  content_type: it.mime_type,
  size_bytes: it.size_bytes,
  created_at: it.created_at,
})

/**
 * Closed by default at the very end of Reportes: nothing is fetched or decoded until it
 * opens. Then 12 files per page for the current range and filters, newest entry first,
 * with «Ver más». A filter change, or any data change (a file uploaded or deleted bumps
 * `dataVersion`), aborts and ignores the stale request.
 */
function Evidence({
  fromKey,
  toKey,
  tz,
  tf,
  projectIds,
  tagIds,
  lk,
  description = '',
}: {
  fromKey: string
  toKey: string
  tz: string
  tf: TimeFormat
  projectIds: string[]
  tagIds: string[]
  lk: Lookup
  /** Desktop description search: the server does not know it, so loaded pages are narrowed here. */
  description?: string
}) {
  const { dataVersion } = useApp()
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<EvidenceItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [status, setStatus] = useState<'idle' | 'loading' | 'more' | 'ready' | 'error'>('idle')
  const [error, setError] = useState<string | null>(null)
  const [viewing, setViewing] = useState<AttachmentMeta | null>(null)
  const inflight = useRef<AbortController | null>(null)
  const filterKey = JSON.stringify([fromKey, toKey, tz, [...projectIds].sort(), [...tagIds].sort(), dataVersion])
  const loadedKey = useRef<string | null>(null)
  const shownItems = description ? items.filter((it) => matchesDescription({ description: it.entry_description ?? '' }, description)) : items

  const load = useCallback(
    (next: string | null) => {
      inflight.current?.abort()
      const ctl = new AbortController()
      inflight.current = ctl
      setStatus(next ? 'more' : 'loading')
      setError(null)
      if (!next) {
        setItems([])
        setCursor(null)
      }
      const q: EvidenceQuery = {
        from: fromKey,
        to: toKey,
        project_ids: projectIds.filter((id) => id !== NO_PROJECT),
        tag_ids: tagIds,
        include_unassigned: projectIds.includes(NO_PROJECT),
        cursor: next,
        limit: EVIDENCE_PAGE,
      }
      api.reportAttachments(q, { signal: ctl.signal }).then(
        (page) => {
          if (ctl.signal.aborted || inflight.current !== ctl) return
          inflight.current = null
          setItems((prev) => {
            const seen = new Set(next ? prev.map((x) => x.id) : [])
            return [...(next ? prev : []), ...page.items.filter((x) => !seen.has(x.id))]
          })
          setCursor(page.next_cursor ?? null)
          setStatus('ready')
        },
        (e) => {
          if (ctl.signal.aborted || inflight.current !== ctl) return
          inflight.current = null
          setError(errorMessage(e))
          setStatus('error')
          haptic.error()
        },
      )
    },
    // filterKey captures every input of the query.
    [filterKey],
  )

  // First page on the first open; again when the range or filters changed since the
  // last load (immediately while open, otherwise on the next open).
  useEffect(() => {
    if (!open) return
    if (loadedKey.current === filterKey) return
    loadedKey.current = filterKey
    load(null)
  }, [open, filterKey, load])

  useEffect(() => () => inflight.current?.abort(), [])

  const openEntry = (id: string) => {
    if (!findEntry(id)) {
      showSnack('Ese registro ya no está disponible.')
      return
    }
    haptic.light()
    openEditor({ entryId: id })
  }

  return (
    <details
      className="report-section mm-evidence"
      onToggle={(e) => {
        const o = (e.currentTarget as HTMLDetailsElement).open
        setOpen(o)
        if (!o) {
          inflight.current?.abort()
          inflight.current = null
          if (status === 'loading' || status === 'more') {
            loadedKey.current = null
            setStatus('idle')
          }
        }
      }}
    >
      <summary className="mm-evidence-summary">
        <Icon name="perm_media" size={20} />
        <span className="mm-evidence-title">Evidencias</span>
        {open && shownItems.length > 0 && (
          <span className="count-badge cw-metric">
            {shownItems.length}
            {cursor ? '+' : ''}
          </span>
        )}
        <Icon name="expand_more" size={20} className="mm-evidence-chevron" />
      </summary>
      {open && (
        <div aria-live="polite" aria-busy={status === 'loading' || status === 'more' || undefined}>
          {status === 'loading' && <p className="muted mm-evidence-state">Cargando archivos…</p>}
          {status === 'error' && items.length === 0 && (
            <div className="mm-evidence-state" role="alert">
              <p className="form-error">No se pudieron cargar las evidencias. {error}</p>
              <button type="button" className="cw-button" data-tone="tonal" onClick={() => load(null)}>
                <Icon name="refresh" size={20} /> Reintentar
              </button>
            </div>
          )}
          {status === 'ready' && shownItems.length === 0 && (
            <div className="mm-evidence-state">
              <p className="muted">Sin fotos, audios ni archivos en los registros de este periodo y filtros.</p>
            </div>
          )}
          {shownItems.length > 0 && (
            <ul className="mm-evidence-grid">
              {shownItems.map((it) => {
                const meta = asMeta(it)
                const ms = Date.parse(it.entry_start_at)
                const key = dayKey(ms, tz)
                const title = it.entry_description || 'Registro sin descripción'
                const mark = it.project_id ? lk.project(it.project_id) : undefined
                return (
                  <li key={it.id} className="mm-evidence-card">
                    <button type="button" className="mm-evidence-open" aria-label={`Abrir ${it.filename}`} onClick={() => (setViewing(meta), haptic.light())}>
                      <Thumb att={meta} />
                    </button>
                    <div className="mm-evidence-body">
                      <span className="mm-evidence-name" title={it.filename}>
                        {it.filename || 'Archivo sin nombre'}
                      </span>
                      {isAudio(meta) && <AudioPill att={meta} />}
                      <span className="mm-evidence-meta">
                        <time dateTime={it.entry_start_at}>
                          {fmtDayMonth(key)} · {fmtTime(ms, tz, tf)}
                        </time>
                        {it.entry_type === 'planned' && <span> · Planificado</span>}
                        {!isAudio(meta) && <span className="cw-metric"> · {fmtBytes(it.size_bytes)}</span>}
                      </span>
                      <button type="button" className="mm-evidence-entry" onClick={() => openEntry(it.entry_id)}>
                        {mark?.icon?.trim() ? <ActivityMark icon={mark.icon} color={mark.color} size={14} /> : <Icon name="schedule" size={14} />}
                        <span>{title}</span>
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
          {items.length > 0 && (cursor || status === 'more' || status === 'error') && (
            <div className="mm-evidence-foot">
              {status === 'error' && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              <button type="button" className="cw-button mm-evidence-more" data-tone="tonal" disabled={status === 'more'} onClick={() => load(cursor)}>
                <Icon name={status === 'error' ? 'refresh' : 'expand_more'} size={20} />
                {status === 'more' ? 'Cargando…' : status === 'error' ? 'Reintentar' : 'Ver más'}
              </button>
            </div>
          )}
          <p className="muted small">Los archivos no se incluyen en las exportaciones CSV ni JSON.</p>
        </div>
      )}
      <AttachmentViewer
        att={viewing}
        onClose={() => setViewing(null)}
        footerExtra={
          viewing?.entry_id ? (
            <button
              type="button"
              className="cw-button btn-outline"
              onClick={() => {
                const id = viewing.entry_id!
                setViewing(null)
                openEntry(id)
              }}
            >
              <Icon name="edit_note" size={20} /> Ver registro
            </button>
          ) : undefined
        }
      />
    </details>
  )
}
