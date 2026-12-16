import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { SWATCH_GLYPHS, SWATCH_LABELS, seriesOrder, swatchHex, swatchKey, swatchVar, type ProjectColor } from '../../lib/colors'
import { useLookup, type Lookup } from '../../lib/lookup'
import { navigateWithIntent } from '../../lib/navigation'
import { canonicalFilter, compactFilter, effectiveGoalFilter } from '../../lib/scope'
import { haptic } from '../../lib/haptics'
import { deleteCatalogItem, saveCatalogItem, showSnack, useApp, type CatalogKind } from '../../lib/store'
import type { Client, Goal, GoalFilter, Project, QuickActivity, Tag, Task } from '../../lib/types'
import { AssignPicker, type Assignment } from '../../components/AssignPicker'
import { EmptyState } from '../../components/EmptyState'
import { Icon } from '../../components/Icon'
import { ProjectMark } from '../../components/ProjectMark'
import { ActivityMark, activityMarkKind } from '../../components/ActivityMark'
import { EmojiPicker } from '../../components/EmojiPicker'
import { Sheet } from '../../components/Sheet'
import { CwSelect } from '../../components/CwSelect'
import { dirtyAttr } from '../../components/dirty'
import { useCompact } from '../deck/useMedia'
import { GoalLine, RowMenu, goalsForProject, goalsForTag, startScopePomodoro, startScopeTimer, type RowMenuItem } from './scopeActions'
import '../../styles/wave5-front-b.css'

const tagIcon = (t: Client | Tag): string | null => ('icon' in t && t.icon?.trim()) || null

const openGoal = (g: Goal) => navigateWithIntent({ route: 'goals', highlightGoalId: g.id })

/** Actions shared by a project or tag row: start, Pomodoro, new goal and the views filtered by it. */
function scopeMenu(filter: GoalFilter, lk: Lookup, views: { journal: () => void; reports: () => void }): RowMenuItem[] {
  return [
    { key: 'start', icon: 'play_arrow', label: 'Iniciar temporizador', onSelect: () => void startScopeTimer(filter, lk) },
    { key: 'pomodoro', icon: 'timer', label: 'Pomodoro', onSelect: () => startScopePomodoro(filter, lk) },
    { key: 'goal', icon: 'flag', label: 'Nueva meta', onSelect: () => navigateWithIntent({ route: 'goals', createFilter: compactFilter(canonicalFilter(filter)) }) },
    { key: 'journal', icon: 'auto_stories', label: 'Ver en Bitácora', onSelect: views.journal },
    { key: 'reports', icon: 'bar_chart', label: 'Ver en Reportes', onSelect: views.reports },
  ]
}

type Tab = 'projects' | 'tasks' | 'clients' | 'tags' | 'quick_activities'
const TABS: Array<{ id: Tab; label: string; icon: string; add: string }> = [
  { id: 'projects', label: 'Proyectos', icon: 'folder', add: 'Nuevo proyecto' },
  { id: 'tasks', label: 'Tareas', icon: 'task_alt', add: 'Nueva tarea' },
  { id: 'clients', label: 'Clientes', icon: 'apartment', add: 'Nuevo cliente' },
  { id: 'tags', label: 'Etiquetas', icon: 'sell', add: 'Nueva etiqueta' },
  { id: 'quick_activities', label: 'Actividades rápidas', icon: 'bolt', add: 'Nueva actividad' },
]

interface TabProps {
  creating: boolean
  onCreated: () => void
}

