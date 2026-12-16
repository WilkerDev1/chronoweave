import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { NO_PROJECT } from '../../lib/analytics'
import { haptic } from '../../lib/haptics'
import type { Lookup } from '../../lib/lookup'
import { findEntry, showSnack, updateEntry } from '../../lib/store'
import { dayKey, fmtDayMonth, fmtTime, fmtWeekdayShort } from '../../lib/time'
import type { DurationFormat, PatchEntryInput, TimeFormat } from '../../lib/types'
import { openEditor } from '../../components/EntryEditor'
import { Icon } from '../../components/Icon'
import { CwSelect } from '../../components/CwSelect'
import { ProjectMark } from '../../components/ProjectMark'
import { exactDuration, sortRows, sumRows, type DetailRow, type SortDir, type SortKey } from './desktopReports'

/** Rows rendered at once; «Mostrar más» reveals the next batch. */
const PAGE = 200

const COLUMNS: Array<{ key: SortKey; label: string; first: SortDir; className: string }> = [
  { key: 'description', label: 'Descripción', first: 'asc', className: 'rd-col-desc' },
  { key: 'duration', label: 'Duración', first: 'desc', className: 'rd-col-dur' },
  { key: 'project', label: 'Proyecto', first: 'asc', className: 'rd-col-proj' },
  { key: 'tags', label: 'Etiquetas', first: 'asc', className: 'rd-col-tags' },
  { key: 'start', label: 'Hora | Fecha', first: 'desc', className: 'rd-col-when' },
]

interface Draft {
  id: string
  description: string
  projectId: string
}

/**
 * «Detallado»: every logged entry of the filtered range, durations clipped to it, so the
 * footer equals «Total registrado». Sortable headers (aria-sort, ID tie-break). Click or
 * Enter on a row edits description and project in place; Enter saves, Escape reverts,
 * focus returns to the row. «Editor completo» opens notes and attachments.
 */
