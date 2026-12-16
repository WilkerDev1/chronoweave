import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { haptic } from '../../lib/haptics'
import { swatchHex, keyForIndex } from '../../lib/colors'
import { useLookup } from '../../lib/lookup'
import { createEntry, findEntry, getState, saveCatalogItem, updateEntry, useApp, useNow } from '../../lib/store'
import { elapsedMs } from '../../lib/timer'
import { addDays, fmtClock, fromLocalInput, toLocalInput } from '../../lib/time'
import type { EntryKind, Project, Tag, TimeEntry } from '../../lib/types'
import { openEditor, type EditorDraft } from '../../components/EntryEditor'
import { validateRange } from '../../components/dials/dialMath'
import { Icon } from '../../components/Icon'
import '../../components/MenusPolish.css'
import { ProjectMark } from '../../components/ProjectMark'
import { ActivityMark } from '../../components/ActivityMark'
import { fmtShortSpan, placePopover, POPOVER_W, type Placement } from './desktop'

/** What the popover edits: a draft slot of the grid (new entry) or an existing entry by ID. */
export type PopoverTarget = { type: 'draft'; start: number; end: number; kind: EntryKind } | { type: 'entry'; id: string }

/** saved: written; dismissed: Escape or ✕ (focus goes back); outside: a press elsewhere; editor: handed to the full editor. */
export type PopoverClose = 'saved' | 'dismissed' | 'outside' | 'editor'

interface Props {
  target: PopoverTarget
  /** The block or draft the dialog sits beside (looked up again on every reposition). */
  anchor: () => HTMLElement | null
  onClose: (reason: PopoverClose) => void
}

interface Assign {
  project_id: string | null
  task_id: string | null
  tag_ids: string[]
}

const splitLocal = (v: string) => {
  const [d, t = '00:00'] = v.split('T')
  return { d, t }
}
const dayGap = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)

/**
 * Anchored, non-modal editor for the wide Agenda (≥960px): description, project, tags,
 * date, start, end and duration, saved with Enter. «Editor completo» hands over to the
 * shared EntryEditor for notes and attachments.
 */
