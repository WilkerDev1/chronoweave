// «¿Qué cuenta para esta meta?»: one picker for a goal's `GoalFilter`.
// Todo el tiempo, or any natural combination of a project, one of its tasks and
// tags (any / all of them). Chips only — no native select element. The summary on top
// names the scope with `describeScope` and wears its `scopeIdentity`.

import { useId, useMemo, useState } from 'react'
import { haptic } from '../lib/haptics'
import { useLookup } from '../lib/lookup'
import { canonicalFilter, compactFilter, describeScope, scopeIdentity, type ResolvedFilter, type ScopeIdentity } from '../lib/scope'
import { useApp } from '../lib/store'
import type { GoalFilter, TagMatch } from '../lib/types'
import { ActivityMark } from './ActivityMark'
import { Icon } from './Icon'

/** A scope's badge: the inherited emoji / icon, else its color dot, else «all time». */
export function ScopeBadge({ identity, size = 20 }: { identity: ScopeIdentity; size?: number }) {
  if (identity.source === 'none') {
    return (
      <span className="cw-scope-badge" data-source="none" aria-hidden="true">
        <Icon name="all_inclusive" size={size} />
      </span>
    )
  }
  return (
    <span className="cw-scope-badge" data-source={identity.source} aria-hidden="true">
      <ActivityMark icon={identity.icon} color={identity.color} size={size} />
    </span>
  )
}

const SEARCH_FROM = 9

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()

export interface GoalScopePickerProps {
  value: GoalFilter | null | undefined
  onChange: (next: GoalFilter) => void
  /** Accessible name of the whole picker. */
  label?: string
}