export function DetailedTable({
  rows,
  lk,
  tz,
  tf,
  df,
  totalLogged,
}: {
  rows: DetailRow[]
  lk: Lookup
  tz: string
  tf: TimeFormat
  df: DurationFormat
  totalLogged: number
}) {
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'start', dir: 'desc' })
  const [limit, setLimit] = useState(PAGE)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const bodyRef = useRef<HTMLTableSectionElement>(null)
  const pendingFocus = useRef<string | null>(null)

  const names = useMemo(() => ({ project: (id: string | null) => lk.projectName(id), tag: lk.tagName }), [lk])
  const sorted = useMemo(() => sortRows(rows, sort.key, sort.dir, names), [rows, sort, names])
  const total = useMemo(() => sumRows(rows), [rows])
  const shown = sorted.slice(0, limit)

  // After a save or revert the row may move (new sort position): focus it where it lands.
  useEffect(() => {
    const id = pendingFocus.current
    if (!id || draft) return
    pendingFocus.current = null
    const el = bodyRef.current?.querySelector<HTMLElement>(`tr[data-id="${CSS.escape(id)}"]`)
    el?.focus()
  })

  const toggleSort = (key: SortKey, first: SortDir) => {
    haptic.light()
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: first }))
  }

  const startEdit = (r: DetailRow) => {
    if (draft?.id === r.id) return
    haptic.light()
    setDraft({ id: r.id, description: r.description, projectId: r.projectId ?? NO_PROJECT })
  }

  const cancel = () => {
    if (!draft) return
    pendingFocus.current = draft.id
    setDraft(null)
  }

  const save = async () => {
    if (!draft || saving) return
    const row = rows.find((r) => r.id === draft.id)
    const projectId = draft.projectId === NO_PROJECT ? null : draft.projectId
    const patch: PatchEntryInput = {}
    if (row && draft.description.trim() !== row.description) patch.description = draft.description.trim()
    if (row && projectId !== row.projectId) {
      patch.project_id = projectId
      // A task from another project would contradict the new project.
      const task = lk.task(row.taskId)
      if (task && task.project_id !== projectId) patch.task_id = null
    }
    if (!Object.keys(patch).length) {
      cancel()
      return
    }
    setSaving(true)
    try {
      await updateEntry(draft.id, patch)
      haptic.confirm()
      pendingFocus.current = draft.id
      setDraft(null)
    } catch {
      // The store already explained the error; keep the draft so nothing typed is lost.
      haptic.error()
    } finally {
      setSaving(false)
    }
  }

  const openFull = async (id: string) => {
    // Valid inline changes are saved first so the full editor shows them.
    if (draft?.id === id) await save()
    if (!findEntry(id)) {
      showSnack('Ese registro ya no está disponible.')
      return
    }
    haptic.light()
    openEditor({ entryId: id })
  }

  const onEditKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault()
      void save()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      cancel()
    }
  }

  if (!rows.length)
    return (
      <p className="muted rd-empty" role="status">
        Ningún registro coincide con el periodo y los filtros.
      </p>
    )

  return (
    <div className="rd-detail">
      <div className="rd-scroll" role="region" aria-label="Registros detallados" tabIndex={0}>
        <table className="rd-table rd-table--detail">
          <caption className="sr-only">
            Registros del periodo. Activa una fila para editar su descripción y proyecto.
          </caption>
          <thead>
            <tr>
              {COLUMNS.map((c) => {
                const active = sort.key === c.key
                return (
                  <th
                    key={c.key}
                    scope="col"
                    className={c.className}
                    aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                  >
                    <button type="button" className="rd-sort" onClick={() => toggleSort(c.key, c.first)}>
                      {c.label}
                      <Icon
                        name={active ? (sort.dir === 'asc' ? 'arrow_upward' : 'arrow_downward') : 'unfold_more'}
                        size={18}
                        className="rd-sort-icon"
                      />
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody ref={bodyRef}>
            {shown.map((r) => {
              const editing = draft?.id === r.id
              const project = r.projectId ? lk.project(r.projectId) : undefined
              const projectName = lk.projectName(r.projectId)
              const task = lk.taskName(r.taskId)
              const day = dayKey(r.start, tz)
              const when = `${fmtTime(r.start, tz, tf)} – ${r.running ? 'en marcha' : fmtTime(r.end, tz, tf)}`
              const date = `${fmtWeekdayShort(day)} ${fmtDayMonth(day)}`
              return (
                <tr
                  key={r.id}
                  data-id={r.id}
                  data-editing={editing ? 'true' : undefined}
                  tabIndex={editing ? -1 : 0}
                  aria-label={editing ? undefined : `${r.description || 'Sin descripción'}, ${exactDuration(r.ms, df)}, ${projectName}, ${date}. Enter para editar`}
                  onClick={(e) => {
                    if (editing || (e.target as HTMLElement).closest('button, input, select, a')) return
                    startEdit(r)
                  }}
                  onKeyDown={(e) => {
                    if (editing || e.target !== e.currentTarget) return
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      startEdit(r)
                    }
                  }}
                >
                  <td className="rd-col-desc">
                    {editing ? (
                      <input
                        className="input rd-inline-input"
                        value={draft.description}
                        aria-label="Descripción"
                        placeholder="Sin descripción"
                        autoFocus
                        disabled={saving}
                        onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                        onKeyDown={onEditKey}
                      />
                    ) : (
                      <span className="rd-desc">
                        {r.running && <span className="rd-running" aria-label="En marcha" title="En marcha" />}
                        <span className={r.description ? undefined : 'muted'}>{r.description || 'Sin descripción'}</span>
                      </span>
                    )}
                  </td>
                  <td className="rd-col-dur cw-timer">{exactDuration(r.ms, df)}</td>
                  <td className="rd-col-proj">
                    {editing ? (
                      <CwSelect
                        id={`rd-edit-project-${r.id}`}
                        label="Proyecto"
                        hideLabel
                        triggerClassName="rd-inline-input"
                        value={draft.projectId}
                        disabled={saving}
                        onChange={(v) => setDraft({ ...draft, projectId: v })}
                        onTriggerKeyDown={onEditKey}
                        searchable={lk.projects.length > 12}
                        options={[
                          { value: NO_PROJECT, label: 'Sin proyecto', leading: <ProjectMark swatch="slate" size="sm" /> },
                          ...lk.projects
                            .filter((p) => !p.archived || p.id === r.projectId)
                            .map((p) => ({ value: p.id, label: p.name, subtitle: p.archived ? 'Archivado' : undefined, leading: <ProjectMark swatch={lk.swatch(p.id)} size="sm" /> })),
                        ]}
                      />
                    ) : (
                      <span className="rd-proj">
                        <ProjectMark swatch={r.projectId ? lk.swatch(r.projectId) : 'slate'} size="sm" />
                        <span className="rd-proj-name">
                          {projectName}
                          {task && <span className="muted"> · {task}</span>}
                        </span>
                        {project?.archived && <span className="sr-only"> (archivado)</span>}
                      </span>
                    )}
                  </td>
                  <td className="rd-col-tags">
                    {r.tagIds.length ? (
                      <span className="rd-tags">
                        {r.tagIds.map((t) => (
                          <span key={t} className="rd-tag">
                            {lk.tagName(t)}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span className="muted" aria-label="Sin etiquetas">
                        —
                      </span>
                    )}
                  </td>
                  <td className="rd-col-when">
                    {editing ? (
                      <span className="rd-edit-actions" onKeyDown={onEditKey}>
                        <button type="button" className="cw-button" disabled={saving} onClick={() => void save()}>
                          <Icon name="check" size={18} /> Guardar
                        </button>
                        <button type="button" className="cw-button btn-outline" disabled={saving} onClick={cancel}>
                          Cancelar
                        </button>
                        <button type="button" className="icon-btn" aria-label="Editor completo" title="Editor completo" disabled={saving} onClick={() => void openFull(r.id)}>
                          <Icon name="open_in_full" size={20} />
                        </button>
                      </span>
                    ) : (
                      <span className="rd-when">
                        <span className="cw-metric">{when}</span>
                        <span className="muted">{date}</span>
                      </span>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" className="rd-col-desc">
                Total · {rows.length} {rows.length === 1 ? 'registro' : 'registros'}
              </th>
              <td className="rd-col-dur cw-timer">{exactDuration(total, df)}</td>
              <td colSpan={3} className="rd-foot-note">
                {Math.abs(total - totalLogged) > 999 ? (
                  <span role="status">Total registrado: {exactDuration(totalLogged, df)}</span>
                ) : (
                  <span className="muted">Coincide con Total registrado · tiempo dentro del periodo</span>
                )}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      {sorted.length > limit && (
        <button type="button" className="cw-button rd-more" data-tone="tonal" onClick={() => (setLimit((l) => l + PAGE), haptic.light())}>
          <Icon name="expand_more" size={20} /> Mostrar {Math.min(PAGE, sorted.length - limit)} más de {sorted.length - limit}
        </button>
      )}
    </div>
  )
}
