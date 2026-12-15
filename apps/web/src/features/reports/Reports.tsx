import { useEffect, useMemo, useRef, useState } from 'react'
import { buildReport, entriesToCsv, filterEntries, NO_PROJECT } from '../../lib/analytics'
import { api, downloadBlob, errorMessage } from '../../lib/api'
import { useLookup } from '../../lib/lookup'
import { storage } from '../../lib/storage'
import { entriesBetween, loadEntries, showSnack, useApp } from '../../lib/store'
import { addDays, endOfDay, fmtDateKey, fmtDayMonth, fmtDuration, monthStartKey, parseKey, startOfDay, todayKey, weekStartKey } from '../../lib/time'
import { swatchVar } from '../../lib/colors'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { ProjectMark } from '../../components/ProjectMark'
import { Sheet } from '../../components/Sheet'
import { useCompact } from '../deck/useMedia'
import { Heatmap, StackedBars } from './Charts'

type Preset = 'week' | '7d' | 'month' | '30d' | 'custom'
const PRESETS: Array<{ id: Preset; label: string }> = [
  { id: 'week', label: 'Esta semana' },
  { id: '7d', label: 'Últimos 7 días' },
  { id: 'month', label: 'Este mes' },
  { id: '30d', label: 'Últimos 30 días' },
  { id: 'custom', label: 'Personalizado' },
]
const FOCUS = [25, 30, 45, 60, 90] as const
const DEFAULT_FOCUS = 30

interface FilterDraft {
  preset: Preset
  customFrom: string
  customTo: string
  focusMins: number
  projectIds: string[]
  tagIds: string[]
}