export function Catalog({ initialTab }: { initialTab?: Tab }) {
  const compact = useCompact()
  const [tab, setTab] = useState<Tab>(initialTab ?? 'projects')
  const [creating, setCreating] = useState<Tab | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  useEffect(() => {
    if (initialTab) setTab(initialTab)
  }, [initialTab])
  useEffect(() => {
    if (!compact) setPickerOpen(false)
  }, [compact])

  const info = TABS.find((t) => t.id === tab) ?? TABS[0]

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.id === tab)
    let n = i
    if (e.key === 'ArrowRight') n = (i + 1) % TABS.length
    else if (e.key === 'ArrowLeft') n = (i - 1 + TABS.length) % TABS.length
    else if (e.key === 'Home') n = 0
    else if (e.key === 'End') n = TABS.length - 1
    else return
    e.preventDefault()
    setTab(TABS[n].id)
    requestAnimationFrame(() => document.getElementById(`cat-tab-${TABS[n].id}`)?.focus())
  }

  const addButton = (
    <button type="button" className="cw-button catalog-add" onClick={() => setCreating(tab)}>
      <Icon name="add" size={20} /> {info.add}
    </button>
  )
  const done = () => setCreating(null)

  return (
    <div className="page catalog">
      <header className="page-head catalog-head">
        <div>
          <h1 className="page-title">Proyectos y catálogo</h1>
          <p className="page-sub">Clientes, proyectos, tareas, etiquetas y actividades de un toque.</p>
        </div>
        {!compact && addButton}
      </header>

      {compact ? (
        <div className="catalog-bar">
          <button type="button" className="catalog-picker" aria-haspopup="dialog" onClick={() => setPickerOpen(true)}>
            <span className="catalog-picker-label">Categoría</span>
            <span className="catalog-picker-value">
              <Icon name={info.icon} size={20} filled />
              <span>{info.label}</span>
              <Icon name="expand_more" size={20} />
            </span>
          </button>
          {addButton}
        </div>
      ) : (
        <div className="cw-segments catalog-tabs" role="tablist" aria-label="Catálogo" onKeyDown={onKey}>
          {TABS.map((t) => (
            <button
              key={t.id}
              id={`cat-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              tabIndex={tab === t.id ? 0 : -1}
              aria-controls="cat-panel"
              onClick={() => setTab(t.id)}
            >
              <Icon name={t.icon} size={20} filled={tab === t.id} />
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      )}

      <div
        id="cat-panel"
        role={compact ? 'region' : 'tabpanel'}
        aria-label={compact ? info.label : undefined}
        aria-labelledby={compact ? undefined : `cat-tab-${tab}`}
        className="cat-panel"
      >
        {tab === 'projects' && <ProjectsTab creating={creating === 'projects'} onCreated={done} />}
        {tab === 'tasks' && <TasksTab creating={creating === 'tasks'} onCreated={done} />}
        {tab === 'clients' && <SimpleTab kind="clients" noun="cliente" icon="apartment" creating={creating === 'clients'} onCreated={done} />}
        {tab === 'tags' && <SimpleTab kind="tags" noun="etiqueta" icon="sell" creating={creating === 'tags'} onCreated={done} />}
        {tab === 'quick_activities' && <QuickTab creating={creating === 'quick_activities'} onCreated={done} />}
      </div>

      {compact && (
        <Sheet open={pickerOpen} onClose={() => setPickerOpen(false)} title="Categoría">
          <div className="pick-group" role="group" aria-label="Categorías del catálogo">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                className="pick-row"
                aria-pressed={tab === t.id}
                onClick={() => {
                  setTab(t.id)
                  setPickerOpen(false)
                }}
              >
                <Icon name={t.icon} size={20} filled={tab === t.id} />
                {t.label}
                {tab === t.id && <Icon name="check" size={20} className="pick-check" />}
              </button>
            ))}
          </div>
        </Sheet>
      )}
    </div>
  )
}

/** Single text field sheet used to create clients, tags and tasks from the header action. */
function NameSheet({
  open,
  title,
  label,
  placeholder,
  onClose,
  onSave,
  children,
  canSave = true,
}: {
  open: boolean
  title: string
  label: string
  placeholder?: string
  onClose: () => void
  onSave: (name: string) => void
  children?: ReactNode
  canSave?: boolean
}) {
  const [name, setName] = useState('')
  useEffect(() => {
    if (open) setName('')
  }, [open])
  const save = () => {
    if (!name.trim() || !canSave) return
    onSave(name.trim())
    onClose()
  }
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <button type="button" className="cw-button" disabled={!name.trim() || !canSave} onClick={save}>
          Guardar
        </button>
      }
    >
      <form className="form-stack" onSubmit={(e) => (e.preventDefault(), save())}>
        {children}
        <label className="field">
          <span className="field-label">{label}</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={placeholder} required autoFocus />
        </label>
      </form>
    </Sheet>
  )
}

export function SwatchPicker({ value, onChange }: { value: ProjectColor; onChange: (k: ProjectColor) => void }) {
  return (
    <div className="swatches" role="radiogroup" aria-label="Color de identidad">
      {seriesOrder.map((k) => (
        <button
          key={k}
          type="button"
          role="radio"
          aria-checked={value === k}
          className="swatch"
          style={{ ['--ink' as string]: swatchVar(k) }}
          onClick={() => onChange(k)}
          title={SWATCH_LABELS[k]}
        >
          <span className="swatch-dot" aria-hidden="true">
            {SWATCH_GLYPHS[k]}
          </span>
          <span className="swatch-name">{SWATCH_LABELS[k]}</span>
        </button>
      ))}
    </div>
  )
}

function InlineAdd({ placeholder, onAdd }: { placeholder: string; onAdd: (name: string) => void }) {
  const [v, setV] = useState('')
  return (
    <form
      className="inline-add"
      onSubmit={(e) => {
        e.preventDefault()
        if (!v.trim()) return
        onAdd(v.trim())
        setV('')
      }}
    >
      <label className="sr-only" htmlFor={`add-${placeholder}`}>
        {placeholder}
      </label>
      <input id={`add-${placeholder}`} className="input" value={v} onChange={(e) => setV(e.target.value)} placeholder={placeholder} />
      <button type="submit" className="cw-button" disabled={!v.trim()}>
        <Icon name="add" size={20} /> Añadir
      </button>
    </form>
  )
}

// ---------------------------------------------------------------------------

function ProjectsTab({ creating, onCreated }: TabProps) {
  const { catalog, goals, settings } = useApp()
  const lk = useLookup(catalog)
  const [editing, setEditing] = useState<Project | 'new' | null>(null)
  return (
    <>
      {lk.projects.length === 0 ? (
        <EmptyState icon="folder" title="Sin proyectos" body="Agrupa tu tiempo por proyecto para ver a dónde se va." />
      ) : (
        <ul className="cat-list">
          {lk.projects.map((p) => {
            const client = lk.client(p.client_id)
            const tasks = lk.tasksOf(p.id).length
            const projectGoals = goalsForProject(goals, p.id, lk)
            return (
              <li key={p.id} className="cat-row" data-archived={p.archived ? 'true' : undefined}>
                <span className="cat-symbol">
                  <EmojiPicker
                    value={p.icon}
                    color={p.color}
                    label={`Distintivo de ${p.name}`}
                    onChange={(icon) => void saveCatalogItem<Project>('projects', p.id, { icon })}
                    placeholder={<ProjectMark swatch={swatchKey(p.color)} />}
                  />
                </span>
                <span className="cat-main">
                  <span className="cat-name">{p.name}</span>
                  {(client || p.archived) && (
                    <span className="cat-meta">
                      {client && <span>{client.name}</span>}
                      {p.archived && <span className="tag-pill">Archivado</span>}
                    </span>
                  )}
                  <GoalLine goals={projectGoals} lk={lk} df={settings.duration_format} onOpen={openGoal} />
                </span>
                <span className="cat-count muted">
                  <span className="cw-metric">{tasks}</span> {tasks === 1 ? 'tarea' : 'tareas'}
                </span>
                <span className="cat-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-pressed={p.pinned}
                    aria-label={p.pinned ? `Desfijar ${p.name}` : `Fijar ${p.name} arriba`}
                    title={p.pinned ? 'Fijado arriba' : 'Fijar arriba'}
                    onClick={() => void saveCatalogItem<Project>('projects', p.id, { pinned: !p.pinned })}
                  >
                    <Icon name="push_pin" filled={p.pinned} />
                  </button>
                  <button type="button" className="icon-btn" aria-label={`Editar ${p.name}`} title="Editar" onClick={() => setEditing(p)}>
                    <Icon name="edit" />
                  </button>
                  <RowMenu
                    label={`Acciones de ${p.name}`}
                    items={scopeMenu({ project_id: p.id }, lk, {
                      journal: () => navigateWithIntent({ route: 'journal', projectId: p.id }),
                      reports: () => navigateWithIntent({ route: 'reports', projectIds: [p.id] }),
                    })}
                  />
                </span>
              </li>
            )
          })}
        </ul>
      )}
      <ProjectForm
        editing={creating ? 'new' : editing}
        onClose={() => {
          setEditing(null)
          onCreated()
        }}
        clients={catalog.clients}
      />
    </>
  )
}

function ProjectForm({ editing, onClose, clients }: { editing: Project | 'new' | null; onClose: () => void; clients: Client[] }) {
  const p = editing && editing !== 'new' ? editing : null
  const { goals, catalog } = useApp()
  const lk = useLookup(catalog)
  // Goals (also archived ones) whose scope names this project or one of its tasks.
  const affectedGoals = p
    ? goals.filter((g) => {
        if (g.deleted_at) return false
        const f = effectiveGoalFilter(g)
        return f.project_id === p.id || (!!f.task_id && lk.task(f.task_id)?.project_id === p.id)
      })
    : []
  const [name, setName] = useState('')
  const [color, setColor] = useState<ProjectColor>('copper')
  const [clientId, setClientId] = useState('')
  const [icon, setIcon] = useState<string | null>(null)
  const [pinned, setPinned] = useState(false)
  const [archived, setArchived] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  useEffect(() => {
    if (!editing) return
    setName(p?.name ?? '')
    setColor(p ? swatchKey(p.color) : 'copper')
    setClientId(p?.client_id ?? '')
    setIcon(p?.icon ?? null)
    setPinned(p?.pinned ?? false)
    setArchived(p?.archived ?? false)
    setConfirmDelete(false)
  }, [editing, p])

  const initial = useMemo(
    () => ({ name: p?.name ?? '', color: p ? swatchKey(p.color) : 'copper', clientId: p?.client_id ?? '', icon: p?.icon ?? null, pinned: p?.pinned ?? false, archived: p?.archived ?? false }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editing, p],
  )
  const dirty = dirtyAttr({ name, color, clientId, icon, pinned, archived }, initial)

  const save = async () => {
    if (!name.trim()) return
    // Unchanged legacy keys are kept as they are; null removes the mark.
    await saveCatalogItem<Project>('projects', p?.id ?? null, { name: name.trim(), color: swatchHex(color), client_id: clientId || null, icon, pinned, archived })
    onClose()
  }

  return (
    <Sheet
      open={!!editing}
      onClose={onClose}
      title={p ? 'Editar proyecto' : 'Nuevo proyecto'}
      footer={
        <>
          {p &&
            (confirmDelete ? (
              <button
                type="button"
                className="cw-button btn-danger"
                onClick={() => {
                  void deleteCatalogItem('projects', p.id)
                  onClose()
                }}
              >
                Confirmar eliminación
              </button>
            ) : (
              <button type="button" className="cw-button btn-outline" onClick={() => setConfirmDelete(true)}>
                Eliminar
              </button>
            ))}
          <span className="spacer" />
          <button type="button" className="cw-button" onClick={() => void save()} disabled={!name.trim()}>
            Guardar
          </button>
        </>
      }
    >
      <form className="form-stack" data-dirty={dirty} onSubmit={(e) => (e.preventDefault(), void save())}>
        <div className="field">
          <label className="field-label" htmlFor="project-form-name">
            Nombre
          </label>
          <div className="name-with-mark">
            <EmojiPicker value={icon} color={swatchHex(color)} label="Distintivo del proyecto" onChange={setIcon} />
            <input id="project-form-name" className="input" value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
          </div>
        </div>
        <div className="field">
          <span className="field-label">Color</span>
          <SwatchPicker value={color} onChange={setColor} />
        </div>
        <CwSelect
          id="project-form-client"
          className="field"
          label="Cliente"
          value={clientId}
          onChange={setClientId}
          options={[{ value: '', label: 'Sin cliente' }, ...clients.map((c) => ({ value: c.id, label: c.name }))]}
        />
        <label className="check">
          <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} /> Fijar arriba en los selectores
        </label>
        <label className="check">
          <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Archivado
        </label>
        {confirmDelete && (
          <p className="form-error" role="alert">
            Se eliminarán también sus tareas. Los registros conservan su tiempo sin proyecto.
          </p>
        )}
        {confirmDelete && affectedGoals.length > 0 && (
          <div className="w5b-goal-warning" role="alert">
            <Icon name="flag" size={20} />
            <div>
              <p className="w5b-goal-warning-title">
                {affectedGoals.length === 1 ? '1 meta apunta a este proyecto' : `${affectedGoals.length} metas apuntan a este proyecto`}
              </p>
              <p className="w5b-goal-warning-body">
                {affectedGoals
                  .slice(0, 3)
                  .map((g) => `«${g.name}»`)
                  .join(', ')}
                {affectedGoals.length > 3 ? ` y ${affectedGoals.length - 3} más` : ''}. Dejarán de sumar tiempo nuevo hasta que cambies su alcance en Metas.
              </p>
            </div>
          </div>
        )}
      </form>
    </Sheet>
  )
}

// ---------------------------------------------------------------------------

function TasksTab({ creating, onCreated }: TabProps) {
  const { catalog } = useApp()
  const lk = useLookup(catalog)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [newProject, setNewProject] = useState('')
  const projects = lk.projects.filter((p) => !p.archived)
  useEffect(() => {
    if (creating) setNewProject((v) => v || projects[0]?.id || '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creating])
  if (!projects.length)
    return (
      <>
        <EmptyState icon="task_alt" title="Primero crea un proyecto" body="Las tareas viven dentro de un proyecto." />
        {creating && <AutoClose onClose={onCreated} />}
      </>
    )
  return (
    <div className="task-groups">
      {projects.map((p) => {
        const tasks = lk.tasksOf(p.id)
        return (
          <section key={p.id} className="cw-card task-group" aria-labelledby={`tg-${p.id}`}>
            <h2 className="section-title task-group-title" id={`tg-${p.id}`}>
              <ProjectMark swatch={lk.swatch(p.id)} />
              <span className="cat-name">{p.name}</span>
              <span className="count-badge cw-metric">{tasks.length}</span>
            </h2>
            {tasks.length > 0 && (
              <ul className="cat-list">
                {tasks.map((t: Task) => (
                  <li key={t.id} className="cat-row cat-row--task">
                    <label className="check cat-symbol">
                      <input type="checkbox" checked={t.completed} onChange={(e) => void saveCatalogItem<Task>('tasks', t.id, { completed: e.target.checked })} />
                      <span className="sr-only">Completada: {t.name}</span>
                    </label>
                    {editing === t.id ? (
                      <form
                        className="inline-add cat-main"
                        onSubmit={(e) => {
                          e.preventDefault()
                          if (draft.trim()) void saveCatalogItem<Task>('tasks', t.id, { name: draft.trim() })
                          setEditing(null)
                        }}
                      >
                        <input className="input" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus aria-label="Nombre de la tarea" />
                        <button type="submit" className="cw-button">
                          Guardar
                        </button>
                      </form>
                    ) : (
                      <span className="cat-main">
                        <span className={`cat-name${t.completed ? ' done' : ''}`}>{t.name}</span>
                      </span>
                    )}
                    <span className="cat-actions">
                      {editing !== t.id && (
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Renombrar ${t.name}`}
                          title="Renombrar"
                          onClick={() => {
                            setEditing(t.id)
                            setDraft(t.name)
                          }}
                        >
                          <Icon name="edit" />
                        </button>
                      )}
                      <button type="button" className="icon-btn" aria-label={`Eliminar ${t.name}`} title="Eliminar" onClick={() => void deleteCatalogItem('tasks', t.id)}>
                        <Icon name="delete" />
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <InlineAdd placeholder={`Nueva tarea en ${p.name}`} onAdd={(name) => void saveCatalogItem<Task>('tasks', null, { name, project_id: p.id, completed: false })} />
          </section>
        )
      })}
      <NameSheet
        open={creating}
        title="Nueva tarea"
        label="Nombre de la tarea"
        onClose={onCreated}
        canSave={!!newProject}
        onSave={(name) => void saveCatalogItem<Task>('tasks', null, { name, project_id: newProject, completed: false })}
      >
        <CwSelect
          id="new-task-project"
          className="field"
          label="Proyecto"
          value={newProject}
          onChange={setNewProject}
          searchable={projects.length > 12}
          options={projects.map((p) => ({ value: p.id, label: p.name }))}
        />
      </NameSheet>
    </div>
  )
}

