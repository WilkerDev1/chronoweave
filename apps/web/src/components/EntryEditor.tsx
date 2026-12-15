import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { api } from '../lib/api'
import { renderMarkdown } from '../lib/markdown'
import { storage } from '../lib/storage'
import { createEntry, deleteEntry, findEntry, startTimer, updateEntry, useApp, useNow } from '../lib/store'
import { elapsedMs } from '../lib/timer'
import { fmtClock, fmtDuration, fromLocalInput, toLocalInput } from '../lib/time'
import type { EntryKind, TimeEntry } from '../lib/types'
import { AttachmentStrip } from '../features/journal/Attachments'
import { AssignPicker, type Assignment } from './AssignPicker'
import { dirtyAttr, useSheetDiscard } from './dirty'
import { validateRange } from './dials/dialMath'
import { TimeRangeField } from './dials/TimeRangeField'
import { ErrorBoundary } from './ErrorBoundary'
import { Icon } from './Icon'
import { Sheet } from './Sheet'
import { onTablistKey } from './tabs'

const NOTES_TABS = ['write', 'preview'] as const

export interface EditorDraft {
  start: number
  end: number
  kind: EntryKind
  project_id?: string | null
  description?: string
}

type Target = { entryId: string } | { draft: EditorDraft } | null

let target: Target = null
const subs = new Set<() => void>()
export function openEditor(t: Target) {
  target = t
  subs.forEach((s) => s())
}
function useTarget() {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => subs.delete(cb)
    },
    () => target,
  )
}

export function EntryEditorHost() {
  const t = useTarget()
  const app = useApp()
  const entry = t && 'entryId' in t ? (app.entries[t.entryId] ?? app.timers.find((x) => x.id === t.entryId) ?? findEntry(t.entryId)) : undefined
  const draft = t && 'draft' in t ? t.draft : undefined
  const open = !!entry || !!draft
  const key = entry?.id ?? (draft ? `draft-${draft.start}` : 'none')
  return (
    <Sheet open={open} onClose={() => openEditor(null)} title={entry ? 'Detalle del registro' : 'Nuevo registro'} wide>
      {open && (
        <ErrorBoundary variant="section" resetKey={key} label="el registro">
          <EditorForm key={key} entry={entry} draft={draft} />
        </ErrorBoundary>
      )}
    </Sheet>
  )
}