export function CalendarPopover({ target, anchor, onClose }: Props) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const tz = app.settings.timezone
  const entry: TimeEntry | undefined =
    target.type === 'entry' ? (app.entries[target.id] ?? app.timers.find((t) => t.id === target.id) ?? findEntry(target.id)) : undefined
  const active = !!entry && entry.state !== 'completed'
  const now = useNow(1000, active)
  const titleId = useId()
  const descId = useId()

  // The instants the form opened with: untouched wall times keep them to the second.
  const origin = useMemo(() => {
    const s = target.type === 'draft' ? target.start : entry ? Date.parse(entry.start_time) : Date.now()
    const e = target.type === 'draft' ? target.end : entry?.end_time ? Date.parse(entry.end_time) : Date.now()
    return { s, e, sLocal: toLocalInput(s, tz), eLocal: toLocalInput(e, tz) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.type, target.type === 'entry' ? target.id : null, tz])
  const kind: EntryKind = target.type === 'draft' ? target.kind : (entry?.kind ?? 'logged')

  const [description, setDescription] = useState(entry?.description ?? '')
  const [assign, setAssign] = useState<Assign>({ project_id: entry?.project_id ?? null, task_id: entry?.task_id ?? null, tag_ids: entry?.tag_ids ?? [] })
  const [date, setDate] = useState(splitLocal(origin.sLocal).d)
  const [startT, setStartT] = useState(splitLocal(origin.sLocal).t)
  const [endT, setEndT] = useState(splitLocal(origin.eLocal).t)
  const [endOffset, setEndOffset] = useState(dayGap(splitLocal(origin.sLocal).d, splitLocal(origin.eLocal).d))
  const timesTouched = useRef(false)
  const [picker, setPicker] = useState<'project' | 'tags' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const rootRef = useRef<HTMLDivElement>(null)
  const descRef = useRef<HTMLInputElement>(null)
  const projectBtn = useRef<HTMLButtonElement>(null)
  const tagsBtn = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const anchorRef = useRef(anchor)
  anchorRef.current = anchor

  // A draft resized in the grid while the dialog is open follows along until the times are edited here.
  useEffect(() => {
    if (target.type !== 'draft' || timesTouched.current) return
    const s = splitLocal(toLocalInput(target.start, tz))
    const e = splitLocal(toLocalInput(target.end, tz))
    setDate(s.d)
    setStartT(s.t)
    setEndT(e.t)
    setEndOffset(dayGap(s.d, e.d))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.type === 'draft' ? target.start : 0, target.type === 'draft' ? target.end : 0, tz])

  // The entry disappeared (deleted elsewhere): nothing left to edit.
  useEffect(() => {
    if (target.type === 'entry' && !entry) onCloseRef.current('outside')
  }, [target.type, entry])

  useEffect(() => {
    descRef.current?.focus({ preventScroll: true })
  }, [])

  // Interval as typed. An end at or before the start on the same date means the next day.
  const startLocal = `${date}T${startT}`
  let endLocal = `${addDays(date, endOffset)}T${endT}`
  const toMs = (v: string, original: string, originalMs: number) => (v === original ? originalMs : fromLocalInput(v, tz))
  const sMs = toMs(startLocal, origin.sLocal, origin.s)
  let eMs = active ? now : toMs(endLocal, origin.eLocal, origin.e)
  if (!active && date && startT && endT && eMs <= sMs) {
    const next = `${addDays(date, endOffset + 1)}T${endT}`
    const nextMs = toMs(next, origin.eLocal, origin.e)
    if (nextMs > sMs) {
      endLocal = next
      eMs = nextMs
    }
  }
  const crossesDay = !active && splitLocal(endLocal).d !== date
  const rangeIssue = validateRange(startLocal, active ? toLocalInput(now, tz) : endLocal, tz, active).find((i) => i.level === 'error')
  const intervalError =
    rangeIssue?.message ?? (!active && !(eMs > sMs) ? 'El fin debe ser posterior al inicio.' : active && sMs > Date.now() ? 'Un registro en marcha no puede empezar en el futuro.' : null)
  const timesUntouched = startLocal === origin.sLocal && (active || endLocal === origin.eLocal)
  const durationMs = entry && timesUntouched ? elapsedMs(entry, now) : Math.max(0, eMs - sMs)

  const dirty =
    target.type === 'draft' ||
    description !== (entry?.description ?? '') ||
    assign.project_id !== (entry?.project_id ?? null) ||
    assign.task_id !== (entry?.task_id ?? null) ||
    assign.tag_ids.join() !== (entry?.tag_ids ?? []).join() ||
    !timesUntouched

  // ---------------------------------------------------------------- placement
  const [place, setPlace] = useState<Placement | null>(null)
  const lastRect = useRef<DOMRect | null>(null)
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    let frame = 0
    const run = () => {
      frame = 0
      const a = anchorRef.current()
      const rect = a && a.isConnected ? a.getBoundingClientRect() : lastRect.current
      if (!rect) return
      lastRect.current = rect
      const next = placePopover(rect, { w: POPOVER_W, h: el.scrollHeight }, { w: window.innerWidth, h: window.innerHeight })
      setPlace((p) => (p && p.left === next.left && p.top === next.top && p.side === next.side && p.maxHeight === next.maxHeight ? p : next))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(run)
    }
    run()
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    ro?.observe(el)
    const a = anchorRef.current()
    if (a) ro?.observe(a)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      ro?.disconnect()
    }
  }, [])

  // A press outside the dialog and its anchor closes it (no veil: the page stays usable).
  useEffect(() => {
    const onDown = (ev: PointerEvent) => {
      const t = ev.target as Node | null
      if (!t || rootRef.current?.contains(t)) return
      const a = anchorRef.current()
      if (a?.contains(t)) return
      // Dialogs opened on top (a full editor) are not "outside".
      if ((t as Element).closest?.('dialog[open]')) return
      onCloseRef.current('outside')
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [])

  // ---------------------------------------------------------------- save
  const save = async (): Promise<TimeEntry | true | null> => {
    setError(null)
    if (intervalError) {
      setError(intervalError)
      haptic.error()
      return null
    }
    setSaving(true)
    try {
      const fields = { description: description.trim(), ...assign }
      if (target.type === 'draft') {
        const created = await createEntry({ ...fields, notes: '', kind, start_time: new Date(sMs).toISOString(), end_time: new Date(eMs).toISOString() })
        haptic.confirm()
        return created ?? true
      }
      if (!entry) return null
      const patch: Parameters<typeof updateEntry>[1] = { ...fields }
      if (!active) {
        if (sMs !== Date.parse(entry.start_time)) patch.start_time = new Date(sMs).toISOString()
        if (entry.end_time && eMs !== Date.parse(entry.end_time)) patch.end_time = new Date(eMs).toISOString()
      } else if (sMs !== Date.parse(entry.start_time) && sMs < Date.now()) {
        // Running: the start can move, the clock keeps going.
        patch.start_time = new Date(sMs).toISOString()
      }
      await updateEntry(entry.id, patch)
      haptic.confirm()
      return entry
    } catch {
      // The store already reported it; everything typed stays here.
      haptic.error()
      setError('No se pudo guardar. Tus cambios siguen aquí.')
      return null
    } finally {
      setSaving(false)
    }
  }

  const submit = async () => {
    if (saving) return
    if (target.type === 'entry' && !dirty) return onClose('dismissed')
    const ok = await save()
    if (ok) onClose('saved')
  }

  const openFull = async () => {
    if (saving) return
    if (target.type === 'entry') {
      if (dirty && !(await save())) return
      onClose('editor')
      openEditor({ entryId: target.id })
      return
    }
    // An unsaved draft always travels as a draft (task and tags included): nothing is
    // written until the full editor saves it, so cancelling there leaves no orphan entry.
    const valid = !intervalError
    const draft: EditorDraft & { task_id?: string | null; tag_ids?: string[] } = {
      start: valid ? sMs : target.start,
      end: valid ? eMs : target.end,
      kind,
      project_id: assign.project_id,
      task_id: assign.task_id,
      tag_ids: [...assign.tag_ids],
      description: description.trim(),
    }
    onClose('editor')
    openEditor({ draft })
  }

  // ---------------------------------------------------------------- keys
  const closePicker = (focusTrigger = true) => {
    const which = picker
    setPicker(null)
    if (focusTrigger) requestAnimationFrame(() => (which === 'tags' ? tagsBtn : projectBtn).current?.focus())
  }
  const onRootKey = (ev: KeyboardEvent<HTMLDivElement>) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      if (picker) closePicker()
      else onClose('dismissed')
      return
    }
    if (ev.key === 'Enter' && !picker && !ev.nativeEvent.isComposing) {
      const t = ev.target as HTMLElement
      if (t.tagName === 'INPUT') {
        ev.preventDefault()
        void submit()
      }
    }
  }

  const setTimes = (fn: () => void) => {
    timesTouched.current = true
    setError(null)
    fn()
  }

  const project = lk.project(assign.project_id)
  const title = target.type === 'draft' ? 'Registrar tiempo' : active ? 'En marcha' : 'Editar registro'
  const tagNames = assign.tag_ids.map((id) => lk.tagName(id))

  const dialog = (
    <div
      ref={rootRef}
      className="cal-pop"
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      data-side={place?.side}
      data-placed={place ? 'true' : undefined}
      style={{ left: place?.left ?? -9999, top: place?.top ?? 0, maxBlockSize: place?.maxHeight }}
      onKeyDown={onRootKey}
    >
      <header className="cal-pop-head">
        <h2 id={titleId} className="cal-pop-title">
          {active && <span className="cal-pop-live" aria-hidden="true" />}
          {title}
        </h2>
        {kind === 'planned' && (
          <span className="cal-pop-kind">
            <Icon name="event" size={16} /> Plan
          </span>
        )}
        {active && entry?.state === 'paused' && <span className="cal-pop-kind" data-tone="paused">En pausa</span>}
        <button type="button" className="icon-btn cal-pop-close" aria-label="Cerrar" onClick={() => onClose('dismissed')}>
          <Icon name="close" size={20} />
        </button>
      </header>

      <label className="sr-only" htmlFor={descId}>
        Descripción
      </label>
      <input
        id={descId}
        ref={descRef}
        className="input cal-pop-desc"
        value={description}
        placeholder="¿En qué trabajaste?"
        autoComplete="off"
        onChange={(e) => {
          setDescription(e.target.value)
          setError(null)
        }}
      />

      <div className="cal-pop-assign">
        <button
          ref={projectBtn}
          type="button"
          className="cal-pop-chip"
          aria-expanded={picker === 'project'}
          aria-haspopup="listbox"
          onClick={() => setPicker((p) => (p === 'project' ? null : 'project'))}
        >
          {project ? (
            project.icon?.trim() ? (
              <ActivityMark icon={project.icon} color={project.color} size={18} />
            ) : (
              <ProjectMark swatch={lk.swatch(project.id)} size="sm" />
            )
          ) : (
            <Icon name="add" size={18} />
          )}
          <span className="cal-pop-chip-text">{project ? `${project.name}${assign.task_id ? ` · ${lk.taskName(assign.task_id)}` : ''}` : 'Proyecto'}</span>
        </button>
        <button
          ref={tagsBtn}
          type="button"
          className="cal-pop-chip"
          aria-expanded={picker === 'tags'}
          aria-haspopup="listbox"
          aria-label={tagNames.length ? `Etiquetas: ${tagNames.join(', ')}` : 'Etiquetas'}
          onClick={() => setPicker((p) => (p === 'tags' ? null : 'tags'))}
        >
          <Icon name="tag" size={18} />
          <span className="cal-pop-chip-text">{tagNames.length ? tagNames.join(', ') : 'Etiquetas'}</span>
        </button>
      </div>

      {picker === 'project' && (
        <ProjectPicker
          value={assign.project_id}
          onPick={(id) => {
            setAssign((a) => ({ ...a, project_id: id, task_id: id === a.project_id ? a.task_id : null }))
            closePicker()
          }}
          onError={setError}
          onEscape={() => closePicker()}
        />
      )}
      {picker === 'tags' && (
        <TagPicker
          value={assign.tag_ids}
          onChange={(ids) => setAssign((a) => ({ ...a, tag_ids: ids }))}
          onError={setError}
          onEscape={() => closePicker()}
        />
      )}

      <div className="cal-pop-times">
        <label className="cal-pop-field cal-pop-field--date">
          <span className="cal-pop-label">Fecha</span>
          <input className="input" type="date" value={date} required onChange={(e) => e.target.value && setTimes(() => setDate(e.target.value))} />
        </label>
        <label className="cal-pop-field">
          <span className="cal-pop-label">Inicio</span>
          <input className="input cw-metric" type="time" step={60} value={startT} required onChange={(e) => e.target.value && setTimes(() => setStartT(e.target.value))} />
        </label>
        <label className="cal-pop-field">
          <span className="cal-pop-label">
            Fin{crossesDay && <span className="cal-pop-plus"> +{dayGap(date, splitLocal(endLocal).d)} d</span>}
          </span>
          {active ? (
            <span className="cal-pop-open cw-metric" aria-live="off">
              En curso
            </span>
          ) : (
            <input
              className="input cw-metric"
              type="time"
              step={60}
              value={endT}
              required
              onChange={(e) => e.target.value && setTimes(() => setEndT(e.target.value))}
            />
          )}
        </label>
        <p className="cal-pop-field cal-pop-dur">
          <span className="cal-pop-label">Duración</span>
          <span className="cal-pop-dur-value cw-metric" aria-live={active ? 'off' : 'polite'}>
            {active ? fmtClock(durationMs) : fmtShortSpan(durationMs)}
          </span>
        </p>
      </div>

      {(error || intervalError) && (
        <p className="cal-pop-error" role="alert">
          <Icon name="error" size={18} /> {error ?? intervalError}
        </p>
      )}

      <footer className="cal-pop-foot">
        <button type="button" className="text-btn cal-pop-full" onClick={() => void openFull()}>
          <Icon name="open_in_full" size={18} /> Editor completo
        </button>
        <button type="button" className="cw-button cal-pop-save" disabled={saving || !!intervalError} onClick={() => void submit()}>
          Guardar · <span className="cw-metric">{fmtShortSpan(durationMs)}</span> <span aria-hidden="true">↵</span>
        </button>
      </footer>
    </div>
  )

  return createPortal(<div className="cal-desktop cal-pop-layer">{dialog}</div>, document.body)
}

