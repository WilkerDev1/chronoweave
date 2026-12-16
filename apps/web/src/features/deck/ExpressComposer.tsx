// Express composer: the short sheet docked above the keyboard that opens from
// «¿En qué trabajas…?». Row 1: × · description · Iniciar. Row 2: «@ Proyecto»,
// «# Etiquetas», «Más». Inline @project / #tag autocomplete lives in
// `useMentions`, shared with the active timer sheet.
//
// One draft per account (persisted), so closing never loses text and never
// stops anything; reopening restores it.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import '../../styles/express.css'
import { haptic } from '../../lib/haptics'
import { useLookup } from '../../lib/lookup'
import { keyForIndex, swatchHex, swatchVar } from '../../lib/colors'
import { storage } from '../../lib/storage'
import { createEntry, getState, onSignOut, saveCatalogItem, startTimer, useApp } from '../../lib/store'
import { fromLocalInput, toLocalInput } from '../../lib/time'
import type { Project, Tag } from '../../lib/types'
import type { Assignment } from '../../components/AssignPicker'
import { Icon } from '../../components/Icon'
import { ProjectMark } from '../../components/ProjectMark'
import { ActivityMark } from '../../components/ActivityMark'
import { Sheet } from '../../components/Sheet'
import { TimeRangeField } from '../../components/dials/TimeRangeField'
import { validateRange } from '../../components/dials/dialMath'
import { FOCUS_PRESETS, setFocusIntention } from './focus'
import { canCreate, creatableName, filterMentions, findMentionToken, insertTrigger, mentionAllowedWhileComposing, normalize, recentUse, removeLatestToken, removeToken, toggleId, type MentionToken, type MentionTrigger } from './mentions'
import { selectTimer } from './ActiveTimerSheet'

// ---------------------------------------------------------------------------
// Draft store: one per account, persisted with the other note drafts.
// ---------------------------------------------------------------------------

export type Modality = 'live' | 'logged' | 'planned'

export interface ExpressDraft extends Assignment {
  description: string
  modality: Modality
  exclusive: boolean
  focusMins: number
  start: string
  end: string
}

const draftKey = () => `express:${getState().user?.id ?? 'local'}`

function emptyDraft(): ExpressDraft {
  const tz = getState().settings.timezone
  const now = Date.now()
  return {
    description: '',
    project_id: null,
    task_id: null,
    tag_ids: [],
    modality: 'live',
    exclusive: false,
    focusMins: 0,
    start: toLocalInput(now - 3_600_000, tz),
    end: toLocalInput(now, tz),
  }
}

function loadDraft(): ExpressDraft {
  const raw = storage.getDraft(draftKey())
  if (!raw) return emptyDraft()
  try {
    const d = JSON.parse(raw) as Partial<ExpressDraft>
    const base = emptyDraft()
    return {
      ...base,
      description: typeof d.description === 'string' ? d.description : '',
      project_id: typeof d.project_id === 'string' ? d.project_id : null,
      task_id: typeof d.task_id === 'string' ? d.task_id : null,
      tag_ids: Array.isArray(d.tag_ids) ? d.tag_ids.filter((x): x is string => typeof x === 'string') : [],
    }
  } catch {
    return emptyDraft()
  }
}

let draft: ExpressDraft | null = null
let draftOwner: string | null = null
const draftSubs = new Set<() => void>()

export function getExpressDraft(): ExpressDraft {
  const owner = draftKey()
  if (!draft || draftOwner !== owner) {
    draft = loadDraft()
    draftOwner = owner
  }
  return draft
}

export function setExpressDraft(patch: Partial<ExpressDraft> | ((d: ExpressDraft) => Partial<ExpressDraft>)) {
  const cur = getExpressDraft()
  const p = typeof patch === 'function' ? patch(cur) : patch
  draft = { ...cur, ...p }
  // Only the text and the assignment persist; modality and range are per-visit choices.
  const keep = draft.description || draft.project_id || draft.tag_ids.length
  storage.setDraft(draftKey(), keep ? JSON.stringify({ description: draft.description, project_id: draft.project_id, task_id: draft.task_id, tag_ids: draft.tag_ids }) : null)
  draftSubs.forEach((s) => s())
}

/** Clears the text and assignment after a successful start; keeps the chosen modality. */
export function clearExpressDraft() {
  const keepModality = getExpressDraft().modality
  setExpressDraft({ ...emptyDraft(), modality: keepModality })
}