export function Reports() {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const tz = app.settings.timezone
  const df = app.settings.duration_format
  const today = todayKey(tz)
  const [preset, setPreset] = useState<Preset>(() => storage.getUi<Preset>('reports.preset', 'week'))
  const [customFrom, setCustomFrom] = useState(addDays(today, -13))
  const [customTo, setCustomTo] = useState(today)
  const [focusMins, setFocusMins] = useState<number>(() => storage.getUi<number>('reports.focus', 30))
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [tagIds, setTagIds] = useState<string[]>([])
  const [expanded, setExpanded] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [draft, setDraft] = useState<FilterDraft | null>(null)
  const compact = useCompact()

  const openFilters = () => {
    setDraft({ preset, customFrom, customTo, focusMins, projectIds, tagIds })
    setFiltersOpen(true)
  }
  const closeFilters = () => {
    setFiltersOpen(false)
    setDraft(null)
  }
  const applyFilters = () => {
    if (draft) {
      setPreset(draft.preset)
      storage.setUi('reports.preset', draft.preset)
      setCustomFrom(draft.customFrom)
      setCustomTo(draft.customTo)
      setFocusMins(draft.focusMins)
      storage.setUi('reports.focus', draft.focusMins)
      setProjectIds(draft.projectIds)
      setTagIds(draft.tagIds)
    }
    closeFilters()
  }

  const [fromKey, toKey] = useMemo((): [string, string] => {
    switch (preset) {
      case 'week': {
        const s = weekStartKey(today, app.settings.week_start)
        return [s, addDays(s, 6)]
      }
      case '7d':
        return [addDays(today, -6), today]
      case 'month': {
        const s = monthStartKey(today)
        return [s, addDays(monthStartKey(addDays(s, 32)), -1)]
      }
      case '30d':
        return [addDays(today, -29), today]
      default:
        return customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom]
    }
  }, [preset, today, customFrom, customTo, app.settings.week_start])

  const from = startOfDay(fromKey, tz)
  const to = endOfDay(toKey, tz)

  useEffect(() => {
    void loadEntries(from, to)
  }, [from, to, app.dataVersion])

  const entries = useMemo(() => entriesBetween(app, from, to), [app, from, to])
  const report = useMemo(
    () => buildReport(entries, { fromKey, toKey, tz, focusMins, projectIds, tagIds }),
    [entries, fromKey, toKey, tz, focusMins, projectIds, tagIds],
  )

  const toggleIn = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  const activeFilters = projectIds.length + tagIds.length
  const presetLabel = PRESETS.find((p) => p.id === preset)?.label ?? ''

  const exportCsv = async () => {
    setExporting(true)
    const name = `chronoweave_${fromKey}_${toKey}.csv`
    try {
      if (!projectIds.length && !tagIds.length) {
        try {
          downloadBlob(await api.exportCsv({ from: fromKey, to: toKey }), name)
          return
        } catch {
          /* fall back to the filtered client export below */
        }
      }
      const rows = filterEntries(entries, projectIds, tagIds).sort((a, b) => a.start_time.localeCompare(b.start_time))
      const csv = entriesToCsv(rows, tz, { project: (id) => (id ? lk.projectName(id) : ''), task: lk.taskName, tag: lk.tagName })
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), name)
    } catch (e) {
      showSnack(errorMessage(e), { tone: 'error' })
    } finally {
      setExporting(false)
    }
  }

  const exportJson = () => {
    const sec = (ms: number) => Math.round(ms / 1000)
    const doc = {
      format: 'chronoweave-report',
      range: { from: fromKey, to: toKey, timezone: tz },
      units: 'seconds',
      filters: { projects: projectIds.map((id) => (id === NO_PROJECT ? null : lk.projectName(id))), tags: tagIds.map(lk.tagName) },
      focus_threshold_minutes: focusMins,
      totals: {
        logged: sec(report.totalLogged),
        unique_logged: sec(report.uniqueLogged),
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
  }

  const adherence = report.adherence.ratio
  const maxProject = report.projects[0]?.ms ?? 1

  const filterPanel = draft && (
    <div className="report-filter-panel">
      <div className="filter-group">
        <span className="field-label" id="rf-range">
          Rango
        </span>
        <div className="cw-segments cw-segments--sm" role="group" aria-labelledby="rf-range">
          {PRESETS.map((p) => (
            <button key={p.id} type="button" aria-pressed={draft.preset === p.id} onClick={() => setDraft({ ...draft, preset: p.id })}>
              {draft.preset === p.id && <Icon name="check" size={18} />}
              {p.label}
            </button>
          ))}
        </div>
        {draft.preset === 'custom' && (
          <div className="field-row">
            <label className="field">
              <span className="field-label">Desde</span>
              <input className="input" type="date" value={draft.customFrom} onChange={(e) => e.target.value && setDraft({ ...draft, customFrom: e.target.value })} />
            </label>
            <label className="field">
              <span className="field-label">Hasta</span>
              <input className="input" type="date" value={draft.customTo} onChange={(e) => e.target.value && setDraft({ ...draft, customTo: e.target.value })} />
            </label>
          </div>
        )}
      </div>
      <div className="filter-group">
        <span className="field-label" id="rf-focus">
          Enfoque profundo desde
        </span>
        <div className="cw-segments cw-segments--sm report-focus-presets" role="group" aria-labelledby="rf-focus">
          {FOCUS.map((m) => (
            <button key={m} type="button" aria-pressed={draft.focusMins === m} onClick={() => setDraft({ ...draft, focusMins: m })}>
              {draft.focusMins === m && <Icon name="check" size={18} />}
              {m}m
            </button>
          ))}
        </div>
      </div>
      {app.catalog.projects.length > 0 && (
        <div className="filter-group">
          <span className="field-label">Proyectos</span>
          <div className="chip-row">
            {lk.projects.map((p) => (
              <button key={p.id} type="button" className="cw-chip" aria-pressed={draft.projectIds.includes(p.id)} onClick={() => setDraft({ ...draft, projectIds: toggleIn(draft.projectIds, p.id) })}>
                {draft.projectIds.includes(p.id) && <Icon name="check" size={18} />}
                <ProjectMark swatch={lk.swatch(p.id)} size="sm" /> {p.name}
              </button>
            ))}
            <button
              type="button"
              className="cw-chip"
              aria-pressed={draft.projectIds.includes(NO_PROJECT)}
              onClick={() => setDraft({ ...draft, projectIds: toggleIn(draft.projectIds, NO_PROJECT) })}
            >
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
              <button key={t.id} type="button" className="cw-chip" aria-pressed={draft.tagIds.includes(t.id)} onClick={() => setDraft({ ...draft, tagIds: toggleIn(draft.tagIds, t.id) })}>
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
        onClick={() => draft && setDraft({ ...draft, preset: 'week', focusMins: DEFAULT_FOCUS, projectIds: [], tagIds: [] })}
      >
        Limpiar
      </button>
      <span className="spacer" />
      <button type="button" className="cw-button" onClick={applyFilters}>
        Aplicar
      </button>
    </>
  )

  return (
    <div className="page page--wide reports">
      <header className="page-head">
        <div>
          <h1 className="page-title">Reportes</h1>
          <p className="page-sub">Tiempo único, enfoque y adherencia al plan del rango elegido.</p>
        </div>
      </header>

      <div className="report-bar" role="region" aria-label="Filtros activos">
        <dl className="report-summary">
          <div>
            <dt className="sr-only">Rango</dt>
            <dd>
              <Icon name="date_range" size={18} />
              <span>
                <strong>{presetLabel}</strong>{' '}
                <span className="report-summary-dates">
                  {compact ? shortRange(fromKey, toKey) : `${fmtDateKey(fromKey, app.settings.date_format)} – ${fmtDateKey(toKey, app.settings.date_format)}`}
                </span>
              </span>
            </dd>
          </div>
          <div className="report-summary-tz">
            <dt className="sr-only">Zona</dt>
            <dd>
              <Icon name="public" size={18} />
              {tz}
            </dd>
          </div>
          <div>
            <dt className="sr-only">Umbral de enfoque</dt>
            <dd>
              <Icon name="center_focus_strong" size={18} />
              Enfoque ≥ <span className="cw-metric">{focusMins}</span> min
            </dd>
          </div>
          {activeFilters > 0 && (
            <div>
              <dt className="sr-only">Filtros</dt>
              <dd>
                <Icon name="filter_alt" size={18} />
                <span className="cw-metric">{activeFilters}</span> {activeFilters === 1 ? 'filtro' : 'filtros'}
              </dd>
            </div>
          )}
        </dl>
        <div className="report-bar-actions">
          <button
            type="button"
            className="cw-button"
            data-tone="tonal"
            aria-expanded={!compact ? filtersOpen : undefined}
            aria-controls={!compact ? 'report-filter-drawer' : undefined}
            aria-haspopup={compact ? 'dialog' : undefined}
            onClick={() => (filtersOpen ? closeFilters() : openFilters())}
          >
            <Icon name="tune" size={20} />
            Filtros
            {activeFilters > 0 && <span className="count-badge cw-metric">{activeFilters}</span>}
          </button>
          <ExportMenu disabled={exporting} iconOnly={compact} onCsv={() => void exportCsv()} onJson={exportJson} />
        </div>
      </div>

      {!compact && filtersOpen && (
        <section id="report-filter-drawer" className="report-drawer" aria-label="Editar filtros">
          {filterPanel}
          <div className="report-drawer-foot">{filterActions}</div>
        </section>
      )}
      {compact && (
        <Sheet open={filtersOpen} onClose={closeFilters} title="Filtros" footer={filterActions}>
          {filterPanel}
        </Sheet>
      )}

      <section className="kpis" aria-label="Indicadores">
        <article className="kpi kpi--total cw-card">
          <h2 className="kpi-label">
            <Icon name="schedule" size={20} /> Total registrado
          </h2>
          <p className="kpi-value cw-metric">{fmtDuration(report.totalLogged, df)}</p>
          <p className="kpi-sub muted">
            Tiempo único <span className="cw-metric">{fmtDuration(report.uniqueLogged, df)}</span> · {report.entryCount} registros
          </p>
        </article>
        <article className="kpi cw-card">
          <h2 className="kpi-label">
            <Icon name="center_focus_strong" size={20} /> Enfoque profundo
          </h2>
          <p className="kpi-value cw-metric">{fmtDuration(report.focus.totalMs, df)}</p>
          <p className="kpi-sub muted">
            {report.focus.sessions} {report.focus.sessions === 1 ? 'sesión' : 'sesiones'} de {focusMins} min o más
          </p>
        </article>
        <article className="kpi cw-card">
          <h2 className="kpi-label">
            <Icon name="timelapse" size={20} /> Bloques de enfoque
          </h2>
          <p className="kpi-value cw-metric">{fmtDuration(report.focus.avgMs, df)}</p>
          <p className="kpi-sub muted">
            Promedio · el más largo <span className="cw-metric">{fmtDuration(report.focus.longestMs, df)}</span>
          </p>
        </article>
        <article className="kpi cw-card">
          <h2 className="kpi-label">
            <Icon name="event_available" size={20} /> Plan vs real
          </h2>
          <p className="kpi-value cw-metric">{adherence === null ? 'Sin plan' : `${Math.round(adherence * 100)} %`}</p>
          <p className="kpi-sub muted">
            {adherence === null
              ? 'No hay bloques planificados en el rango'
              : `${fmtDuration(report.adherence.matchedMs, df)} cumplidas de ${fmtDuration(report.adherence.plannedMs, df)} planificadas`}
          </p>
        </article>
        <article className="kpi cw-card">
          <h2 className="kpi-label">
            <Icon name="local_fire_department" size={20} /> Racha productiva
          </h2>
          <p className="kpi-value cw-metric">
            {report.streak.current} {report.streak.current === 1 ? 'día' : 'días'}
          </p>
          <p className="kpi-sub muted">Mejor en el rango: {report.streak.best} {report.streak.best === 1 ? 'día' : 'días'}</p>
        </article>
      </section>

      {report.totalLogged === 0 ? (
        <EmptyState icon="bar_chart" title="Sin tiempo registrado en este rango" body="Cambia el rango o los filtros, o registra tiempo para ver tus patrones." />
      ) : (
        <>
          <section className="cw-card report-block" aria-labelledby="daily-title">
            <h2 id="daily-title" className="section-title">
              Horas por día
            </h2>
            <StackedBars days={report.days} lk={lk} df={df} />
            <ul className="legend">
              {report.projects.map((p) => (
                <li key={p.id}>
                  <ProjectMark swatch={p.id === NO_PROJECT ? 'slate' : lk.swatch(p.id)} size="sm" />
                  {p.id === NO_PROJECT ? 'Sin proyecto' : lk.projectName(p.id)}
                </li>
              ))}
            </ul>
          </section>

          <section className="cw-card report-block" aria-labelledby="heat-title">
            <h2 id="heat-title" className="section-title">
              Mapa de productividad
            </h2>
            <p className="muted small">Día de la semana × hora local ({tz})</p>
            <Heatmap data={report.heatmap} max={report.heatMax} weekStart={app.settings.week_start} df={df} />
          </section>

          <div className="report-split">
            <section className="cw-card report-block" aria-labelledby="proj-title">
              <h2 id="proj-title" className="section-title">
                Proyectos y tareas
              </h2>
              <ul className="breakdown">
                {report.projects.map((p) => {
                  const open = expanded === p.id
                  const swatch = p.id === NO_PROJECT ? 'slate' : lk.swatch(p.id)
                  return (
                    <li key={p.id}>
                      <button type="button" className="breakdown-row" aria-expanded={open} onClick={() => setExpanded(open ? null : p.id)}>
                        <Icon name={open ? 'expand_less' : 'expand_more'} size={20} />
                        <ProjectMark swatch={swatch} />
                        <span className="breakdown-name">{p.id === NO_PROJECT ? 'Sin proyecto' : lk.projectName(p.id)}</span>
                        <span className="cw-metric breakdown-value">{fmtDuration(p.ms, df)}</span>
                        <span className="cw-metric muted breakdown-pct">{Math.round((p.ms / report.totalLogged) * 100)} %</span>
                      </button>
                      <span className="breakdown-track" aria-hidden="true">
                        <span style={{ width: `${(p.ms / maxProject) * 100}%`, background: swatchVar(swatch) }} />
                      </span>
                      {open && (
                        <ul className="breakdown-children">
                          {p.children.map((t) => (
                            <li key={t.id}>
                              <span className="breakdown-child-name">{t.id === NO_PROJECT ? 'Sin tarea' : lk.taskName(t.id)}</span>
                              <span className="cw-metric">{fmtDuration(t.ms, df)}</span>
                              <span className="breakdown-track breakdown-track--sm" aria-hidden="true">
                                <span style={{ width: `${(t.ms / p.ms) * 100}%`, background: swatchVar(swatch) }} />
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
            <section className="cw-card report-block" aria-labelledby="tags-title">
              <h2 id="tags-title" className="section-title">
                Etiquetas
              </h2>
              <p className="muted small">Totales no sumables: un registro puede llevar varias etiquetas.</p>
              {report.tags.length === 0 ? (
                <p className="muted">Sin etiquetas en el rango.</p>
              ) : (
                <ul className="breakdown">
                  {report.tags.map((t) => (
                    <li key={t.id} className="breakdown-row breakdown-row--static">
                      <Icon name="sell" size={18} />
                      <span className="breakdown-name">{lk.tagName(t.id)}</span>
                      <span className="cw-metric breakdown-value">{fmtDuration(t.ms, df)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  )
}

function shortRange(fromKey: string, toKey: string): string {
  if (fromKey === toKey) return fmtDayMonth(fromKey)
  const a = parseKey(fromKey)
  const b = parseKey(toKey)
  return a.m === b.m && a.y === b.y ? `${a.d}–${fmtDayMonth(toKey)}` : `${fmtDayMonth(fromKey)} – ${fmtDayMonth(toKey)}`
}

/** Disclosure menu for exports: CSV and JSON of the current selection only. */
function ExportMenu({ disabled, iconOnly, onCsv, onJson }: { disabled: boolean; iconOnly?: boolean; onCsv: () => void; onJson: () => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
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
  }, [open])
  const pick = (fn: () => void) => {
    setOpen(false)
    fn()
  }
  return (
    <div className="report-export" ref={ref}>
      <button
        type="button"
        className="cw-button report-export-btn"
        data-tone="tonal"
        data-icon-only={iconOnly ? 'true' : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={iconOnly ? 'Exportar' : undefined}
        title="Exportar"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="download" size={20} />
        {!iconOnly && (
          <>
            Exportar
            <Icon name={open ? 'expand_less' : 'expand_more'} size={20} />
          </>
        )}
      </button>
      {open && (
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