// ---------------------------------------------------------------- pickers

interface Option {
  key: string
  text: string
  content: ReactNode
  selected?: boolean
  onSelect: () => void
}

/** Search field + listbox driven from the field (arrows, Home/End, Enter); Escape belongs to the dialog. */
function PickList({ label, placeholder, query, setQuery, options, multi, onEscape }: { label: string; placeholder: string; query: string; setQuery: (q: string) => void; options: Option[]; multi?: boolean; onEscape: () => void }) {
  const listId = useId()
  const [activeIdx, setActiveIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
  }, [])
  useEffect(() => setActiveIdx(0), [query])
  const idx = Math.min(activeIdx, Math.max(0, options.length - 1))
  const onKey = (ev: KeyboardEvent<HTMLInputElement>) => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      onEscape()
      return
    }
    if (!options.length) return
    let next = idx
    if (ev.key === 'ArrowDown') next = (idx + 1) % options.length
    else if (ev.key === 'ArrowUp') next = (idx - 1 + options.length) % options.length
    else if (ev.key === 'Home' && ev.ctrlKey) next = 0
    else if (ev.key === 'End' && ev.ctrlKey) next = options.length - 1
    else if (ev.key === 'Enter') {
      ev.preventDefault()
      ev.stopPropagation()
      options[idx]?.onSelect()
      return
    } else return
    ev.preventDefault()
    setActiveIdx(next)
    document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' })
  }
  return (
    <div className="cal-pop-picker">
      <input
        ref={inputRef}
        className="input cal-pop-search"
        type="search"
        role="combobox"
        aria-label={label}
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={options.length ? `${listId}-${idx}` : undefined}
        placeholder={placeholder}
        value={query}
        autoComplete="off"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKey}
      />
      <ul className="cal-pop-options" role="listbox" id={listId} aria-label={label} aria-multiselectable={multi || undefined}>
        {options.map((o, i) => (
          <li
            key={o.key}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={!!o.selected}
            className="cal-pop-option"
            data-active={i === idx ? 'true' : undefined}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              setActiveIdx(i)
              o.onSelect()
            }}
          >
            {multi && <Icon name={o.selected ? 'check_box' : 'check_box_outline_blank'} size={20} filled={o.selected} className="cal-pop-box" />}
            {o.content}
            {!multi && o.selected && <Icon name="check" size={18} className="cal-pop-check" />}
          </li>
        ))}
      </ul>
    </div>
  )
}

