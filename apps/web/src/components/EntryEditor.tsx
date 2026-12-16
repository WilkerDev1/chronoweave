import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { api, errorMessage } from '../lib/api'
import { haptic } from '../lib/haptics'
import { useLookup } from '../lib/lookup'
import { renderMarkdown } from '../lib/markdown'
import { storage } from '../lib/storage'
import { startTimerGuarded } from '../lib/singleTimer'
import { createEntry, deleteEntry, findEntry, showSnack, splitEntry, updateEntry, useApp, useNow } from '../lib/store'
import { elapsedMs, segmentIntervals, splitAtError } from '../lib/timer'
import { fmtClock, fmtDuration, fmtTime, fromLocalInput, toLocalInput } from '../lib/time'
import type { DurationFormat, EntryKind, TimeEntry, TimeFormat, Uuid } from '../lib/types'
import { AttachmentStrip } from '../features/journal/Attachments'
import { ActivityMark, markFor } from './ActivityMark'
import { AssignPicker, type Assignment } from './AssignPicker'
import { dirtyAttr, useSheetDiscard } from './dirty'
import { validateRange } from './dials/dialMath'
import { TimeRangeField } from './dials/TimeRangeField'
import { ErrorBoundary } from './ErrorBoundary'
import { Icon } from './Icon'
import { Sheet } from './Sheet'
import { CwCombobox } from './CwCombobox'
import { onTablistKey } from './tabs'

const NOTES_TABS = ['write', 'preview'] as const