/** Clears a pending create request that cannot be fulfilled (no projects yet). */
function AutoClose({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    showSnack('Primero crea un proyecto para añadirle tareas.')
    onClose()
  }, [onClose])
  return null
}

// ---------------------------------------------------------------------------

function SimpleTab({ kind, noun, icon, creating, onCreated }: { kind: Extract<CatalogKind, 'clients' | 'tags'>; noun: string; icon: string } & TabProps) {
  const { catalog, goals, settings } = useApp()
  const lk = useLookup(catalog)
  const items = [...(catalog[kind] as Array<Client | Tag>)].sort((a, b) => a.name.localeCompare(b.name, 'es'))
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [newIcon, setNewIcon] = useState<string | null>(null)
  const [newColor, setNewColor] = useState<ProjectColor | null>(null)
  const [coloring, setColoring] = useState<Tag | null>(null)
  const isClient = kind === 'clients'
  useEffect(() => {
    if (creating) {
      setNewIcon(null)
      setNewColor(null)
    }
  }, [creating])
  return (
    <>
      {items.length === 0 ? (
        <EmptyState icon={icon} title={`Sin ${isClient ? 'clientes' : 'etiquetas'}`} body={`Usa «${isClient ? 'Nuevo cliente' : 'Nueva etiqueta'}» para crear la primera.`} />
      ) : (
        <ul className="cat-list">
          {items.map((it) => (
            <li key={it.id} className="cat-row" data-archived={it.archived ? 'true' : undefined}>
              <span className="cat-symbol">
                {isClient ? (
                  <Icon name={icon} size={20} />
                ) : (
                  <EmojiPicker
                    value={tagIcon(it)}
                    color={(it as Tag).color}
                    label={`Distintivo de ${it.name}`}
                    onChange={(next) => void saveCatalogItem<Tag>('tags', it.id, { icon: next })}
                    placeholder={<Icon name={icon} size={20} />}
                  />
                )}
              </span>
              {editing === it.id ? (
                <form
                  className="inline-add cat-main"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (draft.trim()) void saveCatalogItem<Client | Tag>(kind, it.id, { name: draft.trim() })
                    setEditing(null)
                  }}
                >
                  <input className="input" value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus aria-label="Nombre" />
                  <button type="submit" className="cw-button">
                    Guardar
                  </button>
                </form>
              ) : (
                <span className="cat-main">
                  <span className="cat-name">{it.name}</span>
                  {it.archived && (
                    <span className="cat-meta">
                      <span className="tag-pill">Archivado</span>
                    </span>
                  )}
                  {!isClient && <GoalLine goals={goalsForTag(goals, it.id)} lk={lk} df={settings.duration_format} onOpen={openGoal} />}
                </span>
              )}
              <span className="cat-actions">
                {!isClient && <TagColorButton tag={it as Tag} onOpen={() => setColoring(it as Tag)} />}
                <button type="button" className="text-btn" onClick={() => void saveCatalogItem<Client | Tag>(kind, it.id, { archived: !it.archived })}>
                  {it.archived ? 'Restaurar' : 'Archivar'}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Renombrar ${it.name}`}
                  title="Renombrar"
                  onClick={() => {
                    setEditing(it.id)
                    setDraft(it.name)
                  }}
                >
                  <Icon name="edit" />
                </button>
                <button type="button" className="icon-btn" aria-label={`Eliminar ${it.name}`} title="Eliminar" onClick={() => void deleteCatalogItem(kind, it.id)}>
                  <Icon name="delete" />
                </button>
                {!isClient && (
                  <RowMenu
                    label={`Acciones de ${it.name}`}
                    items={scopeMenu({ tag_ids: [it.id] }, lk, {
                      journal: () => navigateWithIntent({ route: 'journal', tagIds: [it.id] }),
                      reports: () => navigateWithIntent({ route: 'reports', tagIds: [it.id] }),
                    })}
                  />
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      <NameSheet
        open={creating}
        title={isClient ? 'Nuevo cliente' : 'Nueva etiqueta'}
        label={isClient ? 'Empresa o persona' : `Nombre de la ${noun}`}
        onClose={onCreated}
        onSave={(name) =>
          void (isClient
            ? saveCatalogItem<Client>(kind, null, { name })
            : saveCatalogItem<Tag>('tags', null, { name, icon: newIcon, color: newColor ? swatchHex(newColor) : null }))
        }
      >
        {!isClient && (
          <>
            <div className="field">
              <span className="field-label">Distintivo (opcional)</span>
              <EmojiPicker value={newIcon} color={newColor ? swatchHex(newColor) : undefined} label="Distintivo de la etiqueta" onChange={setNewIcon} />
            </div>
            <div className="field">
              <span className="field-label">Color (opcional)</span>
              <TagSwatches value={newColor} onChange={setNewColor} />
            </div>
          </>
        )}
      </NameSheet>
      <TagColorSheet tag={coloring} onClose={() => setColoring(null)} />
    </>
  )
}

// ---------------------------------------------------------------------------

/** ChronoWeave swatches plus «Sin color» (tags may have none). */
function TagSwatches({ value, onChange }: { value: ProjectColor | null; onChange: (k: ProjectColor | null) => void }) {
  return (
    <div className="w5b-tag-swatches">
      <SwatchPicker value={value ?? ('' as ProjectColor)} onChange={onChange} />
      <button type="button" className="w5b-no-color" aria-pressed={value === null} onClick={() => onChange(null)}>
        <Icon name="format_color_reset" size={18} /> Sin color
      </button>
    </div>
  )
}

function TagColorButton({ tag, onOpen }: { tag: Tag; onOpen: () => void }) {
  const has = !!tag.color?.trim()
  const key = has ? swatchKey(tag.color) : null
  return (
    <button
      type="button"
      className="icon-btn w5b-color-btn"
      aria-label={`Color de ${tag.name}: ${key ? SWATCH_LABELS[key] : 'sin color'}`}
      title="Color"
      onClick={onOpen}
    >
      {key ? (
        <span className="w5b-color-chip" aria-hidden="true" style={{ ['--w5b-ink' as string]: swatchVar(key) }}>
          {SWATCH_GLYPHS[key]}
        </span>
      ) : (
        <Icon name="palette" />
      )}
    </button>
  )
}

function TagColorSheet({ tag, onClose }: { tag: Tag | null; onClose: () => void }) {
  const [color, setColor] = useState<ProjectColor | null>(null)
  useEffect(() => {
    if (tag) setColor(tag.color?.trim() ? swatchKey(tag.color) : null)
  }, [tag])
  const save = async () => {
    if (!tag) return
    await saveCatalogItem<Tag>('tags', tag.id, { color: color ? swatchHex(color) : null })
    haptic.confirm()
    onClose()
  }
  return (
    <Sheet
      open={!!tag}
      onClose={onClose}
      title={tag ? `Color de #${tag.name}` : 'Color'}
      footer={
        <>
          <span className="spacer" />
          <button type="button" className="cw-button" onClick={() => void save()}>
            Guardar
          </button>
        </>
      }
    >
      <div className="form-stack">
        <p className="muted small">Las metas y gráficos de esta etiqueta heredan su color cuando no hay proyecto.</p>
        <TagSwatches value={color} onChange={setColor} />
      </div>
    </Sheet>
  )
}

const ICON_CHOICES = ['bolt', 'code', 'edit_note', 'menu_book', 'call', 'groups', 'fitness_center', 'school', 'brush', 'mail', 'coffee', 'self_improvement']
const ICON_LABELS: Record<string, string> = {
  bolt: 'Rayo',
  code: 'Código',
  edit_note: 'Notas',
  menu_book: 'Libro',
  call: 'Llamada',
  groups: 'Reunión',
  fitness_center: 'Ejercicio',
  school: 'Estudio',
  brush: 'Pincel',
  mail: 'Correo',
  coffee: 'Café',
  self_improvement: 'Meditación',
}

function QuickTab({ creating, onCreated }: TabProps) {
  const { catalog } = useApp()
  const lk = useLookup(catalog)
  const [editing, setEditing] = useState<QuickActivity | 'new' | null>(null)
  const list = [...catalog.quick_activities].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'es'))
  return (
    <>
      {list.length === 0 ? (
        <EmptyState icon="bolt" title="Sin actividades rápidas" body="Guarda combinaciones frecuentes y arráncalas con un toque desde el reloj o el panel." />
      ) : (
        <ul className="cat-list">
          {list.map((a) => (
            <li key={a.id} className="cat-row" data-archived={a.archived ? 'true' : undefined}>
              <span className="cat-symbol" style={{ color: swatchVar(swatchKey(a.color)) }}>
                <EmojiPicker
                  value={a.icon || 'bolt'}
                  color={a.color}
                  size={22}
                  label={`Distintivo de ${a.name}`}
                  onChange={(next) => void saveCatalogItem<QuickActivity>('quick_activities', a.id, { icon: next })}
                />
              </span>
              <span className="cat-main">
                <span className="cat-name">{a.name}</span>
                <span className="cat-meta">
                  <span>{a.project_id ? lk.projectName(a.project_id) : 'Sin proyecto'}</span>
                  {a.archived && <span className="tag-pill">Archivada</span>}
                </span>
              </span>
              <span className="cat-actions">
                <label className="switch cat-wear">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={a.pinned_to_wear}
                    onChange={(e) => void saveCatalogItem<QuickActivity>('quick_activities', a.id, { pinned_to_wear: e.target.checked })}
                  />
                  <Icon name="watch" size={18} /> Wear OS
                </label>
                <button type="button" className="icon-btn" aria-label={`Editar ${a.name}`} title="Editar" onClick={() => setEditing(a)}>
                  <Icon name="edit" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <QuickForm
        editing={creating ? 'new' : editing}
        onClose={() => {
          setEditing(null)
          onCreated()
        }}
      />
    </>
  )
}

function QuickForm({ editing, onClose }: { editing: QuickActivity | 'new' | null; onClose: () => void }) {
  const a = editing && editing !== 'new' ? editing : null
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [assign, setAssign] = useState<Assignment>({ project_id: null, task_id: null, tag_ids: [] })
  const [color, setColor] = useState<ProjectColor>('copper')
  const [icon, setIcon] = useState<string | null>('bolt')
  const [wear, setWear] = useState(false)
  const [order, setOrder] = useState(0)
  useEffect(() => {
    if (!editing) return
    setName(a?.name ?? '')
    setDescription(a?.description ?? '')
    setAssign({ project_id: a?.project_id ?? null, task_id: a?.task_id ?? null, tag_ids: a?.tag_ids ?? [] })
    setColor(a ? swatchKey(a.color) : 'copper')
    setIcon(a?.icon ?? 'bolt')
    setWear(a?.pinned_to_wear ?? false)
    setOrder(a?.sort_order ?? 0)
  }, [editing, a])

  const save = async () => {
    if (!name.trim()) return
    await saveCatalogItem<QuickActivity>('quick_activities', a?.id ?? null, {
      name: name.trim(),
      description: description.trim(),
      ...assign,
      color: swatchHex(color),
      icon: icon?.trim() || null,
      pinned_to_wear: wear,
      sort_order: order,
    })
    onClose()
  }

  return (
    <Sheet
      open={!!editing}
      onClose={onClose}
      title={a ? 'Editar actividad rápida' : 'Nueva actividad rápida'}
      footer={
        <>
          {a && (
            <>
              <button
                type="button"
                className="cw-button btn-outline"
                onClick={() => {
                  void deleteCatalogItem('quick_activities', a.id)
                  onClose()
                }}
              >
                Eliminar
              </button>
              <button
                type="button"
                className="cw-button"
                data-tone="tonal"
                onClick={() => {
                  void saveCatalogItem<QuickActivity>('quick_activities', a.id, { archived: !a.archived })
                  onClose()
                }}
              >
                {a.archived ? 'Restaurar' : 'Archivar'}
              </button>
            </>
          )}
          <span className="spacer" />
          <button type="button" className="cw-button" onClick={() => void save()} disabled={!name.trim()}>
            Guardar
          </button>
        </>
      }
    >
      <form className="form-stack" onSubmit={(e) => (e.preventDefault(), void save())}>
        <label className="field">
          <span className="field-label">Nombre visible</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} required placeholder="Ej.: Revisión de correo" />
        </label>
        <label className="field">
          <span className="field-label">Descripción del registro</span>
          <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Se usa como descripción al iniciar" />
        </label>
        <div className="field">
          <span className="field-label">Proyecto, tarea y etiquetas</span>
          <AssignPicker value={assign} onChange={setAssign} />
        </div>
        <div className="field">
          <span className="field-label">Color</span>
          <SwatchPicker value={color} onChange={setColor} />
        </div>
        <div className="field">
          <span className="field-label" id="qa-icon">
            Distintivo
          </span>
          <div className="qa-mark-row">
            <EmojiPicker value={activityMarkKind(icon) === 'emoji' ? icon : null} color={swatchHex(color)} label="Emoji de la actividad" onChange={(v) => setIcon(v ?? 'bolt')} />
            <span className="qa-mark-preview" aria-hidden="true">
              <ActivityMark icon={icon} color={swatchHex(color)} size={20} />
            </span>
            <span className="muted small">Un emoji o uno de estos iconos</span>
          </div>
          <div className="icon-choices" role="radiogroup" aria-labelledby="qa-icon">
            {ICON_CHOICES.map((i) => (
              <button
                key={i}
                type="button"
                role="radio"
                aria-checked={icon === i}
                className="icon-choice"
                onClick={() => {
                  haptic.light()
                  setIcon(i)
                }}
                aria-label={ICON_LABELS[i] ?? i}
              >
                <Icon name={i} filled={icon === i} />
              </button>
            ))}
          </div>
        </div>
        <label className="field">
          <span className="field-label">Orden</span>
          <input className="input" type="number" value={order} onChange={(e) => setOrder(Number(e.target.value) || 0)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={wear} onChange={(e) => setWear(e.target.checked)} /> Fijar en el reloj Wear OS
        </label>
      </form>
    </Sheet>
  )
}