function ProjectPicker({ value, onPick, onError, onEscape }: { value: string | null; onPick: (id: string | null) => void; onError: (m: string) => void; onEscape: () => void }) {
  const { catalog } = useApp()
  const lk = useLookup(catalog)
  const [q, setQ] = useState('')
  const term = q.trim().toLowerCase()
  const list = lk.projects.filter((p) => !p.archived && (!term || p.name.toLowerCase().includes(term)))
  const exact = lk.projects.some((p) => !p.archived && p.name.trim().toLowerCase() === term)
  const create = async () => {
    const name = q.trim()
    try {
      const saved = await saveCatalogItem<Project>('projects', null, { name, color: swatchHex(keyForIndex(lk.projects.length)) })
      const id = saved?.id ?? [...getState().catalog.projects].reverse().find((p) => p.name === name)?.id ?? null
      haptic.confirm()
      onPick(id)
    } catch {
      onError(`No se pudo crear el proyecto «${name}».`)
    }
  }
  const options: Option[] = [
    ...(!term || 'sin proyecto'.includes(term)
      ? [{ key: 'none', text: 'Sin proyecto', selected: value === null, onSelect: () => onPick(null), content: <><Icon name="block" size={18} /><span className="cal-pop-opt-text">Sin proyecto</span></> }]
      : []),
    ...list.map((p) => ({
      key: p.id,
      text: p.name,
      selected: p.id === value,
      onSelect: () => onPick(p.id),
      content: (
        <>
          {p.icon?.trim() ? <ActivityMark icon={p.icon} color={p.color} size={18} /> : <ProjectMark swatch={lk.swatch(p.id)} size="sm" />}
          <span className="cal-pop-opt-text">{p.name}</span>
        </>
      ),
    })),
    ...(term && !exact
      ? [{ key: 'create', text: q, onSelect: () => void create(), content: <><Icon name="add" size={18} /><span className="cal-pop-opt-text">Crear «{q.trim()}»</span></> }]
      : []),
  ]
  return <PickList label="Buscar proyecto" placeholder="Buscar o crear proyecto" query={q} setQuery={setQ} options={options} onEscape={onEscape} />
}

