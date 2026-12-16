// Desktop command timer bar (≥960 px, D1 in docs/DESKTOP_WEB_WIDE_SPEC.md).
//
// One full-width band above every authenticated route. Left → right:
// «¿En qué trabajas?» · «+ Proyecto» · «# Etiquetas» · «25m» · HH:MM:SS · ▶/■ · +N.
//
// The bar edits a *target*: the draft while composing, or the selected active timer
// (shared with the Express bar through selectTimer / useLastSelectedTimer). The draft
// lives in a module store persisted per account, so navigation, resizing across 960 px
// and remounts keep it. Below 960 px App does not mount this component at all.

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { haptic } from '../lib/haptics'
import { useLookup } from '../lib/lookup'
import { keyForIndex, swatchHex, swatchVar } from '../lib/colors'
import { storage } from '../lib/storage'
import { errorMessage } from '../lib/errors'
import { startTimerGuarded } from '../lib/singleTimer'
import { getState, onSignOut, pauseTimer, resumeTimer, saveCatalogItem, showSnack, startPomodoro, stopTimer, updateEntry, useApp, useNow } from '../lib/store'
import { elapsedMs } from '../lib/timer'
import { fmtClock } from '../lib/time'
import type { TimeEntry } from '../lib/types'
import { Icon } from './Icon'
import './MenusPolish.css'
import './DesktopTimerBar.css'
import { ProjectMark } from './ProjectMark'
import { ActivityMark, markFor } from './ActivityMark'
import { selectTimer, useLastSelectedTimer } from '../features/deck/ActiveTimerSheet'
import { setPomodoroDraft, usePomodoroConfig } from '../features/deck/pomodoroState'
import { canCreate, creatableName, filterMentions, findMentionToken, normalize, recentUse, removeLatestToken, toggleId, uniqueIds, type MentionToken } from '../features/deck/mentions'

/** The single breakpoint shared by D1, D2 and D3. */
export const DESKTOP_QUERY = '(min-width: 960px)'

/** Ask the mounted bar to open a fresh draft and focus «¿En qué trabajas?». */
export const COMPOSE_EVENT = 'cw-desktop-compose'
export function focusDesktopTimerBar() {
  window.dispatchEvent(new Event(COMPOSE_EVENT))
}

// ---------------------------------------------------------------------------
// Draft store (per account, persisted with the other drafts)
// ---------------------------------------------------------------------------

interface BarDraft {
  description: string
  project_id: string | null
  /** Task of `project_id`, kept while the project stays the same (cleared when it changes). */
  task_id: string | null
  tag_ids: string[]
  pomodoro: boolean
}

const EMPTY: BarDraft = { description: '', project_id: null, task_id: null, tag_ids: [], pomodoro: false }
const draftKey = () => `desktop-bar:${getState().user?.id ?? 'local'}`

let draft: BarDraft = EMPTY
let owner: string | null = null
/** «Nuevo temporizador» pressed: show the draft even while timers run. */
let composing = false
const subs = new Set<() => void>()
const emit = () => subs.forEach((f) => f())
const subscribe = (cb: () => void) => {
  subs.add(cb)
  return () => subs.delete(cb)
}

function getDraft(): BarDraft {
  const key = draftKey()
  if (owner === key) return draft
  owner = key
  draft = EMPTY
  try {
    const d = JSON.parse(storage.getDraft(key) ?? 'null') as Partial<BarDraft> | null
    if (d)
      draft = {
        description: typeof d.description === 'string' ? d.description : '',
        project_id: typeof d.project_id === 'string' ? d.project_id : null,
        task_id: typeof d.project_id === 'string' && typeof d.task_id === 'string' ? d.task_id : null,
        tag_ids: Array.isArray(d.tag_ids) ? uniqueIds(d.tag_ids.filter((x): x is string => typeof x === 'string')) : [],
        pomodoro: d.pomodoro === true,
      }
  } catch {
    /* damaged draft: start empty */
  }
  return draft
}

function setDraft(patch: Partial<BarDraft>) {
  const cur = getDraft()
  const next = { ...cur, ...patch }
  // A task only makes sense inside its project: a new project drops it unless the patch names one.
  if ('project_id' in patch && patch.project_id !== cur.project_id && !('task_id' in patch)) next.task_id = null
  if (!next.project_id) next.task_id = null
  draft = next
  const keep = next.description || next.project_id || next.tag_ids.length || next.pomodoro
  storage.setDraft(draftKey(), keep ? JSON.stringify(next) : null)
  emit()
}

