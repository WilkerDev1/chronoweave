import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { api, errorMessage, type ProjectJournal } from '../../lib/api'
import { haptic } from '../../lib/haptics'
import { useLookup } from '../../lib/lookup'
import { renderMarkdown } from '../../lib/markdown'
import { storage } from '../../lib/storage'
import { startTimerGuarded } from '../../lib/singleTimer'
import { entriesBetween, loadEntries, rememberEntry, useApp, useNow } from '../../lib/store'
import { elapsedMs } from '../../lib/timer'
import { addDays, dayKey, endOfDay, fmtBytes, fmtDayMonth, fmtDuration, fmtLongDay, fmtTime, fmtWeekdayShort, parseKey, startOfDay, todayKey } from '../../lib/time'
import { attachmentExt, attachmentMime, attachmentName, attachmentSize, type AttachmentMeta, type Tag, type TimeEntry } from '../../lib/types'
import { swatchVar, type ProjectColor } from '../../lib/colors'
import { ActivityMark, markFor } from '../../components/ActivityMark'
import { openEditor } from '../../components/EntryEditor'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { ProjectLabel, ProjectMark } from '../../components/ProjectMark'
import { Sheet } from '../../components/Sheet'
import { AttachmentStrip, AttachmentViewer, fileIcon, useBlobUrl } from './Attachments'
import { DayClosing } from './DayClosing'
import { DayThread } from './DayThread'
import { journalDays, sliceByDay, type DayRow } from './dayThread'

/** "Todo" scope looks this many days ahead for upcoming planned blocks. */
const UPCOMING_DAYS = 14
/** Upcoming blocks shown before the group collapses behind «Ver N más». */
const UPCOMING_PREVIEW = 2
/** Notes longer than this (or with more than two lines) start collapsed to a two-line excerpt. */
const NOTE_PREVIEW_CHARS = 160
/** How long a located row keeps its outline. */
const LOCATE_MS = 1200

/** DOM id of the row of `entryId` on local day `day` (an entry can span two days). */
const rowDomId = (day: string, entryId: string) => `journal-row-${day}-${entryId}`

/**
 * Planned blocks share the timeline with logged work but never count as done.
 * Past (or ongoing) planned blocks sit in their day, newest first, drawn
 * outlined with a «Planificado» label. Future ones go to a «Próximamente»
 * group above the timeline, soonest first and collapsed to two blocks, so a
 * long agenda never pushes recent work off screen.
 */