function TagPicker({ value, onChange, onError, onEscape }: { value: string[]; onChange: (ids: string[]) => void; onError: (m: string) => void; onEscape: () => void }) {
  const { catalog } = useApp()
  const [q, setQ] = useState('')
  const term = q.trim().toLowerCase()
  const valueRef = useRef(value)
  valueRef.current = value
  const list = catalog.tags.filter((t) => !t.archived && (!term || t.name.toLowerCase().includes(term))).sort((a, b) => a.name.localeCompare(b.name, 'es'))
  const exact = catalog.tags.some((t) => !t.archived && t.name.trim().toLowerCase() === term)
  const toggle = (id: string) => {
    const cur = valueRef.current
    onChange(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id])
  }
  const create = async () => {
    const name = q.trim()
    try {
      const saved = await saveCatalogItem<Tag>('tags', null, { name })
      const id = saved?.id ?? [...getState().catalog.tags].reverse().find((t) => t.name === name)?.id
      if (id && !valueRef.current.includes(id)) onChange([...valueRef.current, id])
      haptic.confirm()
      setQ('')
    } catch {
      onError(`No se pudo crear la etiqueta «${name}».`)
    }
  }
  const options: Option[] = [
    ...list.map((t) => ({
      key: t.id,
      text: t.name,
      selected: value.includes(t.id),
      onSelect: () => toggle(t.id),
      content: (
        <>
          {t.icon?.trim() && <ActivityMark icon={t.icon} color={t.color ?? undefined} size={18} />}
          <span className="cal-pop-opt-text">{t.name}</span>
        </>
      ),
    })),
    ...(term && !exact
      ? [{ key: 'create', text: q, onSelect: () => void create(), content: <><Icon name="add" size={18} /><span className="cal-pop-opt-text">Crear «{q.trim()}»</span></> }]
      : []),
  ]
  return <PickList label="Buscar etiquetas" placeholder="Buscar o crear etiqueta" query={q} setQuery={setQ} options={options} multi onEscape={onEscape} />
}
