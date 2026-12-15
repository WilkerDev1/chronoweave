import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { api, errorMessage, type ProjectJournal } from '../../lib/api'
import { useLookup } from '../../lib/lookup'
import { renderMarkdown } from '../../lib/markdown'
import { storage } from '../../lib/storage'
import { entriesBetween, loadEntries, useApp } from '../../lib/store'
import { elapsedMs } from '../../lib/timer'
import { addDays, dayKey, endOfDay, fmtBytes, fmtDuration, fmtLongDay, fmtTime, parseKey, startOfDay, todayKey } from '../../lib/time'
import { attachmentExt, attachmentMime, attachmentName, attachmentSize, type AttachmentMeta, type TimeEntry } from '../../lib/types'
import { swatchVar } from '../../lib/colors'
import { openEditor } from '../../components/EntryEditor'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { ProjectLabel, ProjectMark } from '../../components/ProjectMark'
import { Sheet } from '../../components/Sheet'
import { AttachmentStrip, AttachmentViewer, fileIcon, useBlobUrl } from './Attachments'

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
  const [journal, setJournal] = useState<ProjectJournal | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(false)

  const selectProject = (id: string | null) => {
    setProjectId(id)
    setTaskId('')
    setTab('entries')
    storage.setUi('journal.project', id)
  }

  const from = startOfDay(addDays(today, -span + 1), tz)
  const to = endOfDay(today, tz)

  useEffect(() => {
    if (projectId) return
    void loadEntries(from, to)
  }, [projectId, from, to, app.dataVersion])

  useEffect(() => {
    if (!projectId) {
      setJournal(null)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    api.projects.journal(projectId).then(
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
    return entriesBetween(app, from, to)
  }, [projectId, journal, app, from, to])

  const term = q.trim().toLowerCase()
  const filtered = source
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

  const groups = useMemo(() => {
    const m = new Map<string, TimeEntry[]>()
    for (const e of filtered) {
      const k = dayKey(Date.parse(e.start_time), tz)
      m.set(k, [...(m.get(k) ?? []), e])
    }
    return [...m.entries()]
  }, [filtered, tz])

  const project = lk.project(projectId)
  const projects = lk.projects.filter((p) => !p.archived)
  const tasks = projectId ? lk.tasksOf(projectId) : []
  const activeFilters = (tagId ? 1 : 0) + (taskId ? 1 : 0) + (withFiles ? 1 : 0)
  const fileCount = journal?.attachments.length ?? 0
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
        <div className="journal-scope">
          <button type="button" className="journal-project-btn" aria-haspopup="dialog" onClick={() => setPickerOpen(true)}>
            <span className="journal-project-label">Proyecto</span>
            <span className="journal-project-value">
              {project ? <ProjectMark swatch={lk.swatch(project.id)} /> : <Icon name="select_all" size={20} />}
              <span className="journal-project-name">{project ? project.name : 'Todo'}</span>
              <Icon name="expand_more" size={20} />
            </span>
          </button>
          {tab === 'entries' && (
            <p className="journal-count" aria-live="polite">
              <span className="cw-metric">{filtered.length}</span> {filtered.length === 1 ? 'resultado' : 'resultados'}
            </p>
          )}
        </div>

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
              <span className="count-badge cw-metric">{source.length}</span>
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

        {tab === 'entries' && (
          <div className="journal-search">
            <label className="field filter-search">
              <span className="sr-only">Buscar en la bitácora</span>
              <Icon name="search" size={20} />
              <input className="input" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar en descripciones y notas" />
            </label>
            <button type="button" className="cw-button journal-filters-btn" data-tone="tonal" aria-haspopup="dialog" onClick={() => setFiltersOpen(true)}>
              <Icon name="filter_list" size={20} />
              Filtros
              {activeFilters > 0 && <span className="count-badge cw-metric">{activeFilters}</span>}
            </button>
          </div>
        )}
      </div>

      <div id="journal-panel" role={projectId ? 'tabpanel' : undefined} aria-labelledby={projectId ? `journal-tab-${tab}` : undefined} className="journal-panel">
        {tab === 'files' && projectId ? (
          <FilesList attachments={journal?.attachments ?? []} entries={journal?.entries ?? []} onShowEntries={() => setTab('entries')} />
        ) : (
          <>
            {loading && <p className="muted">Cargando diario…</p>}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}

            {!loading && groups.length === 0 ? (
              <EmptyState icon="menu_book" title="Nada que mostrar" body="Ajusta los filtros o registra tiempo con notas para construir tu bitácora." />
            ) : (
              <div className="journal-days">
                {groups.map(([k, list]) => {
                  const y = parseKey(k).y
                  const full = `${fmtLongDay(k)} de ${y}`
                  return (
                    <section key={k} className="journal-day" aria-label={full}>
                      <h2 className="journal-date">
                        <time dateTime={k} aria-label={full}>
                          {y === thisYear ? fmtLongDay(k) : full}
                        </time>
                      </h2>
                      <ul className="journal-entries">{list.map((e) => renderEntry(e))}</ul>
                    </section>
                  )
                })}
              </div>
            )}
            {!projectId && (
              <button type="button" className="cw-button journal-more" data-tone="tonal" onClick={() => setSpan((s) => s + 30)}>
                <Icon name="history" size={20} /> Cargar 30 días más
              </button>
            )}
          </>
        )}
      </div>

      <Sheet open={pickerOpen} onClose={() => setPickerOpen(false)} title="Proyecto de la bitácora">
        <div className="pick-list journal-pick" role="group" aria-label="Proyectos">
          <button
            type="button"
            className="pick-row"
            aria-pressed={!projectId}
            onClick={() => {
              selectProject(null)
              setPickerOpen(false)
            }}
          >
            <Icon name="select_all" size={20} />
            Todo
            {!projectId && <Icon name="check" size={20} className="pick-check" />}
          </button>
          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              className="pick-row"
              aria-pressed={projectId === p.id}
              onClick={() => {
                selectProject(p.id)
                setPickerOpen(false)
              }}
            >
              <ProjectMark swatch={lk.swatch(p.id)} />
              <span className="journal-pick-name">{p.name}</span>
              {projectId === p.id && <Icon name="check" size={20} className="pick-check" />}
            </button>
          ))}
        </div>
      </Sheet>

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
              onClick={() => {
                setTagId('')
                setTaskId('')
                setWithFiles(false)
              }}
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
            <span className="field-label">Etiqueta</span>
            <select className="input" value={tagId} onChange={(e) => setTagId(e.target.value)}>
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
              <select className="input" value={taskId} onChange={(e) => setTaskId(e.target.value)} disabled={!tasks.length}>
                <option value="">{tasks.length ? 'Todas las tareas' : 'Este proyecto no tiene tareas'}</option>
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="muted small">Elige un proyecto para filtrar por tarea.</p>
          )}
          <label className="switch journal-switch">
            <input type="checkbox" role="switch" checked={withFiles} onChange={(e) => setWithFiles(e.target.checked)} />
            <Icon name="attach_file" size={20} /> Solo con adjuntos
          </label>
        </div>
      </Sheet>
    </div>
  )

  function renderEntry(e: TimeEntry) {
    const edited = Date.parse(e.updated_at) - Date.parse(e.created_at) > 60_000
    const notesHtml = e.notes ? renderMarkdown(e.notes) : ''
    const title = e.description || 'Sin descripción'
    return (
      <li key={e.id} className="journal-entry" style={{ ['--ink' as string]: swatchVar(lk.swatch(e.project_id)) }}>
        <div className="journal-entry-meta">
          <span className="journal-entry-when">
            <time>{fmtTime(Date.parse(e.start_time), tz, app.settings.time_format)}</time>–
            <time>{e.end_time ? fmtTime(Date.parse(e.end_time), tz, app.settings.time_format) : 'ahora'}</time>
          </span>
          <span className="cw-metric journal-entry-dur">{fmtDuration(elapsedMs(e), app.settings.duration_format)}</span>
          {e.kind === 'planned' && (
            <span className="tag-pill">
              <Icon name="event" size={16} /> Planificado
            </span>
          )}
          {edited && <span className="tag-pill">Editado</span>}
          <button type="button" className="text-btn journal-edit" aria-label={`Editar notas de ${title}`} onClick={() => openEditor({ entryId: e.id })}>
            <Icon name="edit_note" size={20} />
            <span className="journal-edit-label">Editar notas</span>
          </button>
        </div>
        <h3 className="journal-entry-title">{title}</h3>
        <ProjectLabel swatch={lk.swatch(e.project_id)} name={lk.projectName(e.project_id)} task={lk.taskName(e.task_id)} />
        {e.tag_ids.length > 0 && (
          <div className="chip-row chip-row--tight">
            {e.tag_ids.map((t) => (
              <span key={t} className="tag-pill">
                <Icon name="sell" size={14} /> {lk.tagName(t)}
              </span>
            ))}
          </div>
        )}
        {notesHtml && <div className="markdown" dangerouslySetInnerHTML={{ __html: notesHtml }} />}
        {e.attachments?.length > 0 && <AttachmentStrip entry={e} editable={false} />}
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