export function GoalScopePicker({ value, onChange, label = 'Qué cuenta para la meta' }: GoalScopePickerProps) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const uid = useId()
  const [q, setQ] = useState('')

  // A task always shows inside its project, so a task-only scope reads naturally.
  const f = useMemo<ResolvedFilter>(() => {
    const c = canonicalFilter(value)
    if (c.task_id && !c.project_id) {
      const t = lk.task(c.task_id)
      if (t) return { ...c, project_id: t.project_id }
    }
    return c
  }, [value, lk])

  const emit = (next: ResolvedFilter) => {
    haptic.light()
    onChange(compactFilter(canonicalFilter(next)))
  }

  const all = !f.project_id && !f.task_id && f.tag_ids.length === 0
  const desc = describeScope(f, lk)
  const identity = scopeIdentity(f, lk)
  const needle = fold(q)
  const hit = (name: string) => !needle || fold(name).includes(needle)

  // Archived (and completed tasks) stay hidden unless they are the current choice.
  const projects = lk.projects.filter((p) => (!p.archived || p.id === f.project_id) && (p.id === f.project_id || hit(p.name)))
  const tasks = f.project_id ? lk.tasksOf(f.project_id).filter((t) => (t.id === f.task_id || (!t.archived && !t.completed)) && (t.id === f.task_id || hit(t.name))) : []
  const tags = [...app.catalog.tags]
    .filter((t) => (!t.archived || f.tag_ids.includes(t.id)) && (f.tag_ids.includes(t.id) || hit(t.name)))
    .sort((a, b) => Number(f.tag_ids.includes(b.id)) - Number(f.tag_ids.includes(a.id)) || a.name.localeCompare(b.name, 'es'))
  const searchable = app.catalog.projects.length + app.catalog.tags.length >= SEARCH_FROM

  const pickProject = (id: string) => {
    const same = f.project_id === id
    emit({ ...f, project_id: same ? null : id, task_id: same ? null : f.task_id && lk.task(f.task_id)?.project_id === id ? f.task_id : null })
  }
  const pickTask = (id: string) => emit({ ...f, task_id: f.task_id === id ? null : id })
  const toggleTag = (id: string) => emit({ ...f, tag_ids: f.tag_ids.includes(id) ? f.tag_ids.filter((x) => x !== id) : [...f.tag_ids, id] })
  const setMatch = (m: TagMatch) => m !== f.tag_match && emit({ ...f, tag_match: m })

  return (
    <div className="cw-gsp" role="group" aria-labelledby={`${uid}-title`}>
      <span id={`${uid}-title`} className="field-label">
        {label}
      </span>

      <div className="cw-gsp__summary" data-kind={desc.kind} aria-live="polite">
        <ScopeBadge identity={identity} size={22} />
        <span className="cw-gsp__summary-text">
          <span className="cw-gsp__summary-label">{desc.label}</span>
          <span className="cw-gsp__summary-aria">{desc.aria}.</span>
        </span>
      </div>

      <button type="button" className="cw-gsp__all" aria-pressed={all} onClick={() => !all && emit(canonicalFilter(null))}>
        <Icon name={all ? 'check_circle' : 'all_inclusive'} size={20} filled={all} />
        <span>
          <span className="cw-gsp__all-title">Todo el tiempo</span>
          <span className="cw-gsp__all-sub">Cualquier registro cuenta</span>
        </span>
      </button>

      {searchable && (
        <label className="cw-gsp__search">
          <Icon name="search" size={20} />
          <span className="sr-only">Buscar proyecto, tarea o etiqueta</span>
          <input type="search" value={q} placeholder="Buscar proyecto, tarea o etiqueta" autoComplete="off" onChange={(e) => setQ(e.target.value)} />
        </label>
      )}

      <section className="cw-gsp__part" aria-labelledby={`${uid}-p`}>
        <h4 className="cw-gsp__head" id={`${uid}-p`}>
          Proyecto <span className="cw-gsp__opt">opcional</span>
        </h4>
        {projects.length ? (
          <div className="cw-gsp__chips" role="group" aria-labelledby={`${uid}-p`}>
            {projects.map((p) => (
              <button key={p.id} type="button" className="cw-gsp__chip" aria-pressed={f.project_id === p.id} onClick={() => pickProject(p.id)}>
                {f.project_id === p.id ? <Icon name="check" size={18} /> : <ActivityMark icon={p.icon} color={p.color} size={18} />}
                <span>{p.name}</span>
                {p.archived && <span className="cw-gsp__flag">archivado</span>}
              </button>
            ))}
          </div>
        ) : (
          <p className="cw-gsp__empty">{needle ? 'Ningún proyecto coincide.' : 'Aún no tienes proyectos.'}</p>
        )}
      </section>

      <section className="cw-gsp__part" aria-labelledby={`${uid}-t`}>
        <h4 className="cw-gsp__head" id={`${uid}-t`}>
          Tarea <span className="cw-gsp__opt">opcional</span>
        </h4>
        {!f.project_id ? (
          <p className="cw-gsp__empty">Elige un proyecto para acotar la meta a una de sus tareas.</p>
        ) : tasks.length ? (
          <div className="cw-gsp__chips" role="group" aria-labelledby={`${uid}-t`}>
            {tasks.map((t) => (
              <button key={t.id} type="button" className="cw-gsp__chip" aria-pressed={f.task_id === t.id} onClick={() => pickTask(t.id)}>
                {f.task_id === t.id && <Icon name="check" size={18} />}
                <span>{t.name}</span>
                {(t.archived || t.completed) && <span className="cw-gsp__flag">{t.archived ? 'archivada' : 'completada'}</span>}
              </button>
            ))}
          </div>
        ) : (
          <p className="cw-gsp__empty">{needle ? 'Ninguna tarea coincide.' : 'Este proyecto no tiene tareas abiertas.'}</p>
        )}
      </section>

      <section className="cw-gsp__part" aria-labelledby={`${uid}-g`}>
        <h4 className="cw-gsp__head" id={`${uid}-g`}>
          Etiquetas <span className="cw-gsp__opt">{f.tag_ids.length ? `${f.tag_ids.length} elegidas` : 'opcional'}</span>
        </h4>
        {tags.length ? (
          <div className="cw-gsp__chips" role="group" aria-labelledby={`${uid}-g`}>
            {tags.map((t) => {
              const on = f.tag_ids.includes(t.id)
              return (
                <button key={t.id} type="button" className="cw-gsp__chip" data-kind="tag" aria-pressed={on} onClick={() => toggleTag(t.id)}>
                  {on ? <Icon name="check" size={18} /> : t.icon ? <ActivityMark icon={t.icon} color={t.color} size={18} /> : <span className="cw-gsp__hash" aria-hidden="true">#</span>}
                  <span>{t.name}</span>
                </button>
              )
            })}
          </div>
        ) : (
          <p className="cw-gsp__empty">{needle ? 'Ninguna etiqueta coincide.' : 'Aún no tienes etiquetas.'}</p>
        )}
        {f.tag_ids.length >= 2 && (
          <div className="cw-gsp__match">
            <span className="cw-gsp__match-label" id={`${uid}-m`}>
              Cuenta si el registro tiene
            </span>
            <div className="cw-segments" role="group" aria-labelledby={`${uid}-m`}>
              <button type="button" aria-pressed={f.tag_match === 'any'} onClick={() => setMatch('any')}>
                Cualquiera
              </button>
              <button type="button" aria-pressed={f.tag_match === 'all'} onClick={() => setMatch('all')}>
                Todas
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
