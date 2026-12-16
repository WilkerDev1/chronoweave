import { useMemo, useState } from 'react'
import { useCompact } from '../features/deck/useMedia'
import { useApp } from '../lib/store'
import { useLookup } from '../lib/lookup'
import { Icon } from './Icon'
import { ProjectMark } from './ProjectMark'
import { ActivityMark } from './ActivityMark'
import { Sheet } from './Sheet'
import './CwSelect.css'
import './MenusPolish.css'

export interface Assignment {
  project_id: string | null
  task_id: string | null
  tag_ids: string[]
}

interface Props {
  value: Assignment
  onChange: (v: Assignment) => void
  compact?: boolean
  id?: string
}

/** Optional icon of a project or tag (older data has none). */
function iconOf(item: { icon?: string | null } | undefined): string | null {
  return item?.icon?.trim() || null
}

/** Project mark: its emoji / icon when set, the color glyph otherwise. */
function ProjectBadge({ project, swatch }: { project: { icon?: string | null; color: string }; swatch: Parameters<typeof ProjectMark>[0]['swatch'] }) {
  const icon = iconOf(project)
  return icon ? <ActivityMark icon={icon} color={project.color} size={20} /> : <ProjectMark swatch={swatch} />
}

/** Project → task and tag picker. Opens a searchable sheet. */
export function AssignPicker({ value, onChange, compact, id }: Props) {
  const { catalog } = useApp()
  const lk = useLookup(catalog)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  /** Phones: never raise the keyboard on open; the search bar is one tap away. */
  const phone = useCompact()
  const project = lk.project(value.project_id)
  const task = lk.task(value.task_id)

  const term = q.trim().toLowerCase()
  const projects = useMemo(
    () =>
      lk.projects.filter(
        (p) =>
          !p.archived &&
          (!term || p.name.toLowerCase().includes(term) || lk.tasksOf(p.id).some((t) => t.name.toLowerCase().includes(term))),
      ),
    [lk, term],
  )
  const tags = catalog.tags.filter((t) => !t.archived && (!term || t.name.toLowerCase().includes(term)))

  const toggleTag = (tid: string) =>
    onChange({ ...value, tag_ids: value.tag_ids.includes(tid) ? value.tag_ids.filter((x) => x !== tid) : [...value.tag_ids, tid] })

  const summary = project ? `${project.name}${task ? ` · ${task.name}` : ''}` : 'Sin proyecto'

  return (
    <>
      <button
        type="button"
        id={id}
        className={`assign-trigger${compact ? ' assign-trigger--compact' : ''}`}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
      >
        {project ? <ProjectBadge project={project} swatch={lk.swatch(project.id)} /> : <Icon name="folder_open" size={20} />}
        <span className="assign-text">{summary}</span>
        {value.tag_ids.length > 0 && (
          <span className="assign-tags">
            <Icon name="sell" size={16} /> {value.tag_ids.length}
          </span>
        )}
        <Icon name="expand_more" size={20} />
      </button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Proyecto, tarea y etiquetas"
        className="cw-assign-sheet"
        footer={
          <button type="button" className="cw-button" onClick={() => setOpen(false)}>
            Listo
          </button>
        }
      >
        <div className="mp-head">
          <div className="cw-select__search">
            <label htmlFor={`${id ?? 'assign'}-q`} className="sr-only">
              Buscar proyecto, tarea o etiqueta
            </label>
            <Icon name="search" size={20} className="cw-select__search-icon" />
            <input
              id={`${id ?? 'assign'}-q`}
              className="input cw-select__search-input"
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Buscar proyecto, tarea o etiqueta"
              autoComplete="off"
              enterKeyHint="search"
              data-draft="false"
              autoFocus={!phone}
            />
            {q && (
              <button type="button" className="cw-select__clear" aria-label="Borrar búsqueda" onClick={() => setQ('')}>
                <Icon name="close" size={18} />
              </button>
            )}
          </div>
        </div>
        <div className="mp-scroll">
        <h3 className="section-label mp-section">Proyecto y tarea</h3>
        <div className="pick-list" role="list">
          <button
            type="button"
            role="listitem"
            className="pick-row"
            aria-pressed={!value.project_id}
            onClick={() => onChange({ ...value, project_id: null, task_id: null })}
          >
            <Icon name="block" size={20} />
            <span className="pick-text">Sin proyecto</span>
            {!value.project_id && <Icon name="check" size={18} className="pick-check" />}
          </button>
          {projects.map((p) => {
            const tasks = lk.tasksOf(p.id).filter((t) => !t.archived && (!term || t.name.toLowerCase().includes(term) || p.name.toLowerCase().includes(term)))
            const selected = value.project_id === p.id
            return (
              <div key={p.id} role="listitem" className="pick-group">
                <button
                  type="button"
                  className="pick-row"
                  aria-pressed={selected && !value.task_id}
                  onClick={() => onChange({ ...value, project_id: p.id, task_id: null })}
                >
                  <ProjectBadge project={p} swatch={lk.swatch(p.id)} />
                  <span className="pick-text">
                    <span className="pick-name">{p.name}</span>
                    {lk.client(p.client_id) && <small className="pick-sub">{lk.client(p.client_id)?.name}</small>}
                  </span>
                  {selected && !value.task_id && <Icon name="check" size={18} className="pick-check" />}
                </button>
                {tasks.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className="pick-row pick-row--task"
                    aria-pressed={value.task_id === t.id}
                    onClick={() => onChange({ ...value, project_id: p.id, task_id: t.id })}
                  >
                    <Icon name={t.completed ? 'task_alt' : 'subdirectory_arrow_right'} size={18} />
                    <span className={`pick-text${t.completed ? ' done' : ''}`}>{t.name}</span>
                    {value.task_id === t.id && <Icon name="check" size={18} className="pick-check" />}
                  </button>
                ))}
              </div>
            )
          })}
          {projects.length === 0 && <p className="muted mp-empty">No hay proyectos que coincidan. Créalos en Proyectos.</p>}
        </div>
        <h3 className="section-label mp-section">Etiquetas</h3>
        <div className="chip-row">
          {tags.map((t) => {
            const on = value.tag_ids.includes(t.id)
            return (
              <button key={t.id} type="button" className="cw-chip" aria-pressed={on} onClick={() => toggleTag(t.id)}>
                {on && <Icon name="check" size={18} />}
                {iconOf(t) && <ActivityMark icon={iconOf(t)} color={t.color} size={18} />}
                {t.name}
              </button>
            )
          })}
          {tags.length === 0 && <p className="muted">{term ? 'Ninguna etiqueta coincide.' : 'Sin etiquetas todavía.'}</p>}
        </div>
        </div>
      </Sheet>
    </>
  )
}