export function useExpressDraft(): ExpressDraft {
  return useSyncExternalStore(
    (cb) => {
      draftSubs.add(cb)
      return () => draftSubs.delete(cb)
    },
    getExpressDraft,
  )
}

onSignOut(() => {
  draft = null
  draftOwner = null
  draftSubs.forEach((s) => s())
})

// ---------------------------------------------------------------------------
// Inline @project / #tag autocomplete (combobox + listbox).
// ---------------------------------------------------------------------------

/** Optional emoji / icon of a project or tag (older data has none). */
function iconOf(item: { icon?: string | null } | undefined): string | null {
  return item?.icon?.trim() || null
}

type MentionOption =
  | { kind: 'none'; id: string; label: string }
  | { kind: 'project'; id: string; label: string; project: Project }
  | { kind: 'tag'; id: string; label: string; tag: Tag }
  | { kind: 'create'; id: string; label: string; name: string }

export interface MentionsApi {
  /** Spread on the text <input>. */
  inputProps: {
    ref: React.RefObject<HTMLInputElement>
    value: string
    role: 'combobox'
    'aria-expanded': boolean
    'aria-controls': string
    'aria-autocomplete': 'list'
    'aria-activedescendant': string | undefined
    autoComplete: 'off'
    autoCorrect: 'off'
    enterKeyHint: 'go'
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => void
    onSelect: (e: React.SyntheticEvent<HTMLInputElement>) => void
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void
    onCompositionStart: (e: React.CompositionEvent<HTMLInputElement>) => void
    onCompositionUpdate: (e: React.CompositionEvent<HTMLInputElement>) => void
    onCompositionEnd: (e: React.CompositionEvent<HTMLInputElement>) => void
    onFocus: () => void
    onBlur: () => void
  }
  /** Suggestion list (render right under the field so it stays above the keyboard). */
  listbox: ReactNode
  /** Removable chips for the current project and tags. */
  chips: ReactNode
  /** Polite live region announcing choices. */
  status: ReactNode
  /** Inserts @ or # at the caret and focuses the field (row-2 chips). */
  insert: (t: MentionTrigger) => void
  open: boolean
}