export function Journal() {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const tz = app.settings.timezone
  const today = todayKey(tz)
  const [projectId, setProjectId] = useState<string | null>(() => storage.getUi<string | null>('journal.project', null))
  const [tab, setTab] = useState<'entries' | 'files'>('entries')
  const [span, setSpan] = useState(30)
  const [q, setQ] = useState('')
  const [taskId, setTaskId] = useState('')
  const [tagId, setTagId] = useState('')
  const [withFiles, setWithFiles] = useState(false)
  const [showPlanned, setShowPlannedState] = useState(() => storage.getUi<boolean>('journal.planned', true) !== false)
  const [upcomingOpen, setUpcomingOpen] = useState(false)
  const [journal, setJournal] = useState<ProjectJournal | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [openNotes, setOpenNotes] = useState<ReadonlySet<string>>(() => new Set())

  const selectProject = (id: string | null) => {
    setProjectId(id)
    setTaskId('')
    setTab('entries')
    storage.setUi('journal.project', id)
  }

  const setShowPlanned = (v: boolean) => {
    setShowPlannedState(v)
    storage.setUi('journal.planned', v)
  }

  const clearFilters = (withSearch: boolean) => {
    selectProject(null)
    setTagId('')
    setTaskId('')
    setWithFiles(false)
    setShowPlanned(true)
    if (withSearch) setQ('')
    haptic.light()
  }

  const toggleNote = (id: string) =>
    setOpenNotes((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const now = useNow(60_000)
  const from = startOfDay(addDays(today, -span + 1), tz)
  const to = endOfDay(today, tz)
  const ahead = endOfDay(addDays(today, UPCOMING_DAYS), tz)

  useEffect(() => {
    if (projectId) return
    void loadEntries(from, ahead)
  }, [projectId, from, ahead, app.dataVersion])

  useEffect(() => {
    if (!projectId) {
      setJournal(null)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    // Always ask for planned blocks; the «Filtros» switch hides them locally so
    // toggling is instant and needs no refetch.
    api.projects.journal(projectId, { includePlanned: true }).then(
      (j) => alive && setJournal(j),
      (e) => alive && setError(errorMessage(e)),
    ).finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [projectId, app.dataVersion])

  const source: TimeEntry[] = useMemo(() => {
    if (projectId) {
      // Merge fresher local copies (e.g. just-edited notes) over the journal.
      return (journal?.entries ?? []).map((e) => app.entries[e.id] ?? e).filter((e) => !e.deleted_at)
    }
    // Past days plus the upcoming planned window (logged work never lives ahead).
    return entriesBetween(app, from, ahead).filter((e) => e.kind === 'planned' || Date.parse(e.start_time) < to)
  }, [projectId, journal, app, from, to, ahead])

  const term = q.trim().toLowerCase()
  const filtered = source
    .filter((e) => showPlanned || e.kind !== 'planned')
    .filter((e) => !taskId || e.task_id === taskId)
    .filter((e) => !tagId || e.tag_ids.includes(tagId))
    .filter((e) => !withFiles || e.attachments?.length > 0)
    .filter(
      (e) =>
        !term ||
        e.description.toLowerCase().includes(term) ||
        e.notes.toLowerCase().includes(term) ||
        lk.projectName(e.project_id).toLowerCase().includes(term) ||
        lk.taskName(e.task_id).toLowerCase().includes(term),
    )
    .sort((a, b) => b.start_time.localeCompare(a.start_time))

  const isUpcoming = (e: TimeEntry) => e.kind === 'planned' && Date.parse(e.start_time) > now
  const upcoming = filtered.filter(isUpcoming).sort((a, b) => a.start_time.localeCompare(b.start_time))
  const timeline = filtered.filter((e) => !isUpcoming(e))
  const upcomingMs = upcoming.reduce((sum, e) => sum + elapsedMs(e), 0)
  const upcomingShown = upcomingOpen ? upcoming : upcoming.slice(0, UPCOMING_PREVIEW)

  // One row per entry and local day it touches, with the clipped duration; the thread
  // and the day's closing read the same visible (filtered) intervals.
  const groups = journalDays(timeline, tz, now)
  const slicesByDay = sliceByDay(timeline, tz, now)
  const byId = new Map(timeline.map((e) => [e.id, e]))

  const [located, setLocated] = useState<string | null>(null)
  const locateTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(locateTimer.current), [])
  /** Centres the row, focuses its button without another jump and outlines it for 1.2 s. */
  const locate = (entryId: string, day: string) => {
    const el = document.getElementById(rowDomId(day, entryId))
    if (!el) return
    window.clearTimeout(locateTimer.current)
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' })
    el.querySelector<HTMLButtonElement>('.journal-edit')?.focus({ preventScroll: true })
    setLocated(rowDomId(day, entryId))
    locateTimer.current = window.setTimeout(() => setLocated(null), LOCATE_MS)
  }

  const project = lk.project(projectId)
  const projects = lk.projects.filter((p) => !p.archived)
  const tasks = projectId ? lk.tasksOf(projectId) : []
  const activeFilters = (projectId ? 1 : 0) + (tagId ? 1 : 0) + (taskId ? 1 : 0) + (withFiles ? 1 : 0) + (showPlanned ? 0 : 1)
  const filtering = activeFilters > 0 || term.length > 0
  // Only active filters are shown, each removable in one tap.
  const chips: Array<{ key: string; label: string; icon?: string; swatch?: ProjectColor; mark?: { icon: string; color: string | null }; clear: () => void }> = []
  if (project)
    chips.push({
      key: 'project',
      label: project.name,
      swatch: lk.swatch(project.id),
      mark: project.icon?.trim() ? { icon: project.icon.trim(), color: project.color } : undefined,
      clear: () => selectProject(null),
    })
  if (taskId) chips.push({ key: 'task', label: `Tarea · ${lk.taskName(taskId)}`, icon: 'task_alt', clear: () => setTaskId('') })
  if (tagId) {
    const tm = tagMark(tagId)
    chips.push({ key: 'tag', label: lk.tagName(tagId), icon: 'sell', mark: tm ?? undefined, clear: () => setTagId('') })
  }
  if (withFiles) chips.push({ key: 'files', label: 'Con adjuntos', icon: 'attach_file', clear: () => setWithFiles(false) })
  if (!showPlanned) chips.push({ key: 'planned', label: 'Sin planificados', icon: 'event_busy', clear: () => setShowPlanned(true) })
  const kindOf = new Map((journal?.entries ?? []).map((e) => [e.id, e.kind]))
  const files = (journal?.attachments ?? []).filter((a) => showPlanned || !a.entry_id || kindOf.get(a.entry_id) !== 'planned')
  const fileCount = files.length
  const thisYear = parseKey(today).y

  const onTabsKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const next = e.key === 'Home' ? 'entries' : e.key === 'End' ? 'files' : tab === 'entries' ? 'files' : 'entries'
    setTab(next)
    requestAnimationFrame(() => document.getElementById(`journal-tab-${next}`)?.focus())
  }

  return (
    <div className="page page--wide journal">
      <header className="page-head">
        <div>
          <h1 className="page-title">Bitácora</h1>
          <p className="page-sub">{project ? `Diario completo de ${project.name}` : `Últimos ${span} días, del más reciente al más antiguo`}</p>
        </div>
      </header>

      <div className="journal-controls">
        <div className="journal-search" data-files={tab === 'files' ? 'true' : undefined}>
          {tab === 'entries' && (
            <label className="field filter-search">
              <span className="sr-only">Buscar en la bitácora</span>
              <Icon name="search" size={20} />
              <input className="input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar en bitácora…" />
            </label>
          )}
          <button type="button" className="cw-button journal-filters-btn" data-tone="tonal" aria-haspopup="dialog" onClick={() => setFiltersOpen(true)}>
            <Icon name="filter_list" size={20} />
            Filtros
            {activeFilters > 0 && (
              <span className="count-badge cw-metric">
                {activeFilters}
                <span className="sr-only"> activos</span>
              </span>
            )}
          </button>
        </div>

        {chips.length > 0 && (
          <ul className="journal-active" aria-label="Filtros activos">
            {chips.map((c) => (
              <li key={c.key}>
                <button
                  type="button"
                  className="cw-chip journal-active-chip"
                  aria-label={`Quitar filtro: ${c.label}`}
                  onClick={() => {
                    c.clear()
                    haptic.light()
                  }}
                >
                  {c.mark ? (
                    <ActivityMark icon={c.mark.icon} color={c.mark.color} size={18} />
                  ) : c.swatch ? (
                    <ProjectMark swatch={c.swatch} size="sm" />
                  ) : (
                    c.icon && <Icon name={c.icon} size={18} />
                  )}
                  <span className="journal-active-label">{c.label}</span>
                  <Icon name="close" size={18} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {tab === 'entries' && (
          <p className="sr-only" aria-live="polite">
            {filtered.length} {filtered.length === 1 ? 'resultado' : 'resultados'}
          </p>
        )}

        {projectId && (
          <div className="cw-segments journal-tabs" role="tablist" aria-label="Contenido del proyecto" onKeyDown={onTabsKey}>
            <button
              id="journal-tab-entries"
              type="button"
              role="tab"
              aria-selected={tab === 'entries'}
              aria-controls="journal-panel"
              tabIndex={tab === 'entries' ? 0 : -1}
              onClick={() => setTab('entries')}
            >
              <Icon name="menu_book" size={20} filled={tab === 'entries'} /> Entradas
              <span className="count-badge cw-metric">{source.filter((e) => showPlanned || e.kind !== 'planned').length}</span>
            </button>
            <button
              id="journal-tab-files"
              type="button"
              role="tab"
              aria-selected={tab === 'files'}
              aria-controls="journal-panel"
              tabIndex={tab === 'files' ? 0 : -1}
              onClick={() => setTab('files')}
            >
              <Icon name="folder" size={20} filled={tab === 'files'} /> Archivos
              <span className="count-badge cw-metric">{fileCount}</span>
            </button>
          </div>
        )}

      </div>

      <div id="journal-panel" role={projectId ? 'tabpanel' : undefined} aria-labelledby={projectId ? `journal-tab-${tab}` : undefined} className="journal-panel">
        {tab === 'files' && projectId ? (
          <FilesList attachments={files} entries={journal?.entries ?? []} onShowEntries={() => setTab('entries')} />
        ) : (
          <>
            {loading && <p className="muted">Cargando diario…</p>}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}

            {upcoming.length > 0 && (
              <section className="journal-upcoming" aria-labelledby="journal-upcoming-title">
                <h2 id="journal-upcoming-title" className="journal-date journal-upcoming-title">
                  <Icon name="event_upcoming" size={24} />
                  Próximamente
                  {!projectId && <span className="journal-upcoming-span">próximos {UPCOMING_DAYS} días</span>}
                </h2>
                <p className="journal-upcoming-sum">
                  <span className="cw-metric">{fmtDuration(upcomingMs, app.settings.duration_format)}</span> planificado en{' '}
                  <span className="cw-metric">{upcoming.length}</span> {upcoming.length === 1 ? 'bloque' : 'bloques'} · no suma al tiempo registrado
                </p>
                <ul className="journal-upcoming-list" id="journal-upcoming-list">
                  {upcomingShown.map((e) => renderUpcoming(e))}
                </ul>
                {upcoming.length > UPCOMING_PREVIEW && (
                  <button
                    type="button"
                    className="text-btn journal-upcoming-toggle"
                    aria-expanded={upcomingOpen}
                    aria-controls="journal-upcoming-list"
                    onClick={() => setUpcomingOpen((o) => !o)}
                  >
                    <Icon name={upcomingOpen ? 'expand_less' : 'expand_more'} size={20} />
                    {upcomingOpen ? 'Ver menos' : `Ver ${upcoming.length - UPCOMING_PREVIEW} más`}
                  </button>
                )}
              </section>
            )}

            {!loading && groups.length === 0 ? (
              upcoming.length === 0 &&
              !error &&
              (filtering ? (
                <EmptyState
                  icon="search_off"
                  title="Sin coincidencias"
                  body="Ningún registro coincide con la búsqueda o los filtros."
                  action={
                    <button type="button" className="cw-button" data-tone="tonal" onClick={() => clearFilters(true)}>
                      <Icon name="filter_alt_off" size={20} /> Limpiar filtros
                    </button>
                  }
                />
              ) : (
                <EmptyState
                  icon="menu_book"
                  title={`Nada en los últimos ${span} días`}
                  body="Lo que registres, con sus notas y adjuntos, aparecerá aquí agrupado por día."
                  action={
                    <button type="button" className="cw-button" data-tone="tonal" onClick={() => (setSpan((v) => v + 30), haptic.light())}>
                      <Icon name="history" size={20} /> Buscar días anteriores
                    </button>
                  }
                />
              ))
            ) : (
              <div className="journal-days">
                {groups.map(([k, list]) => {
                  const y = parseKey(k).y
                  const full = `${fmtLongDay(k)} de ${y}`
                  const daySlices = slicesByDay.get(k) ?? []
                  return (
                    <section key={k} className="journal-day" aria-label={full}>
                      <h2 className="journal-date">
                        <time dateTime={k} aria-label={full}>
                          {y === thisYear ? fmtLongDay(k) : full}
                        </time>
                      </h2>
                      {daySlices.length > 0 && (
                        <DayThread
                          day={k}
                          dayLabel={full}
                          tz={tz}
                          slices={daySlices}
                          entries={byId}
                          lk={lk}
                          now={now}
                          filtering={filtering}
                          timeFormat={app.settings.time_format}
                          durationFormat={app.settings.duration_format}
                          onLocate={locate}
                        />
                      )}
                      <ul className="journal-entries">{list.map((r) => renderEntry(r))}</ul>
                      {k === today && daySlices.length > 0 && (
                        <DayClosing
                          slices={daySlices}
                          entries={byId}
                          tz={tz}
                          now={now}
                          filtering={filtering}
                          timeFormat={app.settings.time_format}
                          durationFormat={app.settings.duration_format}
                          onAddNote={openEntry}
                        />
                      )}
                    </section>
                  )
                })}
              </div>
            )}
            {!projectId && groups.length > 0 && (
              <button type="button" className="cw-button journal-more" data-tone="tonal" onClick={() => setSpan((s) => s + 30)}>
                <Icon name="history" size={20} /> Cargar 30 días más
              </button>
            )}
          </>
        )}
      </div>

      <Sheet
        open={filtersOpen}
        onClose={() => setFiltersOpen(false)}
        title="Filtros"
        footer={
          <>
            <button
              type="button"
              className="cw-button btn-outline"
              disabled={!activeFilters}
              onClick={() => clearFilters(false)}
            >
              Limpiar
            </button>
            <span className="spacer" />
            <button type="button" className="cw-button" onClick={() => setFiltersOpen(false)}>
              Ver {filtered.length} {filtered.length === 1 ? 'resultado' : 'resultados'}
            </button>
          </>
        }
      >
        <div className="form-stack">
          <label className="field">
            <span className="field-label">Proyecto</span>
            <select
              className="input"
              value={projectId ?? ''}
              onChange={(e) => {
                selectProject(e.target.value || null)
                haptic.light()
              }}
            >
              <option value="">Todos los proyectos</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Etiqueta</span>
            <select className="input" value={tagId} onChange={(e) => (setTagId(e.target.value), haptic.light())}>
              <option value="">Todas las etiquetas</option>
              {app.catalog.tags.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          {projectId ? (
            <label className="field">
              <span className="field-label">Tarea</span>
              <select className="input" value={taskId} onChange={(e) => (setTaskId(e.target.value), haptic.light())} disabled={!tasks.length}>
                <option value="">{tasks.length ? 'Todas las tareas' : 'Este proyecto no tiene tareas'}</option>
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="muted small">Elige un proyecto para filtrar también por tarea.</p>
          )}
          <label className="switch journal-switch">
            <input type="checkbox" role="switch" checked={withFiles} onChange={(e) => (setWithFiles(e.target.checked), haptic.light())} />
            <Icon name="attach_file" size={20} /> Solo con adjuntos
          </label>
          <label className="switch journal-switch">
            <input type="checkbox" role="switch" checked={showPlanned} onChange={(e) => (setShowPlanned(e.target.checked), haptic.light())} />
            <Icon name="event" size={20} /> Mostrar bloques planificados
          </label>
          <p className="muted small">El tiempo planificado nunca suma a tus totales, objetivos ni informes.</p>
        </div>
      </Sheet>
    </div>
  )

  /** Emoji / symbol of a tag, when the catalog carries one. */
  function tagMark(id: string): { icon: string; color: string | null } | null {
    const t = lk.tag(id) as (Tag & { icon?: string | null }) | undefined
    const icon = t?.icon?.trim()
    return icon ? { icon, color: t?.color ?? null } : null
  }

  /** «Continuar»: a new live timer with the same description and assignments (no notes, no files). */
  function continueEntry(e: TimeEntry) {
    void startTimerGuarded({
      description: e.description,
      project_id: e.project_id ?? null,
      task_id: e.task_id ?? null,
      tag_ids: [...e.tag_ids],
      quick_activity_id: e.quick_activity_id ?? null,
    })
  }

  function openEntry(e: TimeEntry) {
    rememberEntry(e)
    openEditor({ entryId: e.id })
  }

  /** Compact row: future plans stay one line each so they never push recent work away. */
  function renderUpcoming(e: TimeEntry) {
    const title = e.description || 'Sin descripción'
    const key = dayKey(Date.parse(e.start_time), tz)
    const fmt = (iso: string) => fmtTime(Date.parse(iso), tz, app.settings.time_format)
    const task = lk.taskName(e.task_id)
    const files = e.attachments?.length ?? 0
    return (
      <li key={e.id} className="journal-upcoming-item" data-kind="planned" style={{ ['--ink' as string]: swatchVar(lk.swatch(e.project_id)) }}>
        <button type="button" className="journal-upcoming-row" onClick={() => openEntry(e)}>
          <Icon name="event" size={20} className="journal-upcoming-glyph" />
          <span className="journal-upcoming-main">
            <span className="journal-upcoming-when">
              <span className="journal-upcoming-kind">Planificado</span> ·{' '}
              <time dateTime={key}>
                {fmtWeekdayShort(key)} {fmtDayMonth(key)}
              </time>{' '}
              · <span className="journal-upcoming-range">{fmt(e.start_time)}–{e.end_time ? fmt(e.end_time) : ''}</span>
            </span>
            <span className="journal-entry-title journal-upcoming-name">{title}</span>
            {(task || !projectId) && (
              <span className="journal-upcoming-scope">{[projectId ? null : lk.projectName(e.project_id), task].filter(Boolean).join(' · ')}</span>
            )}
          </span>
          <span className="journal-upcoming-end">
            <span className="cw-metric">{fmtDuration(elapsedMs(e), app.settings.duration_format)}</span>
            {(e.notes.trim() || files > 0) && (
              <span className="journal-upcoming-extras">
                {e.notes.trim() && <Icon name="notes" size={16} label="Con notas" />}
                {files > 0 && <Icon name="attach_file" size={16} label={`${files} ${files === 1 ? 'adjunto' : 'adjuntos'}`} />}
              </span>
            )}
          </span>
        </button>
      </li>
    )
  }

  function renderEntry(row: DayRow) {
    const e = row.entry
    const domId = rowDomId(row.day, e.id)
    const edited = Date.parse(e.updated_at) - Date.parse(e.created_at) > 60_000
    const notesHtml = e.notes ? renderMarkdown(e.notes) : ''
    const title = e.description || 'Sin descripción'
    const planned = e.kind === 'planned'
    const long = e.notes.length > NOTE_PREVIEW_CHARS || e.notes.trim().split('\n').length > 2
    const expanded = openNotes.has(domId)
    const notesId = `notes-${row.day}-${e.id}`
    // Logged rows show the part of the entry inside this day; plans keep their own span.
    const clockMs = planned || row.ms === 0 ? elapsedMs(e, now) : row.ms
    const dayEnd = endOfDay(row.day, tz)
    const fromLabel = fmtTime(row.clipped ? row.start : Date.parse(e.start_time), tz, app.settings.time_format)
    const live = e.state === 'running' && row.end >= now
    const toLabel = live
      ? 'ahora'
      : row.clipped
        ? row.end >= dayEnd
          ? '24:00'
          : fmtTime(row.end, tz, app.settings.time_format)
        : e.end_time
          ? fmtTime(Date.parse(e.end_time), tz, app.settings.time_format)
          : 'ahora'
    const mark = markFor(lk, e)
    const canContinue = !planned && e.state === 'completed'
    return (
      <li
        key={domId}
        id={domId}
        className="journal-entry"
        data-kind={e.kind}
        data-located={located === domId ? 'true' : undefined}
        style={{ ['--ink' as string]: swatchVar(lk.swatch(e.project_id)) }}
      >
        <div className="journal-entry-meta">
          {planned && (
            <span className="journal-planned-pill">
              <Icon name="event" size={16} /> Planificado
            </span>
          )}
          {e.state === 'paused' ? (
            <span className="journal-entry-when">
              <time>{fromLabel}</time>
              <span className="state-pill journal-state" data-state="paused">
                <Icon name="pause" size={16} /> En pausa
              </span>
            </span>
          ) : (
            <span className="journal-entry-when">
              <time>{fromLabel}</time>–<time>{toLabel}</time>
            </span>
          )}
          <span className="cw-metric journal-entry-dur">
            {fmtDuration(clockMs, app.settings.duration_format)}
            {planned && <span className="sr-only"> planificado, no registrado</span>}
          </span>
          {row.clipped && (
            <span className="tag-pill">
              <Icon name="nights_stay" size={14} /> Cruza medianoche
            </span>
          )}
          {edited && <span className="tag-pill">Editado</span>}
          {canContinue && (
            <button
              type="button"
              className="text-btn journal-continue"
              aria-label={`Continuar ${title}: nuevo temporizador con la misma descripción y asignaciones`}
              onClick={() => continueEntry(e)}
            >
              <Icon name="play_arrow" size={20} />
              <span className="journal-continue-label">Continuar</span>
            </button>
          )}
          <button
            type="button"
            className="text-btn journal-edit"
            aria-label={`Editar notas de ${title}${planned ? ' (planificado)' : ''}`}
            onClick={() => openEntry(e)}
          >
            <Icon name="edit_note" size={20} />
            <span className="journal-edit-label">Editar notas</span>
          </button>
        </div>
        <h3 className="journal-entry-title">
          {mark.icon && <ActivityMark icon={mark.icon} color={mark.color} size={18} className="journal-entry-mark" />}
          {title}
        </h3>
        <ProjectLabel swatch={lk.swatch(e.project_id)} name={lk.projectName(e.project_id)} task={lk.taskName(e.task_id)} />
        {e.tag_ids.length > 0 && (
          <div className="chip-row chip-row--tight">
            {e.tag_ids.map((t) => {
              const tm = tagMark(t)
              return (
                <span key={t} className="tag-pill">
                  {tm ? <ActivityMark icon={tm.icon} color={tm.color} size={14} /> : <Icon name="sell" size={14} />} {lk.tagName(t)}
                </span>
              )
            })}
          </div>
        )}
        {notesHtml && (
          <div className="journal-notes" data-clamped={long && !expanded ? 'true' : undefined}>
            <div className="markdown" id={notesId} dangerouslySetInnerHTML={{ __html: notesHtml }} />
            {long && (
              <button type="button" className="text-btn journal-notes-toggle" aria-expanded={expanded} aria-controls={notesId} onClick={() => toggleNote(domId)}>
                <Icon name={expanded ? 'expand_less' : 'expand_more'} size={20} />
                {expanded ? 'Ver menos' : 'Ver nota completa'}
              </button>
            )}
          </div>
        )}
        {e.attachments?.length > 0 && (
          <div className="journal-att">
            <AttachmentStrip entry={e} editable={false} />
          </div>
        )}
      </li>
    )
  }
}

function FilesList({ attachments, entries, onShowEntries }: { attachments: AttachmentMeta[]; entries: TimeEntry[]; onShowEntries: () => void }) {
  const [viewing, setViewing] = useState<AttachmentMeta | null>(null)
  const byId = new Map(entries.map((e) => [e.id, e]))
  if (!attachments.length)
    return (
      <EmptyState
        icon="folder_off"
        title="Sin archivos"
        body="Adjunta archivos desde el detalle de cada registro de este proyecto."
        action={
          <button type="button" className="cw-button" data-tone="tonal" onClick={onShowEntries}>
            <Icon name="menu_book" size={20} /> Ver entradas
          </button>
        }
      />
    )
  return (
    <>
      <ul className="file-rows">
        {attachments.map((a) => {
          const entry = a.entry_id ? byId.get(a.entry_id) : undefined
          const name = attachmentName(a) || 'Archivo sin nombre'
          return (
            <li key={a.id}>
              <button type="button" className="file-row" onClick={() => setViewing(a)} aria-label={`Abrir ${name}`}>
                <FileThumb a={a} />
                <span className="file-info">
                  <span className="file-name">{name}</span>
                  <span className="file-meta">
                    <span className="cw-metric">{fmtBytes(attachmentSize(a))}</span>
                    <span aria-hidden="true"> · </span>
                    {entry ? (
                      <span className="file-source">{entry.description || 'Registro sin descripción'}</span>
                    ) : (
                      <span className="file-source file-source--project">Solo proyecto</span>
                    )}
                  </span>
                </span>
                <Icon name="open_in_new" size={20} className="file-open" />
              </button>
            </li>
          )
        })}
      </ul>
      <AttachmentViewer att={viewing} onClose={() => setViewing(null)} />
    </>
  )
}

function FileThumb({ a }: { a: AttachmentMeta }) {
  const mime = attachmentMime(a)
  const { url } = useBlobUrl(a, mime.startsWith('image/'))
  return (
    <span className="file-thumb" aria-hidden="true">
      {url ? (
        <img src={url} alt="" loading="lazy" />
      ) : (
        <span className="file-thumb-icon">
          <Icon name={fileIcon(mime)} size={28} />
          <small>{mime === 'application/pdf' ? 'PDF' : attachmentExt(a)}</small>
        </span>
      )}
    </span>
  )
}