export interface EditorDraft {
  start: number
  end: number
  kind: EntryKind
  project_id?: string | null
  /** Task to preselect (ignored unless it belongs to `project_id`'s project when both are set). */
  task_id?: Uuid | null
  /** Tags to preselect on a new draft. */
  tag_ids?: Uuid[]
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
  const { settings, catalog } = useApp()
  const lk = useLookup(catalog)
  const tz = settings.timezone
  const active = entry ? entry.state !== 'completed' : false
  const now = useNow(1000, active)
  const draftKey = entry ? `entry:${entry.id}` : 'new'
  const descKey = `${draftKey}:description`
  // Unsaved description survives store updates (attachment uploads, SSE refreshes) and remounts.
  const [description, setDescription] = useState(() => storage.getDraft(descKey) ?? entry?.description ?? draft?.description ?? '')
  const [assign, setAssign] = useState<Assignment>({
    project_id: entry?.project_id ?? draft?.project_id ?? null,
    task_id: entry ? (entry.task_id ?? null) : (draft?.task_id ?? null),
    tag_ids: entry ? (entry.tag_ids ?? []) : [...(draft?.tag_ids ?? [])],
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
  const [moreOpen, setMoreOpen] = useState(false)
  const [splitting, setSplitting] = useState(false)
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
  const mark = markFor(lk, { quick_activity_id: entry?.quick_activity_id, project_id: assign.project_id })
  const dirty = dirtyAttr(draftState, initial) === 'true'
  // «Dividir aquí» needs a finished entry with real interior time and no pending sync.
  const canSplit = !!entry && !active && !!entry.end_time && !entry.id.startsWith('tmp-') && elapsedMs(entry) >= 120_000

  const save = async () => {
    setError(null)
    const blocking = validateRange(start, endInput, tz, active).find((i) => i.level === 'error')
    if (blocking) {
      setError(blocking.message)
      haptic.error()
      return
    }
    if (!active && !(eMs > sMs)) {
      setError('El fin debe ser posterior al inicio.')
      haptic.error()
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
      haptic.confirm()
      openEditor(null)
    } catch {
      /* the store already reported the error */
      haptic.error()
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
          {mark.icon && <ActivityMark icon={mark.icon} color={mark.color} size={20} />}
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
        <CwCombobox id="editor-description" value={description} onChange={setDescription} suggestions={suggestions} placeholder="¿En qué trabajaste?" />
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

      {entry ? (
        <div className="field">
          <span className="field-label">Archivos adjuntos</span>
          <AttachmentStrip entry={entry} />
        </div>
      ) : (
        <p className="muted small">
          <Icon name="attach_file" size={16} /> Podrás adjuntar fotos, audio y archivos después de guardar.
        </p>
      )}

      {entry && moreOpen && (
        <div className="mm-more" id="editor-more">
          {splitting ? (
            <SplitPanel
              entry={entry}
              tz={tz}
              df={settings.duration_format}
              tf={settings.time_format}
              blocked={dirty ? 'Guarda o cancela tus cambios antes de dividir.' : null}
              onCancel={() => setSplitting(false)}
            />
          ) : (
            <div className="mm-more-list">
              {canSplit ? (
                <button type="button" className="cw-button btn-outline" onClick={() => (setSplitting(true), haptic.light())}>
                  <Icon name="content_cut" size={20} /> Dividir aquí
                </button>
              ) : (
                <p className="muted small">
                  {active
                    ? 'Detén el temporizador para poder dividir el registro.'
                    : 'Solo se pueden dividir registros terminados y sincronizados de al menos 2 minutos.'}
                </p>
              )}
            </div>
          )}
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
              void startTimerGuarded({
                description: entry.description,
                project_id: entry.project_id,
                task_id: entry.task_id,
                tag_ids: entry.tag_ids,
                quick_activity_id: entry.quick_activity_id ?? null,
              })
            }}
          >
            <Icon name="replay" size={20} /> Continuar
          </button>
        )}
        {entry && (
          <button
            type="button"
            className="cw-button btn-outline"
            aria-expanded={moreOpen}
            aria-controls="editor-more"
            onClick={() => {
              setMoreOpen((o) => !o)
              setSplitting(false)
              haptic.light()
            }}
          >
            <Icon name="more_horiz" size={20} /> Más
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

/** Worked time of `entry` inside [a, b], honouring pauses between segments. */
function workedBetween(entry: TimeEntry, a: number, b: number): number {
  let ms = 0
  for (const [s, e] of segmentIntervals(entry)) ms += Math.max(0, Math.min(e, b) - Math.max(s, a))
  return ms
}

const MINUTE = 60_000

/**
 * «Dividir aquí»: pick an interior instant (strictly between the first segment's start
 * and the last segment's end) and preview both parts' worked time. The server splits
 * the segments in one transaction; notes and attachments stay on the original (part 1).
 */
function SplitPanel({
  entry,
  tz,
  df,
  tf,
  blocked,
  onCancel,
}: {
  entry: TimeEntry
  tz: string
  df: DurationFormat
  tf: TimeFormat
  blocked: string | null
  onCancel: () => void
}) {
  const spans = segmentIntervals(entry)
  const first = spans[0]?.[0] ?? Date.parse(entry.start_time)
  const last = spans[spans.length - 1]?.[1] ?? Date.parse(entry.end_time ?? entry.start_time)
  // Whole minutes strictly inside the entry.
  const lo = Math.ceil((first + 1) / MINUTE) * MINUTE
  const hi = Math.floor((last - 1) / MINUTE) * MINUTE
  const [at, setAt] = useState(() => clampMinute(first + (last - first) / 2, lo, hi))
  const [value, setValue] = useState(() => toLocalInput(at, tz))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const part1 = workedBetween(entry, first, at)
  const part2 = workedBetween(entry, at, last)
  // Same rule as the store / server (`splitAtError`), plus: both halves keep worked time.
  const invalid = !Number.isFinite(at)
    ? 'La hora de división no es válida.'
    : splitAtError(entry, new Date(at).toISOString())
      ? `Elige una hora entre ${fmtTime(first, tz, tf)} y ${fmtTime(last, tz, tf)}.`
      : part1 <= 0 || part2 <= 0
        ? 'Ambas partes deben conservar tiempo registrado.'
        : null
  const share = part1 + part2 > 0 ? (part1 / (part1 + part2)) * 100 : 50

  const pickMs = (ms: number) => {
    setAt(ms)
    setValue(toLocalInput(ms, tz))
    setError(null)
  }

  const confirm = async () => {
    if (invalid || blocked) {
      haptic.error()
      setError(invalid ?? blocked)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await splitEntry(entry.id, new Date(at).toISOString())
      haptic.confirm()
      openEditor(null)
      const second = res?.second
      showSnack(
        `Registro dividido: ${fmtDuration(part1, df)} + ${fmtDuration(part2, df)}`,
        second ? { actionLabel: 'Ver parte 2', action: () => openEditor({ entryId: second.id }) } : {},
      )
    } catch (e) {
      haptic.error()
      setError(errorMessage(e))
      showSnack(errorMessage(e), { tone: 'error' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="mm-split" aria-labelledby="split-title" data-draft="false">
      <h3 id="split-title" className="mm-split-head">
        <Icon name="content_cut" size={20} /> Dividir aquí
      </h3>
      {hi > lo && (
        <input
          type="range"
          className="mm-split-range"
          min={lo}
          max={hi}
          step={MINUTE}
          value={clampMinute(at, lo, hi)}
          aria-label="Hora de corte"
          aria-valuetext={fmtTime(at, tz, tf)}
          onChange={(e) => (pickMs(Number(e.target.value)), haptic.tick())}
        />
      )}
      <label className="field">
        <span className="field-label">Hora de corte</span>
        <input
          className="input"
          type="datetime-local"
          step={60}
          value={value}
          min={toLocalInput(lo, tz)}
          max={toLocalInput(hi, tz)}
          aria-invalid={!!invalid || undefined}
          onChange={(e) => {
            setValue(e.target.value)
            setError(null)
            if (e.target.value) setAt(fromLocalInput(e.target.value, tz))
          }}
        />
      </label>
      <div className="mm-split-bar" aria-hidden="true">
        <span style={{ inlineSize: `${share}%` }} />
        <span style={{ inlineSize: `${100 - share}%` }} />
      </div>
      <dl className="mm-split-parts" aria-live="polite">
        <div className="mm-split-part">
          <dt>
            Parte 1 · {fmtTime(first, tz, tf)}–{fmtTime(at, tz, tf)}
          </dt>
          <dd className="cw-metric">{fmtDuration(part1, df)}</dd>
        </div>
        <div className="mm-split-part">
          <dt>
            Parte 2 · {fmtTime(at, tz, tf)}–{fmtTime(last, tz, tf)}
          </dt>
          <dd className="cw-metric">{fmtDuration(part2, df)}</dd>
        </div>
      </dl>
      <p className="muted small">Las notas y los adjuntos se quedan en la parte 1. Las pausas se respetan.</p>
      {(error || invalid || blocked) && (
        <p className="form-error" role="alert">
          {error ?? invalid ?? blocked}
        </p>
      )}
      <div className="mm-split-actions">
        <button type="button" className="cw-button" data-tone="tonal" onClick={onCancel}>
          Cancelar
        </button>
        <button type="button" className="cw-button" disabled={busy || !!invalid || !!blocked} onClick={() => void confirm()}>
          <Icon name="content_cut" size={20} /> {busy ? 'Dividiendo…' : 'Dividir'}
        </button>
      </div>
    </section>
  )
}

function clampMinute(ms: number, lo: number, hi: number): number {
  const m = Math.round(ms / MINUTE) * MINUTE
  return hi >= lo ? Math.min(hi, Math.max(lo, m)) : ms
}