export function useMentions({
  value,
  onChange,
  assign,
  onAssign,
  onSubmit,
}: {
  value: string
  onChange: (text: string) => void
  assign: Assignment
  onAssign: (a: Assignment) => void
  onSubmit?: () => void
}): MentionsApi {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const uid = useId()
  const listId = `${uid}-list`
  const inputRef = useRef<HTMLInputElement>(null)
  const [caret, setCaret] = useState(value.length)
  const [focused, setFocused] = useState(false)
  const composing = useRef(false)
  /** Text the IME is composing right now (Android keyboards compose every word). */
  const compositionText = useRef('')
  const [active, setActive] = useState(0)
  /** Token start the user dismissed with Escape; stays closed until the token changes. */
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [announce, setAnnounce] = useState('')
  const pendingCaret = useRef<number | null>(null)
  // Creating a project or tag awaits the server while typing goes on: anything that runs
  // after an await reads these, never the values its closure captured.
  const latest = useRef({ value, assign, onChange, onAssign })
  latest.current = { value, assign, onChange, onAssign }
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const emitText = (text: string) => {
    latest.current.value = text
    latest.current.onChange(text)
  }
  const emitAssign = (a: Assignment) => {
    latest.current.assign = a
    latest.current.onAssign(a)
  }

  const projectNames = useMemo(() => lk.projects.filter((p) => !p.archived).map((p) => p.name), [lk])
  const recents = useMemo(() => recentUse([...Object.values(app.entries), ...app.timers]), [app.entries, app.timers])

  // Med 6: an open composition only hides suggestions for non-Latin text or an uncommitted accent.
  const composeOk = !composing.current || mentionAllowedWhileComposing(compositionText.current)
  const raw = focused && composeOk ? findMentionToken(value, caret, projectNames) : null
  const tokenKey = raw ? `${raw.trigger}${raw.start}` : null
  const token: MentionToken | null = raw && tokenKey !== dismissed ? raw : null

  const options: MentionOption[] = useMemo(() => {
    if (!token) return []
    const q = token.query
    if (token.trigger === '@') {
      const list = filterMentions(lk.projects, q, recents.projects)
      const out: MentionOption[] = []
      if (!q.trim() || normalize('Sin proyecto').includes(normalize(q))) out.push({ kind: 'none', id: `${uid}-none`, label: 'Sin proyecto' })
      for (const p of list) out.push({ kind: 'project', id: `${uid}-p-${p.id}`, label: p.name, project: p })
      if (canCreate(q, lk.projects)) {
        const name = creatableName(q)!
        out.push({ kind: 'create', id: `${uid}-create`, label: `Crear proyecto «${name}»`, name })
      }
      return out
    }
    const tags = app.catalog.tags
    const list = filterMentions(tags, q, recents.tags)
    const out: MentionOption[] = list.map((t) => ({ kind: 'tag', id: `${uid}-t-${t.id}`, label: t.name, tag: t }))
    if (canCreate(q, tags)) {
      const name = creatableName(q)!
      out.push({ kind: 'create', id: `${uid}-create`, label: `Crear etiqueta «${name}»`, name })
    }
    return out
  }, [token?.trigger, token?.query, lk, app.catalog.tags, recents, uid]) // eslint-disable-line react-hooks/exhaustive-deps

  const open = !!token && (options.length > 0 || creating || !!failure)
  const activeIndex = Math.min(active, Math.max(0, options.length - 1))

  // Reset the highlighted row whenever the query changes.
  useEffect(() => {
    setActive(0)
    setFailure(null)
  }, [token?.trigger, token?.query])

  // Restore the caret after a programmatic change of the text.
  useLayoutEffect(() => {
    const at = pendingCaret.current
    const el = inputRef.current
    if (at == null || !el) return
    pendingCaret.current = null
    try {
      el.setSelectionRange(at, at)
    } catch {
      /* input type without selection */
    }
    setCaret(at)
  }, [value])

  // Back (Escape / Android back) closes the list before the sheet.
  useEffect(() => {
    const dialog = inputRef.current?.closest('dialog')
    if (!dialog || !open) return
    const onBack = (e: Event) => {
      e.preventDefault()
      setDismissed(tokenKey)
    }
    dialog.addEventListener('cw-sheet-back', onBack)
    return () => dialog.removeEventListener('cw-sheet-back', onBack)
  }, [open, tokenKey])

  // Keep the highlighted option visible above the keyboard.
  useEffect(() => {
    if (!open) return
    const opt = options[activeIndex]
    if (opt) document.getElementById(opt.id)?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, options])

  /** `before` is the text the token was read from; a later text is searched for the same token. */
  const replaceToken = (t: MentionToken, before: string) => {
    const text = latest.current.value
    const next = text === before ? removeToken(text, t) : removeLatestToken(text, t, inputRef.current?.selectionStart ?? text.length)
    // The token was edited or deleted meanwhile: what was typed stays untouched.
    if (!next) return
    pendingCaret.current = next.caret
    emitText(next.text)
  }

  const applyProject = (id: string | null, name: string) => {
    const cur = latest.current.assign
    const task = lk.task(cur.task_id)
    emitAssign({ ...cur, project_id: id, task_id: task && task.project_id === id ? cur.task_id : null })
    setAnnounce(id ? `Proyecto ${name} asignado.` : 'Sin proyecto.')
  }

  const choose = async (opt: MentionOption | undefined) => {
    if (!opt || !token || creating) return
    const t = token
    const before = value
    if (opt.kind === 'none') {
      replaceToken(t, before)
      applyProject(null, '')
      haptic.light()
      return
    }
    if (opt.kind === 'project') {
      replaceToken(t, before)
      applyProject(opt.project.id, opt.project.name)
      haptic.light()
      return
    }
    if (opt.kind === 'tag') {
      replaceToken(t, before)
      const on = !assign.tag_ids.includes(opt.tag.id)
      emitAssign({ ...assign, tag_ids: toggleId(assign.tag_ids, opt.tag.id) })
      setAnnounce(on ? `Etiqueta ${opt.tag.name} añadida.` : `Etiqueta ${opt.tag.name} quitada.`)
      haptic.light()
      return
    }
    // Create in the catalog, then pick it. On failure the query stays for a retry.
    setCreating(true)
    setFailure(null)
    const kind = t.trigger === '@' ? 'projects' : 'tags'
    try {
      const body =
        kind === 'projects'
          ? { name: opt.name, color: swatchHex(keyForIndex(getState().catalog.projects.length)), pinned: false, archived: false }
          : { name: opt.name, archived: false }
      const saved = await saveCatalogItem<{ id: string; name: string }>(kind, null, body)
      // Offline: the optimistic item carries a temporary ID; resolve by name (exact, accent-insensitive).
      const list = getState().catalog[kind] as Array<{ id: string; name: string }>
      const created = saved ?? list.find((x) => normalize(x.name) === normalize(opt.name))
      if (!created) throw new Error('missing')
      // Closed or submitted meanwhile: the item exists in the catalog, the draft is not ours anymore.
      if (!mounted.current) return
      replaceToken(t, before)
      if (kind === 'projects') applyProject(created.id, created.name)
      else {
        const cur = latest.current.assign
        emitAssign({ ...cur, tag_ids: [...cur.tag_ids.filter((x) => x !== created.id), created.id] })
        setAnnounce(`Etiqueta ${created.name} creada y añadida.`)
      }
      haptic.confirm()
    } catch {
      if (!mounted.current) return
      setFailure(kind === 'projects' ? 'No se pudo crear el proyecto. Inténtalo de nuevo.' : 'No se pudo crear la etiqueta. Inténtalo de nuevo.')
      haptic.error()
    } finally {
      setCreating(false)
    }
  }

  const readCaret = (el: HTMLInputElement) => setCaret(el.selectionStart ?? el.value.length)

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Keys that commit a CJK / accent composition belong to the IME; a Latin word on an
    // Android keyboard is "composing" too and must still drive an open list.
    if ((e.nativeEvent.isComposing || composing.current) && !(open && mentionAllowedWhileComposing(compositionText.current))) return
    if (open) {
      const n = options.length
      if (e.key === 'ArrowDown' && n) {
        e.preventDefault()
        setActive((activeIndex + 1) % n)
        return
      }
      if (e.key === 'ArrowUp' && n) {
        e.preventDefault()
        setActive((activeIndex - 1 + n) % n)
        return
      }
      if (e.key === 'Home' && n && e.altKey) {
        e.preventDefault()
        setActive(0)
        return
      }
      if (e.key === 'End' && n && e.altKey) {
        e.preventDefault()
        setActive(n - 1)
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        void choose(options[activeIndex])
        return
      }
      if (e.key === 'Escape') {
        // Consumed here: the sheet stays open (Sheet skips defaultPrevented Escape).
        e.preventDefault()
        setDismissed(tokenKey)
        return
      }
      if (e.key === 'Tab') setDismissed(tokenKey)
      return
    }
    if (e.key === 'Enter' && onSubmit) {
      e.preventDefault()
      onSubmit()
    }
  }

  const insert = (trigger: MentionTrigger) => {
    const el = inputRef.current
    const at = el && document.activeElement === el ? (el.selectionStart ?? value.length) : value.length
    const next = insertTrigger(value, at, trigger)
    pendingCaret.current = next.caret
    setDismissed(null)
    emitText(next.text)
    el?.focus({ preventScroll: true })
    setFocused(true)
    haptic.light()
  }

  const inputProps: MentionsApi['inputProps'] = {
    ref: inputRef,
    value,
    role: 'combobox',
    'aria-expanded': open,
    'aria-controls': listId,
    'aria-autocomplete': 'list',
    'aria-activedescendant': open && options[activeIndex] ? options[activeIndex].id : undefined,
    autoComplete: 'off',
    autoCorrect: 'off',
    enterKeyHint: 'go',
    onChange: (e) => {
      emitText(e.target.value)
      readCaret(e.target)
      if (dismissed) setDismissed(null)
    },
    onSelect: (e) => readCaret(e.currentTarget),
    onKeyDown,
    onCompositionStart: (e) => {
      composing.current = true
      compositionText.current = e.data ?? ''
    },
    onCompositionUpdate: (e) => {
      compositionText.current = e.data ?? ''
      readCaret(e.currentTarget)
    },
    onCompositionEnd: (e) => {
      composing.current = false
      compositionText.current = ''
      readCaret(e.currentTarget)
    },
    onFocus: () => setFocused(true),
    // Delay so a pointer choice in the list lands before the list unmounts.
    onBlur: () => setTimeout(() => setFocused(false), 120),
  }

  const multi = token?.trigger === '#'
  const listbox = (
    <div className="cw-mention" hidden={!open}>
      <ul id={listId} className="cw-mention__list" role="listbox" aria-label={multi ? 'Etiquetas' : 'Proyectos'} aria-multiselectable={multi || undefined}>
        {open &&
          options.map((o, i) => {
            const isActive = i === activeIndex
            const checked = o.kind === 'tag' ? assign.tag_ids.includes(o.tag.id) : o.kind === 'project' ? assign.project_id === o.project.id : o.kind === 'none' ? !assign.project_id : false
            return (
              <li
                key={o.id}
                id={o.id}
                role="option"
                className="cw-mention__opt"
                data-kind={o.kind}
                data-active={isActive ? 'true' : undefined}
                aria-selected={multi ? checked : isActive}
                aria-disabled={o.kind === 'create' && creating ? true : undefined}
                onPointerDown={(e) => e.preventDefault()}
                onPointerEnter={() => setActive(i)}
                onClick={() => void choose(o)}
              >
                {o.kind === 'none' && <Icon name="block" size={20} />}
                {o.kind === 'project' &&
                  (iconOf(o.project) ? <ActivityMark icon={iconOf(o.project)} color={o.project.color} size={20} /> : <ProjectMark swatch={lk.swatch(o.project.id)} />)}
                {o.kind === 'tag' && (iconOf(o.tag) ? <ActivityMark icon={iconOf(o.tag)} color={o.tag.color} size={18} /> : <Icon name="sell" size={18} />)}
                {o.kind === 'create' && <Icon name={creating ? 'progress_activity' : 'add'} size={20} />}
                <span className="cw-mention__label">{o.kind === 'create' ? `+ ${o.label}` : o.label}</span>
                {checked && <Icon name="check" size={20} className="cw-mention__check" />}
              </li>
            )
          })}
      </ul>
      {failure && (
        <p className="cw-mention__error" role="alert">
          {failure}
        </p>
      )}
    </div>
  )

  const project = lk.project(assign.project_id)
  const task = lk.task(assign.task_id)
  const chips =
    project || assign.tag_ids.length ? (
      <div className="cw-mention-chips" role="group" aria-label="Asignación">
        {project && (
          <span className="cw-mention-chip" data-kind="project">
            {iconOf(project) ? (
              <ActivityMark icon={iconOf(project)} color={project.color} size={16} className="cw-mention-chip__mark" />
            ) : (
              <span className="cw-mention-chip__dot" style={{ background: swatchVar(lk.swatch(project.id)) }} aria-hidden="true" />
            )}
            <span className="cw-mention-chip__text">
              {project.name}
              {task ? ` · ${task.name}` : ''}
            </span>
            <button
              type="button"
              className="cw-mention-chip__x"
              aria-label={`Quitar proyecto ${project.name}`}
              onClick={() => {
                onAssign({ ...assign, project_id: null, task_id: null })
                setAnnounce('Proyecto quitado.')
                haptic.light()
              }}
            >
              <Icon name="close" size={16} />
            </button>
          </span>
        )}
        {assign.tag_ids.map((id) => (
          <span key={id} className="cw-mention-chip" data-kind="tag">
            {iconOf(lk.tag(id)) && <ActivityMark icon={iconOf(lk.tag(id))} color={lk.tag(id)?.color} size={16} className="cw-mention-chip__mark" />}
            <span className="cw-mention-chip__text">#{lk.tagName(id)}</span>
            <button
              type="button"
              className="cw-mention-chip__x"
              aria-label={`Quitar etiqueta ${lk.tagName(id)}`}
              onClick={() => {
                onAssign({ ...assign, tag_ids: assign.tag_ids.filter((x) => x !== id) })
                setAnnounce(`Etiqueta ${lk.tagName(id)} quitada.`)
                haptic.light()
              }}
            >
              <Icon name="close" size={16} />
            </button>
          </span>
        ))}
      </div>
    ) : null

  const status = (
    <p className="sr-only" role="status" aria-live="polite">
      {announce || (open ? `${options.length} ${options.length === 1 ? 'sugerencia' : 'sugerencias'}` : '')}
    </p>
  )

  return { inputProps, listbox, chips, status, insert, open }
}