function setComposing(v: boolean) {
  if (composing === v) return
  composing = v
  emit()
}

const useDraft = () => useSyncExternalStore(subscribe, getDraft)
const useComposing = () => useSyncExternalStore(subscribe, () => composing)

onSignOut(() => {
  draft = EMPTY
  owner = null
  composing = false
  emit()
})

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Outside-press and Escape dismissal for an anchored popover; Escape returns focus to the trigger. */
function usePop(): { open: boolean; setOpen: (v: boolean) => void; root: RefObject<HTMLDivElement>; trigger: RefObject<HTMLButtonElement> } {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const onDoc = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return { open, setOpen, root, trigger }
}

/** ArrowUp/Down (and Home/End) between the popover's options; ArrowDown from the search enters the list. */
function onListKey(e: ReactKeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-opt]'))
  if (!items.length) return
  const i = items.indexOf(document.activeElement as HTMLElement)
  let next = 0
  if (e.key === 'ArrowDown') next = i < 0 ? 0 : (i + 1) % items.length
  else if (e.key === 'ArrowUp') next = i <= 0 ? items.length - 1 : i - 1
  else if (e.key === 'End') {
    if (i < 0) return // Home/End stay in the search field's text.
    next = items.length - 1
  } else if (i < 0) return
  e.preventDefault()
  items[next].focus()
}

/** Stable start order (DESIGN.md › Deck): oldest first, ID as tiebreak. */
function stableOrder(timers: TimeEntry[]): TimeEntry[] {
  return [...timers].sort((a, b) => a.start_time.localeCompare(b.start_time) || a.id.localeCompare(b.id))
}