function EditorForm({ entry, draft }: { entry?: TimeEntry; draft?: EditorDraft }) {
  const { settings } = useApp()
  const tz = settings.timezone
  const active = entry ? entry.state !== 'completed' : false
  const now = useNow(1000, active)
  const draftKey = entry ? `entry:${entry.id}` : 'new'
  const descKey = `${draftKey}:description`
  // Unsaved description survives store updates (attachment uploads, SSE refreshes) and remounts.
  const [description, setDescription] = useState(() => storage.getDraft(descKey) ?? entry?.description ?? draft?.description ?? '')
  const [assign, setAssign] = useState<Assignment>({
    project_id: entry?.project_id ?? draft?.project_id ?? null,
    task_id: entry?.task_id ?? null,
    tag_ids: entry?.tag_ids ?? [],
  })
  const [kind, setKind] = useState<EntryKind>(entry?.kind ?? draft?.kind ?? 'logged')
  const startMs = entry ? Date.parse(entry.start_time) : draft!.start
  const endMs = entry ? (entry.end_time ? Date.parse(entry.end_time) : now) : draft!.end
  const [start, setStart] = useState(toLocalInput(startMs, tz))
  const [end, setEnd] = useState(toLocalInput(endMs, tz))
  const [notes, setNotes] = useState(() => storage.getDraft(draftKey) ?? entry?.notes ?? '')
  const [notesTab, setNotesTab] = useState<'write' | 'preview'>('write')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [suggestions, setSuggestions] = useState<string[]>([])
  const formRef = useRef<HTMLFormElement>(null)

  // Dirty when any field differs from what the form opened with (the end of an active
  // entry follows the clock and is not part of the draft).
  const draftState = { description, assign, kind, start, end: active ? null : end, notes }
  const [initial] = useState(() => draftState)
  useSheetDiscard(formRef, () => {
    storage.setDraft(draftKey, null)
    storage.setDraft(descKey, null)
  })

  // Preserve note drafts across navigation until saved.
  useEffect(() => {
    const original = entry?.notes ?? ''
    storage.setDraft(draftKey, notes !== original ? notes : null)
  }, [notes, draftKey, entry?.notes])

  useEffect(() => {
    if (!entry) return
    storage.setDraft(descKey, description !== entry.description ? description : null)
  }, [description, descKey, entry])

  useEffect(() => {
    if (description.trim().length < 2) return
    const t = setTimeout(() => {
      api.descriptions(description.trim()).then((list) => setSuggestions(list.slice(0, 8)), () => undefined)
    }, 250)
    return () => clearTimeout(t)
  }, [description])

  const endInput = active ? toLocalInput(now, tz) : end
  // An untouched wall time keeps its original instant, so a repeated (fall-back)
  // hour is never silently moved to its first occurrence.
  const sMs = start === toLocalInput(startMs, tz) ? startMs : fromLocalInput(start, tz)
  const eMs = active ? now : end === toLocalInput(endMs, tz) ? endMs : fromLocalInput(end, tz)
  const preview = useMemo(() => (notesTab === 'preview' ? renderMarkdown(notes) : ''), [notesTab, notes])
  const edited = entry && Date.parse(entry.updated_at) - Date.parse(entry.created_at) > 60_000

  const save = async () => {
    setError(null)
    const blocking = validateRange(start, endInput, tz, active).find((i) => i.level === 'error')
    if (blocking) {
      setError(blocking.message)
      return
    }
    if (!active && !(eMs > sMs)) {
      setError('El fin debe ser posterior al inicio.')
      return
    }
    setSaving(true)
    try {
      const fields = { description: description.trim(), notes, ...assign }
      if (entry) {
        const patch: Parameters<typeof updateEntry>[1] = { ...fields }
        if (!active) {
          patch.kind = kind
          if (sMs !== Date.parse(entry.start_time)) patch.start_time = new Date(sMs).toISOString()
          if (entry.end_time && eMs !== Date.parse(entry.end_time)) patch.end_time = new Date(eMs).toISOString()
        } else if (sMs !== Date.parse(entry.start_time) && sMs < Date.now()) {
          patch.start_time = new Date(sMs).toISOString()
        }
        await updateEntry(entry.id, patch)
      } else {
        await createEntry({ ...fields, kind, start_time: new Date(sMs).toISOString(), end_time: new Date(eMs).toISOString() })
      }
      storage.setDraft(draftKey, null)
      storage.setDraft(descKey, null)
      openEditor(null)
    } catch {
      /* the store already reported the error */
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      ref={formRef}
      className="editor"
      data-dirty={dirtyAttr(draftState, initial)}
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      {entry && (
        <div className="editor-status">
          {active ? (
            <span className="state-pill" data-state={entry.state}>
              {entry.state === 'running' ? <span className="live-dot" aria-hidden="true" /> : <Icon name="pause" size={18} />}
              {entry.state === 'running' ? 'En marcha' : 'En pausa'} · <span className="cw-timer">{fmtClock(elapsedMs(entry, now))}</span>
            </span>
          ) : (
            <span className="state-pill" data-state={entry.kind}>
              <Icon name={entry.kind === 'planned' ? 'event' : 'check'} size={18} />
              {entry.kind === 'planned' ? 'Planificado' : 'Registrado'} · {fmtDuration(elapsedMs(entry), settings.duration_format)}
            </span>
          )}
          {edited && <span className="muted">Editado</span>}
          {entry._pending && <span className="pending-badge">Pendiente de sincronizar</span>}
        </div>
      )}

      <label className="field">
        <span className="field-label">Descripción</span>
        <input
          className="input"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="¿En qué trabajaste?"
          list="editor-descriptions"
          autoComplete="off"
        />
        <datalist id="editor-descriptions">
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      </label>

      <div className="field">
        <span className="field-label">Proyecto, tarea y etiquetas</span>
        <AssignPicker value={assign} onChange={setAssign} />
      </div>

      {!active && (
        <div className="cw-segments" role="group" aria-label="Tipo de registro">
          <button type="button" aria-pressed={kind === 'logged'} onClick={() => setKind('logged')}>
            <Icon name="check" size={20} /> Registrado
          </button>
          <button type="button" aria-pressed={kind === 'planned'} onClick={() => setKind('planned')}>
            <Icon name="event" size={20} /> Planificado
          </button>
        </div>
      )}

      <TimeRangeField
        start={start}
        end={endInput}
        tz={tz}
        kind={kind}
        active={active}
        timeFormat={settings.time_format}
        onChange={(next) => {
          setStart(next.start)
          if (!active) setEnd(next.end)
        }}
      />

      <div className="field">
        <div className="notes-head">
          <span className="field-label" id="notes-label">
            Notas
          </span>
          <div className="mini-tabs" role="tablist" aria-label="Modo de notas" onKeyDown={(e) => onTablistKey(e, NOTES_TABS, notesTab, setNotesTab)}>
            <button type="button" role="tab" aria-selected={notesTab === 'write'} tabIndex={notesTab === 'write' ? 0 : -1} onClick={() => setNotesTab('write')}>
              Escribir
            </button>
            <button type="button" role="tab" aria-selected={notesTab === 'preview'} tabIndex={notesTab === 'preview' ? 0 : -1} onClick={() => setNotesTab('preview')}>
              Vista previa
            </button>
          </div>
        </div>
        {notesTab === 'write' ? (
          <textarea
            className="input textarea"
            aria-labelledby="notes-label"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={6}
            placeholder="Texto plano o Markdown: **negrita**, listas, [enlaces](https://…)"
          />
        ) : (
          <div className="markdown" aria-labelledby="notes-label" dangerouslySetInnerHTML={{ __html: preview || '<p class="muted">Sin notas.</p>' }} />
        )}
      </div>

      {entry && (
        <div className="field">
          <span className="field-label">Archivos adjuntos</span>
          <AttachmentStrip entry={entry} />
        </div>
      )}

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      <div className="editor-actions">
        {entry && (
          <button
            type="button"
            className="cw-button btn-danger"
            onClick={() => {
              openEditor(null)
              void deleteEntry(entry.id)
            }}
          >
            <Icon name="delete" size={20} /> Eliminar
          </button>
        )}
        {entry && !active && entry.kind === 'logged' && (
          <button
            type="button"
            className="cw-button"
            data-tone="tonal"
            onClick={() => {
              openEditor(null)
              void startTimer({ description: entry.description, project_id: entry.project_id, task_id: entry.task_id, tag_ids: entry.tag_ids })
            }}
          >
            <Icon name="replay" size={20} /> Continuar
          </button>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="cw-button"
          data-tone="tonal"
          onClick={() => {
            storage.setDraft(descKey, null)
            openEditor(null)
          }}
        >
          Cancelar
        </button>
        <button type="submit" className="cw-button" disabled={saving}>
          <Icon name="save" size={20} /> Guardar
        </button>
      </div>
    </form>
  )
}