// ---------------------------------------------------------------------------
// The composer sheet.
// ---------------------------------------------------------------------------

const MODALITIES: Array<{ id: Modality; label: string; icon: string }> = [
  { id: 'live', label: 'En vivo', icon: 'timer' },
  { id: 'logged', label: 'Registro', icon: 'history' },
  { id: 'planned', label: 'Plan', icon: 'event' },
]

const QUARTER = 15 * 60_000

export function ExpressComposer({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title="Iniciar actividad" className="cw-express-sheet" hideHead>
      {open && <ComposerForm onClose={onClose} />}
    </Sheet>
  )
}

function ComposerForm({ onClose }: { onClose: () => void }) {
  const app = useApp()
  const d = useExpressDraft()
  const tz = app.settings.timezone
  const uid = useId()
  // «Detener los demás» always starts OFF: it is a per-start choice, never carried over.
  const [more, setMore] = useState(d.modality !== 'live' || d.focusMins > 0)
  useEffect(() => {
    if (getExpressDraft().exclusive) setExpressDraft({ exclusive: false })
  }, [])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const manual = d.modality !== 'live'
  const manualKind = d.modality === 'planned' ? 'planned' : 'logged'
  const single = !app.settings.allow_multiple_timers
  const running = app.timers[0]
  const switching = !manual && single && app.timers.length > 0
  const assign: Assignment = { project_id: d.project_id, task_id: d.task_id, tag_ids: d.tag_ids }

  const submit = async () => {
    if (busy) return
    setError(null)
    if (manual) {
      const blocking = validateRange(d.start, d.end, tz).find((i) => i.level === 'error')
      if (blocking) {
        setError(blocking.message)
        haptic.error()
        return
      }
      const s = fromLocalInput(d.start, tz)
      const e = fromLocalInput(d.end, tz)
      if (!(e > s)) {
        setError('El fin debe ser posterior al inicio.')
        haptic.error()
        return
      }
      setBusy(true)
      try {
        const created = await createEntry({ kind: manualKind, description: d.description.trim(), ...assign, start_time: new Date(s).toISOString(), end_time: new Date(e).toISOString() })
        if (!created) return
        haptic.confirm()
        clearExpressDraft()
        onClose()
      } finally {
        setBusy(false)
      }
      return
    }
    setBusy(true)
    try {
      const id = await startTimer({ description: d.description.trim(), ...assign, exclusive: d.exclusive })
      if (!id) return
      haptic.confirm()
      if (d.focusMins > 0) setFocusIntention(id, d.focusMins)
      selectTimer(id)
      clearExpressDraft()
      onClose()
    } finally {
      setBusy(false)
    }
  }

  const m = useMentions({
    value: d.description,
    onChange: (description) => setExpressDraft({ description }),
    assign,
    onAssign: (a) => setExpressDraft({ project_id: a.project_id, task_id: a.task_id, tag_ids: a.tag_ids }),
    onSubmit: () => void submit(),
  })

  // Autofocus once mounted (the dialog is already shown), keeping the caret at the end.
  useEffect(() => {
    const el = m.inputProps.ref.current
    if (!el) return
    const frame = requestAnimationFrame(() => {
      el.focus({ preventScroll: true })
      const end = el.value.length
      try {
        el.setSelectionRange(end, end)
      } catch {
        /* ignore */
      }
    })
    return () => cancelAnimationFrame(frame)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const setModality = (next: Modality) => {
    setError(null)
    const now = Date.now()
    const patch: Partial<ExpressDraft> = { modality: next }
    if (next === 'planned' && fromLocalInput(d.start, tz) < now) {
      const s = Math.ceil(now / QUARTER) * QUARTER
      patch.start = toLocalInput(s, tz)
      patch.end = toLocalInput(s + 3_600_000, tz)
    } else if (next === 'logged' && fromLocalInput(d.end, tz) > now) {
      patch.start = toLocalInput(now - 3_600_000, tz)
      patch.end = toLocalInput(now, tz)
    }
    setExpressDraft(patch)
    haptic.light()
  }

  const goLabel = manual ? (d.modality === 'logged' ? 'Registrar' : 'Planificar') : switching ? 'Cambiar' : 'Iniciar'
  const goIcon = manual ? (d.modality === 'logged' ? 'add' : 'event') : switching ? 'swap_horiz' : 'play_arrow'
  const runningName = running ? running.description || 'Sin descripción' : ''

  return (
    // The draft is persisted: closing never loses it, so the sheet never guards.
    <form
      ref={formRef}
      className="cw-xc"
      data-dirty="false"
      aria-label="Iniciar actividad"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <div className="cw-xc__row">
        <button type="button" className="icon-btn cw-xc__close" aria-label="Cerrar" onClick={onClose}>
          <Icon name="close" />
        </button>
        <label className="cw-xc__field">
          <span className="sr-only">Descripción. Escribe @ para proyecto o # para etiquetas</span>
          <input {...m.inputProps} className="cw-xc__input" placeholder="¿En qué trabajas…?" />
        </label>
        <button type="submit" className="cw-button cw-xc__go" disabled={busy} aria-label={switching ? `Cambiar actividad: detiene «${runningName}» e inicia esta` : undefined}>
          <Icon name={goIcon} filled size={22} />
          <span>{goLabel}</span>
        </button>
      </div>
      {m.listbox}
      {m.chips}
      {switching && (
        <p className="cw-xc__hint" id={`${uid}-switch`}>
          <Icon name="info" size={18} /> Un solo temporizador a la vez: se detendrá «{runningName}».
        </p>
      )}
      <div className="cw-xc__tools">
        <button type="button" className="cw-chip cw-xc__tool" onPointerDown={(e) => e.preventDefault()} onClick={() => m.insert('@')}>
          <span className="cw-xc__sigil" aria-hidden="true">
            @
          </span>
          Proyecto
        </button>
        <button type="button" className="cw-chip cw-xc__tool" onPointerDown={(e) => e.preventDefault()} onClick={() => m.insert('#')}>
          <span className="cw-xc__sigil" aria-hidden="true">
            #
          </span>
          Etiquetas
        </button>
        <button
          type="button"
          className="cw-chip cw-xc__tool cw-xc__more-btn"
          aria-expanded={more}
          aria-controls={`${uid}-more`}
          onClick={() => {
            setMore((x) => !x)
            haptic.light()
          }}
        >
          <Icon name={more ? 'expand_less' : 'tune'} size={18} />
          Más
        </button>
      </div>
      {m.status}

      <div id={`${uid}-more`} className="cw-xc__more" hidden={!more}>
        {more && (
          <>
            <div className="cw-xc__modes" role="group" aria-label="Modalidad">
              {MODALITIES.map((o) => (
                <button key={o.id} type="button" className="cw-xc__mode" aria-pressed={d.modality === o.id} onClick={() => setModality(o.id)}>
                  {/* The check and the icon share one fixed slot: selecting never shifts the label. */}
                  <span className="cw-xc__mode-icon" aria-hidden="true">
                    <Icon name={d.modality === o.id ? 'check' : o.icon} size={18} />
                  </span>
                  <span>{o.label}</span>
                </button>
              ))}
            </div>
            {!manual && (
              <div className="cw-xc__focus">
                <span className="field-label" id={`${uid}-focus`}>
                  Bloque de enfoque
                </span>
                <div className="cw-xc__presets" role="group" aria-labelledby={`${uid}-focus`}>
                  {FOCUS_PRESETS.map((mins) => (
                    <button
                      key={mins}
                      type="button"
                      className="cw-xc__preset"
                      aria-pressed={d.focusMins === mins}
                      onClick={() => {
                        setExpressDraft({ focusMins: mins })
                        haptic.light()
                      }}
                    >
                      {mins === 0 ? 'Libre' : `${mins}m`}
                    </button>
                  ))}
                </div>
                {d.focusMins > 0 && <p className="muted small">Aviso único al cumplir {d.focusMins} min. No detiene el temporizador.</p>}
              </div>
            )}
            {!manual && !single && (
              <button
                type="button"
                className="cw-chip cw-xc__exclusive"
                aria-pressed={d.exclusive}
                onClick={() => {
                  setExpressDraft({ exclusive: !d.exclusive })
                  haptic.light()
                }}
              >
                <Icon name={d.exclusive ? 'check' : 'stop_circle'} size={18} />
                Detener los demás
              </button>
            )}
            {manual && (
              <TimeRangeField
                start={d.start}
                end={d.end}
                tz={tz}
                kind={manualKind}
                timeFormat={app.settings.time_format}
                label={manualKind === 'planned' ? 'Intervalo planificado' : 'Intervalo registrado'}
                onChange={({ start, end }) => setExpressDraft({ start, end })}
              />
            )}
          </>
        )}
      </div>

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </form>
  )
}