type Opt =
  | { kind: 'project'; id: string; name: string }
  | { kind: 'tag'; id: string; name: string }
  | { kind: 'create'; trigger: '@' | '#'; name: string }

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function DesktopTimerBar({ onPomodoro }: { onPomodoro: (start: boolean) => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const d = useDraft()
  const isComposing = useComposing()
  const cfg = usePomodoroConfig()
  const uid = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const busy = useRef(false)
  const [starting, setStarting] = useState(false)

  // Recalculate on wake: timestamps drive every clock, a visible tick refreshes them at once.
  const [, setWake] = useState(0)
  useEffect(() => {
    const on = () => document.visibilityState === 'visible' && setWake((n) => n + 1)
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  const now = useNow(1000, app.timers.length > 0)

  const ordered = useMemo(() => stableOrder(app.timers), [app.timers])
  const selected = useLastSelectedTimer(app.timers)
  const fallback = ordered.find((t) => t.state === 'running') ?? ordered[0]
  const current: TimeEntry | undefined = isComposing ? undefined : selected ?? fallback
  const others = app.timers.length - (current ? 1 : 0)

  // Nothing runs: the bar is a draft again.
  useEffect(() => {
    if (!app.timers.length && composing) setComposing(false)
  }, [app.timers.length])

  // Running mode edits the selected timer's description in place (committed on Enter / blur).
  // The text belongs to one timer (keyed by its start, stable across tmp-* → server IDs):
  // switching or starting another one reloads it, so a stale text is never committed.
  const runKey = current ? current.start_time : null
  const [run, setRun] = useState<{ key: string | null; text: string }>({ key: runKey, text: current?.description ?? '' })
  if (run.key !== runKey) setRun({ key: runKey, text: current?.description ?? '' })
  const runText = run.key === runKey ? run.text : current?.description ?? ''
  const setRunText = (text: string) => setRun({ key: runKey, text })
  const editing = useRef(false)
  useEffect(() => {
    if (!editing.current) setRun({ key: runKey, text: current?.description ?? '' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.description])

  const value = current ? runText : d.description
  const projectId = current ? current.project_id ?? null : d.project_id
  const tagIds = current ? current.tag_ids ?? [] : d.tag_ids
  const taskId = projectId ? (current ? current.task_id ?? null : d.task_id) : null

  const setValue = (v: string) => (current ? setRunText(v) : setDraft({ description: v }))

  const commitDescription = () => {
    if (!current || run.key !== runKey) return
    const next = runText.trim()
    if (next === (current.description ?? '').trim()) return
    const prev = current.description ?? ''
    void updateEntry(current.id, { description: next }).catch(() => setRun({ key: runKey, text: prev }))
  }

  const applyProject = (id: string | null) => {
    if (current) {
      if ((current.project_id ?? null) !== id) void updateEntry(current.id, { project_id: id, task_id: null }).catch(() => undefined)
    } else setDraft({ project_id: id })
  }
  const setTags = (ids: string[]) => {
    const clean = uniqueIds(ids)
    if (current) void updateEntry(current.id, { tag_ids: clean }).catch(() => undefined)
    else setDraft({ tag_ids: clean })
  }
  const addTag = (id: string) => {
    if (!tagIds.includes(id)) setTags([...tagIds, id])
  }

  // --- Catalog lists ------------------------------------------------------
  const projects = useMemo(() => app.catalog.projects.filter((p) => !p.archived), [app.catalog.projects])
  const tags = useMemo(() => app.catalog.tags.filter((t) => !t.archived), [app.catalog.tags])
  const recents = useMemo(() => recentUse(Object.values(app.entries)), [app.entries])
  const projectNames = useMemo(() => projects.map((p) => p.name), [projects])

  // --- Inline @proyecto / #etiqueta ----------------------------------------
  const [caret, setCaret] = useState(0)
  const [focused, setFocused] = useState(false)
  const [ime, setIme] = useState(false)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const [creating, setCreating] = useState(false)
  const token: MentionToken | null = focused && !ime ? findMentionToken(value, caret, projectNames) : null
  const tokenKey = token ? `${token.trigger}${token.start}` : null
  const options: Opt[] = useMemo(() => {
    if (!token) return []
    const base: Opt[] =
      token.trigger === '@'
        ? filterMentions(projects, token.query, recents.projects).map((p) => ({ kind: 'project' as const, id: p.id, name: p.name }))
        : filterMentions(tags, token.query, recents.tags).map((t) => ({ kind: 'tag' as const, id: t.id, name: t.name }))
    const pool = token.trigger === '@' ? app.catalog.projects : app.catalog.tags
    const name = creatableName(token.query)
    if (name && canCreate(token.query, pool)) base.push({ kind: 'create', trigger: token.trigger, name })
    return base
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token?.trigger, token?.query, projects, tags, recents, app.catalog.projects, app.catalog.tags])
  const suggestOpen = !!token && tokenKey !== dismissed && options.length > 0
  useEffect(() => setActive(0), [token?.query, token?.trigger])
  useEffect(() => {
    if (dismissed && tokenKey !== dismissed) setDismissed(null)
  }, [tokenKey, dismissed])

  const syncCaret = () => setCaret(inputRef.current?.selectionStart ?? value.length)

  const replaceToken = (t: MentionToken) => {
    const el = inputRef.current
    const latest = el?.value ?? value
    const out = removeLatestToken(latest, t, el?.selectionStart ?? latest.length)
    if (!out) return
    setValue(out.text)
    setCaret(out.caret)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.setSelectionRange(out.caret, out.caret)
    })
  }

  const choose = async (opt: Opt) => {
    if (!token) return
    const t = token
    if (opt.kind === 'project') {
      replaceToken(t)
      applyProject(opt.id)
      haptic.light()
      return
    }
    if (opt.kind === 'tag') {
      replaceToken(t)
      addTag(opt.id)
      haptic.light()
      return
    }
    if (creating) return
    setCreating(true)
    try {
      const created = await createItem(opt.trigger === '@' ? 'projects' : 'tags', opt.name)
      replaceToken(t)
      if (opt.trigger === '@') applyProject(created.id)
      else addTag(created.id)
      haptic.confirm()
    } catch {
      haptic.error()
      showSnack(opt.trigger === '@' ? 'No se pudo crear el proyecto. Inténtalo de nuevo.' : 'No se pudo crear la etiqueta. Inténtalo de nuevo.')
    } finally {
      setCreating(false)
    }
  }

  // --- Start / stop --------------------------------------------------------
  const start = async () => {
    if (busy.current) return
    busy.current = true
    setStarting(true)
    // Read the store, not the render: a chip toggled in the same tick must count.
    const cur = getDraft()
    const fields = { description: cur.description.trim(), project_id: cur.project_id, task_id: cur.project_id ? cur.task_id : null, tag_ids: cur.tag_ids }
    try {
      if (cur.pomodoro) {
        if (!getState().pomodoroSupported) {
          // Device-only Pomodoro lives in its own tab: hand it the draft and let it start.
          setPomodoroDraft({ description: fields.description, project_id: fields.project_id, task_id: fields.task_id, tag_ids: fields.tag_ids })
          setDraft(EMPTY)
          setComposing(false)
          onPomodoro(true)
          return
        }
        try {
          const { started } = await startPomodoro({
            focus_seconds: cfg.focus_seconds,
            short_seconds: cfg.short_seconds,
            long_seconds: cfg.long_seconds,
            cycles_per_long_break: cfg.cycles_per_long_break,
            ...fields,
            exclusive: false,
          })
          haptic.confirm()
          selectTimer(started.id)
          setDraft(EMPTY)
          setComposing(false)
        } catch (e) {
          haptic.error()
          showSnack(getState().pomodoro?.phase === 'focus' ? 'Ya hay un bloque Pomodoro en curso.' : errorMessage(e), { actionLabel: 'Ver Pomodoro', action: () => onPomodoro(false) })
        }
        return
      }
      await startTimerGuarded({ ...fields, exclusive: false }, (id) => {
        selectTimer(id)
        setDraft(EMPTY)
        setComposing(false)
      })
    } finally {
      busy.current = false
      setStarting(false)
    }
  }

  const togglePause = () => {
    if (!current) return
    const isRunning = current.state === 'running'
    if (isRunning) haptic.light()
    else haptic.confirm()
    void (isRunning ? pauseTimer(current.id) : resumeTimer(current.id)).catch(() => haptic.error())
  }

  const stop = () => {
    if (!current) return
    haptic.confirm()
    // stopTimer offers «Deshacer» in the snackbar; only this ID stops.
    void stopTimer(current.id).catch(() => haptic.error())
  }

  const newTimer = () => {
    setComposing(true)
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  useEffect(() => {
    const on = () => newTimer()
    window.addEventListener(COMPOSE_EVENT, on)
    return () => window.removeEventListener(COMPOSE_EVENT, on)
  }, [])

  // --- Input keys ------------------------------------------------------------
  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (suggestOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const n = options.length
        setActive((i) => (e.key === 'ArrowDown' ? (i + 1) % n : (i - 1 + n) % n))
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (e.key === 'Tab' && e.shiftKey) return
        e.preventDefault()
        void choose(options[Math.min(active, options.length - 1)])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setDismissed(tokenKey)
        return
      }
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (current) commitDescription()
      else void start()
      return
    }
    if (e.key === 'Escape' && current && runText !== (current.description ?? '')) {
      e.preventDefault()
      setRunText(current.description ?? '')
    }
  }

  // --- Render ------------------------------------------------------------------
  const listId = `${uid}-mentions`
  const optId = (i: number) => `${uid}-opt-${i}`
  const running = current?.state === 'running'
  const paused = current?.state === 'paused'
  const name = current ? current.description || lk.quick(current.quick_activity_id)?.name || lk.projectName(current.project_id) : ''
  const mark = current ? markFor(lk, current) : null
  const elapsed = current ? elapsedMs(current, now) : 0
  const focusMin = Math.round(cfg.focus_seconds / 60)
  const pomodoroLinked = !!current && app.pomodoro?.entry_id === current.id && app.pomodoro?.phase === 'focus'

  return (
    <section className="tbar dtb-bar" aria-label="Temporizador" data-state={current ? current.state : 'draft'}>
      <div className="tbar-field dtb-field">
        <span className="tbar-status dtb-status" aria-hidden="true">
          {!current ? (
            <span className="dtb-idle-dot" />
          ) : running ? (
            mark?.icon ? <ActivityMark icon={mark.icon} color={mark.color} size={18} /> : <span className="live-dot dtb-live" />
          ) : (
            <span className="pause-bars" />
          )}
        </span>
        <input
          ref={inputRef}
          id="cw-tbar-input"
          className="tbar-input"
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={suggestOpen}
          aria-controls={listId}
          aria-activedescendant={suggestOpen ? optId(Math.min(active, options.length - 1)) : undefined}
          aria-label={current ? `Descripción de «${name}», ${running ? 'en marcha' : 'en pausa'}` : '¿En qué trabajas?'}
          aria-describedby={`${uid}-hint`}
          placeholder={current ? 'Añade una descripción' : '¿En qué trabajas?'}
          autoComplete="off"
          spellCheck={false}
          maxLength={500}
          value={value}
          onChange={(e) => {
            // Typing implies focus (some embedders skip focus events while the window is inactive).
            editing.current = true
            setFocused(true)
            setValue(e.target.value)
            setCaret(e.target.selectionStart ?? e.target.value.length)
          }}
          onKeyDown={onKeyDown}
          onKeyUp={syncCaret}
          onClick={syncCaret}
          onSelect={syncCaret}
          onFocus={() => {
            editing.current = true
            setFocused(true)
            syncCaret()
          }}
          onBlur={() => {
            editing.current = false
            setFocused(false)
            commitDescription()
          }}
          onCompositionStart={() => setIme(true)}
          onCompositionEnd={() => {
            setIme(false)
            syncCaret()
          }}
        />
        <span id={`${uid}-hint`} className="sr-only">
          Escribe @ para elegir proyecto y # para añadir etiquetas.
        </span>
        <ul id={listId} className="tbar-suggest" role="listbox" aria-label={token?.trigger === '#' ? 'Etiquetas' : 'Proyectos'} hidden={!suggestOpen}>
          {suggestOpen &&
            options.map((o, i) => (
              <li
                key={o.kind === 'create' ? `create-${o.name}` : o.id}
                id={optId(i)}
                role="option"
                aria-selected={i === active}
                className="tbar-suggest-opt"
                data-kind={o.kind}
                onPointerDown={(e) => e.preventDefault()}
                onPointerEnter={() => setActive(i)}
                onClick={() => void choose(o)}
              >
                {o.kind === 'project' && <ProjectMark swatch={lk.swatch(o.id)} size="sm" />}
                {o.kind === 'tag' && <Icon name="sell" size={18} />}
                {o.kind === 'create' && <Icon name="add" size={18} />}
                <span className="tbar-suggest-name">
                  {o.kind === 'create' ? `${o.trigger === '@' ? 'Crear proyecto' : 'Crear etiqueta'} «${o.name}»` : o.name}
                </span>
                {o.kind === 'tag' && tagIds.includes(o.id) && <Icon name="check" size={18} className="tbar-suggest-check" />}
              </li>
            ))}
        </ul>
      </div>

      <div className="dtb-meta">
      <ProjectPicker projectId={projectId} taskId={taskId} onPick={applyProject} />
      <TagPicker tagIds={tagIds} onChange={setTags} />

      {current ? (
        <button
          type="button"
          className="tbar-chip tbar-pomo"
          data-on={pomodoroLinked ? 'true' : undefined}
          aria-label={pomodoroLinked ? 'Bloque Pomodoro en curso. Abrir Pomodoro' : 'Abrir Pomodoro'}
          onClick={() => onPomodoro(false)}
        >
          <Icon name="avg_pace" size={20} filled={pomodoroLinked} />
          <span className="cw-metric">{focusMin}m</span>
        </button>
      ) : (
        <button
          type="button"
          className="tbar-chip tbar-pomo"
          aria-pressed={d.pomodoro}
          aria-label={`Pomodoro de ${focusMin} minutos al iniciar`}
          title={d.pomodoro ? 'Iniciará un bloque Pomodoro' : 'Iniciará un temporizador libre'}
          onClick={() => {
            haptic.light()
            setDraft({ pomodoro: !d.pomodoro })
          }}
        >
          <Icon name={d.pomodoro ? 'check' : 'avg_pace'} size={20} />
          <span className="cw-metric">{focusMin}m</span>
        </button>
      )}

      </div>

      <span className="dtb-divider" aria-hidden="true" />

      <div className="dtb-run">
      <span className="cw-timer tbar-clock" data-state={current ? current.state : 'draft'}>
        {fmtClock(elapsed)}
      </span>

      {current && (
        <button
          type="button"
          className="dtb-toggle"
          data-state={running ? 'running' : 'paused'}
          aria-label={running ? `Pausar «${name}»` : `Reanudar «${name}»`}
          title={running ? 'Pausar' : 'Reanudar'}
          onClick={togglePause}
        >
          <Icon name={running ? 'pause' : 'resume'} size={22} filled />
        </button>
      )}

      {current ? (
        <button type="button" className="tbar-action" data-state={running ? 'running' : 'paused'} aria-label={`Detener «${name}»`} title="Detener" onClick={stop}>
          <Icon name="stop" size={26} filled />
        </button>
      ) : (
        <button
          type="button"
          className="tbar-action"
          data-state="idle"
          aria-label={d.pomodoro ? `Iniciar Pomodoro de ${focusMin} minutos` : 'Iniciar temporizador'}
          title={d.pomodoro ? 'Iniciar Pomodoro' : 'Iniciar'}
          aria-busy={starting || undefined}
          disabled={starting}
          onClick={() => void start()}
        >
          <Icon name="play_arrow" size={28} filled />
        </button>
      )}

      {app.timers.length > 0 && (
        <TimerSwitcher ordered={ordered} current={current} others={others} name={name} paused={paused} now={now} onNew={newTimer} />
      )}
      </div>
    </section>
  )
}

/** Creates a project or tag from a typed name and resolves it, also offline (temporary ID, matched by name). */
async function createItem(kind: 'projects' | 'tags', name: string): Promise<{ id: string; name: string }> {
  const body = kind === 'projects' ? { name, color: swatchHex(keyForIndex(getState().catalog.projects.length)), pinned: false, archived: false } : { name, archived: false }
  const saved = await saveCatalogItem<{ id: string; name: string }>(kind, null, body)
  const list = getState().catalog[kind] as Array<{ id: string; name: string }>
  const created = saved ?? list.find((x) => normalize(x.name) === normalize(name))
  if (!created) throw new Error('missing')
  return created
}

// ---------------------------------------------------------------------------
// «+ Proyecto»
// ---------------------------------------------------------------------------

function ProjectPicker({ projectId, taskId, onPick }: { projectId: string | null; taskId?: string | null; onPick: (id: string | null) => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const { open, setOpen, root, trigger } = usePop()
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  const search = useRef<HTMLInputElement>(null)
  const uid = useId()
  const projects = useMemo(() => app.catalog.projects.filter((p) => !p.archived), [app.catalog.projects])
  const recents = useMemo(() => recentUse(Object.values(app.entries)).projects, [app.entries])
  const list = useMemo(() => filterMentions(projects, q, recents, 200), [projects, q, recents])
  const project = lk.project(projectId)
  const name = projectId ? lk.projectName(projectId) : ''
  // The assigned task stays visible (and is kept on start / edit) while its project is unchanged.
  const taskName = taskId ? lk.taskName(taskId) : ''

  useEffect(() => {
    if (open) {
      setQ('')
      requestAnimationFrame(() => search.current?.focus())
    }
  }, [open])

  const pick = (id: string | null) => {
    onPick(id)
    haptic.light()
    setOpen(false)
    trigger.current?.focus()
  }
  const create = async () => {
    const clean = creatableName(q)
    if (!clean || busy) return
    setBusy(true)
    try {
      const created = await createItem('projects', clean)
      haptic.confirm()
      pick(created.id)
    } catch {
      haptic.error()
      showSnack('No se pudo crear el proyecto. Inténtalo de nuevo.')
    } finally {
      setBusy(false)
    }
  }
  const offerCreate = !!creatableName(q) && canCreate(q, app.catalog.projects)

  return (
    <div className="tbar-anchor" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="tbar-chip tbar-project"
        data-set={projectId ? 'true' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? `${uid}-pop` : undefined}
        aria-label={projectId ? `Proyecto: ${name}${taskName ? `, tarea ${taskName}` : ''}. Cambiar` : 'Añadir proyecto'}
        onClick={() => setOpen(!open)}
      >
        {projectId ? <ProjectMark swatch={lk.swatch(projectId)} /> : <Icon name="add" size={20} />}
        <span className="tbar-chip-label">
          {projectId ? project?.name ?? name : 'Proyecto'}
          {taskName && <span className="tbar-chip-task"> · {taskName}</span>}
        </span>
      </button>
      {open && (
        <div className="tbar-pop" id={`${uid}-pop`} role="dialog" aria-label="Elegir proyecto" onKeyDown={onListKey}>
          <input
            ref={search}
            type="search"
            className="tbar-pop-search"
            placeholder="Buscar proyecto"
            aria-label="Buscar proyecto"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                if (list.length && q.trim()) pick(list[0].id)
                else if (offerCreate) void create()
              }
            }}
          />
          <ul className="tbar-pop-list">
            {!q.trim() && (
              <li>
                <button type="button" data-opt className="tbar-opt" aria-pressed={!projectId} onClick={() => pick(null)}>
                  <Icon name="block" size={18} />
                  <span className="tbar-opt-name">Sin proyecto</span>
                  {!projectId && <Icon name="check" size={18} className="tbar-opt-check" />}
                </button>
              </li>
            )}
            {list.map((p) => (
              <li key={p.id}>
                <button type="button" data-opt className="tbar-opt" aria-pressed={projectId === p.id} onClick={() => pick(p.id)}>
                  <ProjectMark swatch={lk.swatch(p.id)} size="sm" />
                  <span className="tbar-opt-name">{p.name}</span>
                  {projectId === p.id && <Icon name="check" size={18} className="tbar-opt-check" />}
                </button>
              </li>
            ))}
            {q.trim() && !list.length && !offerCreate && <li className="tbar-pop-empty">Sin coincidencias</li>}
          </ul>
          {offerCreate && (
            <button type="button" data-opt className="tbar-opt tbar-create" disabled={busy} onClick={() => void create()}>
              <Icon name="add" size={18} />
              <span className="tbar-opt-name">Crear proyecto «{creatableName(q)}»</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// «# Etiquetas»
// ---------------------------------------------------------------------------

function TagPicker({ tagIds, onChange }: { tagIds: string[]; onChange: (ids: string[]) => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const { open, setOpen, root, trigger } = usePop()
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  const search = useRef<HTMLInputElement>(null)
  const uid = useId()
  const tags = useMemo(() => app.catalog.tags.filter((t) => !t.archived), [app.catalog.tags])
  const recents = useMemo(() => recentUse(Object.values(app.entries)).tags, [app.entries])
  const list = useMemo(() => filterMentions(tags, q, recents, 200), [tags, q, recents])
  const count = tagIds.length
  const names = tagIds.map((id) => lk.tagName(id))

  useEffect(() => {
    if (open) {
      setQ('')
      requestAnimationFrame(() => search.current?.focus())
    }
  }, [open])

  const create = async () => {
    const clean = creatableName(q)
    if (!clean || busy) return
    setBusy(true)
    try {
      const created = await createItem('tags', clean)
      haptic.confirm()
      onChange(uniqueIds([...tagIds, created.id]))
      setQ('')
      search.current?.focus()
    } catch {
      haptic.error()
      showSnack('No se pudo crear la etiqueta. Inténtalo de nuevo.')
    } finally {
      setBusy(false)
    }
  }
  const offerCreate = !!creatableName(q) && canCreate(q, app.catalog.tags)

  return (
    <div className="tbar-anchor" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="tbar-chip tbar-tags"
        data-set={count ? 'true' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? `${uid}-pop` : undefined}
        aria-label={count ? `Etiquetas: ${names.join(', ')}. Cambiar` : 'Añadir etiquetas'}
        onClick={() => setOpen(!open)}
      >
        <Icon name="sell" size={20} filled={count > 0} />
        <span className="tbar-chip-label">{count === 0 ? 'Etiquetas' : count === 1 ? names[0] : `${names[0]} +${count - 1}`}</span>
        {count > 0 && (
          <span className="tbar-chip-count cw-metric" aria-hidden="true">
            {count}
          </span>
        )}
      </button>
      {open && (
        <div className="tbar-pop" id={`${uid}-pop`} role="dialog" aria-label="Elegir etiquetas" onKeyDown={onListKey}>
          <input
            ref={search}
            type="search"
            className="tbar-pop-search"
            placeholder="Buscar etiqueta"
            aria-label="Buscar etiqueta"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                if (list.length && q.trim()) {
                  onChange(toggleId(tagIds, list[0].id))
                  setQ('')
                } else if (offerCreate) void create()
              }
            }}
          />
          <ul className="tbar-pop-list">
            {list.map((t) => (
              <li key={t.id}>
                <label className="tbar-opt tbar-check">
                  <input type="checkbox" data-opt checked={tagIds.includes(t.id)} onChange={() => onChange(toggleId(tagIds, t.id))} />
                  <span className="tbar-opt-name">{t.name}</span>
                </label>
              </li>
            ))}
            {!list.length && !offerCreate && <li className="tbar-pop-empty">{q.trim() ? 'Sin coincidencias' : 'Aún no hay etiquetas'}</li>}
          </ul>
          {offerCreate && (
            <button type="button" data-opt className="tbar-opt tbar-create" disabled={busy} onClick={() => void create()}>
              <Icon name="add" size={18} />
              <span className="tbar-opt-name">Crear etiqueta «{creatableName(q)}»</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// «+N» active timer switcher
// ---------------------------------------------------------------------------

function TimerSwitcher({
  ordered,
  current,
  others,
  name,
  paused,
  now,
  onNew,
}: {
  ordered: TimeEntry[]
  current: TimeEntry | undefined
  others: number
  name: string
  paused: boolean
  now: number
  onNew: () => void
}) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const { open, setOpen, root, trigger } = usePop()
  const uid = useId()
  const total = ordered.length
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>('[data-opt]')?.focus())
  }, [open])

  const label = current
    ? `Temporizadores activos: ${total}. Seleccionado «${name}»${paused ? ', en pausa' : ''}${others ? `, y ${others} más` : ''}. Cambiar o iniciar otro`
    : `Temporizadores activos: ${total}. Cambiar o iniciar otro`

  return (
    <div className="tbar-anchor" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="tbar-chip tbar-switch"
        data-count={others > 0 ? 'true' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? `${uid}-pop` : undefined}
        aria-label={label}
        onClick={() => setOpen(!open)}
      >
        {others > 0 ? <span className="cw-metric">+{others > 99 ? '99+' : others}</span> : <Icon name="add" size={20} />}
        <Icon name="expand_more" size={18} />
      </button>
      {open && (
        <div className="tbar-pop tbar-pop--end tbar-timers" id={`${uid}-pop`} role="dialog" aria-label="Temporizadores activos" ref={panel} onKeyDown={onListKey}>
          <ul className="tbar-pop-list">
            {ordered.map((t) => {
              const running = t.state === 'running'
              const tName = t.description || lk.quick(t.quick_activity_id)?.name || lk.projectName(t.project_id)
              const isSel = current?.id === t.id
              const m = markFor(lk, t)
              return (
                <li key={t.id} className="tbar-timer" data-state={t.state} data-selected={isSel ? 'true' : undefined}>
                  <span className="tbar-timer-stripe" style={{ background: swatchVar(lk.swatch(t.project_id)) }} aria-hidden="true" />
                  <button
                    type="button"
                    data-opt
                    className="tbar-timer-main"
                    aria-current={isSel ? 'true' : undefined}
                    onClick={() => {
                      selectTimer(t.id)
                      setComposing(false)
                      setOpen(false)
                      trigger.current?.focus()
                    }}
                  >
                    <span className="tbar-timer-name">
                      {m.icon && <ActivityMark icon={m.icon} color={m.color} size={18} className="cw-inline-mark" />}
                      {tName}
                    </span>
                    <span className="tbar-timer-meta">
                      {running ? <span className="live-dot" aria-hidden="true" /> : <span className="pause-bars" aria-hidden="true" />}
                      {running ? 'En marcha' : 'En pausa'} · {lk.projectName(t.project_id)}
                    </span>
                  </button>
                  <span className="cw-timer tbar-timer-clock">{fmtClock(elapsedMs(t, now))}</span>
                  <button
                    type="button"
                    data-opt
                    className="icon-btn tbar-timer-toggle"
                    aria-label={running ? `Pausar «${tName}»` : `Reanudar «${tName}»`}
                    onClick={() => {
                      if (running) haptic.light()
                      else haptic.confirm()
                      void (running ? pauseTimer(t.id) : resumeTimer(t.id)).catch(() => haptic.error())
                    }}
                  >
                    <Icon name={running ? 'pause' : 'resume'} filled />
                  </button>
                </li>
              )
            })}
          </ul>
          <button
            type="button"
            data-opt
            className="tbar-opt tbar-create"
            onClick={() => {
              setOpen(false)
              onNew()
            }}
          >
            <Icon name="add" size={18} />
            <span className="tbar-opt-name">Nuevo temporizador</span>
          </button>
        </div>
      )}
    </div>
  )
}
