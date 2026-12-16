// Pomodoro tab: one guided cycle per account. Focus blocks are normal timers
// linked to the session; breaks are never recorded. One stage (title · ring ·
// tools · primary action) renders in the tab or in the fullscreen overlay;
// title and durations live in their sheets (PomodoroSheets). Session, transitions and due-time wake-ups come from the
// store (Front D). Only when the server lacks /pomodoro (`pomodoroSupported`
// false) does a clearly labelled device-only fallback run here.

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import '../../styles/express.css'
import { haptic } from '../../lib/haptics'
import { storage } from '../../lib/storage'
import { useLookup } from '../../lib/lookup'
import { swatchVar } from '../../lib/colors'
import {
  getState,
  onSignOut,
  pauseTimer,
  refreshPomodoro,
  resetPomodoro,
  resumeTimer,
  showSnack,
  skipPomodoroBreak,
  startPomodoro,
  startPomodoroBreak,
  startTimer,
  stopTimer,
  useApp,
  useNow,
  type AppState,
} from '../../lib/store'
import type { PomodoroSession, TimeEntry } from '../../lib/types'
import { openEditor } from '../../components/EntryEditor'
import { Icon } from '../../components/Icon'
import { ActivityMark, markFor } from '../../components/ActivityMark'
import { selectTimer } from './ActiveTimerSheet'
import {
  configLabel,
  finishedTransition,
  focusDueInstant,
  localAbortFocus,
  localCompleteFocus,
  localEndBreak,
  localPauseBreak,
  localStartBreak,
  localStartFocus,
  pomodoroView,
  type PomodoroConfig,
  type PomodoroView,
} from './pomodoro'
import { clearPomodoroDraft, getPomodoroDraft, setPomodoroDraft, usePomodoroConfig, usePomodoroDraft } from './pomodoroState'
import { playChime, primeChime, setChimeEnabled, useChimeEnabled } from './pomodoroSound'
import { PomodoroRing, viewTone } from './PomodoroRing'
import { PomodoroEditSheet, PomodoroSettingsSheet, type EditTarget } from './PomodoroSheets'
import { useFullscreenFocus } from './useFullscreenFocus'

/** The store runs the cycle (remote server or the local-only backend); otherwise the fallback below. */
const isRemote = (app: AppState) => app.pomodoroSupported

// ---------------------------------------------------------------------------
// Device-only session.
// ---------------------------------------------------------------------------

const LOCAL_KEY = 'deck.pomodoro.local'

let local: PomodoroSession | null = storage.getUi<PomodoroSession | null>(LOCAL_KEY, null)
const subs = new Set<() => void>()
const emit = () => subs.forEach((s) => s())
const subscribe = (cb: () => void) => {
  subs.add(cb)
  return () => subs.delete(cb)
}

function setLocal(next: PomodoroSession | null) {
  local = next
  storage.setUi(LOCAL_KEY, next)
  emit()
}

onSignOut(() => setLocal(null))

/** Start instant of the local focus entry, to follow a queued tmp-* ID to its server ID. */
let localEntryStart: string | null = null

function useLocalSession() {
  return useSyncExternalStore(subscribe, () => local)
}

/** Suppresses the bell for transitions the user just caused (skip, reset, stop). */
let manualAt = 0
const markManual = () => (manualAt = Date.now())

function findEntry(app: AppState, id: string | null | undefined): TimeEntry | undefined {
  if (!id) return undefined
  return app.timers.find((t) => t.id === id) ?? app.entries[id] ?? (id.startsWith('tmp-') && localEntryStart ? app.timers.find((t) => t.start_time === localEntryStart) : undefined)
}

export interface PomodoroModel {
  remote: boolean
  session: PomodoroSession | null
  entry: TimeEntry | undefined
  view: PomodoroView
  config: PomodoroConfig
}

export function usePomodoro(now: number): PomodoroModel {
  const app = useApp()
  const loc = useLocalSession()
  const cfg = usePomodoroConfig()
  const rem = isRemote(app)
  const session = rem ? (app.pomodoro ?? null) : loc
  const entry = findEntry(app, session?.entry_id)
  return { remote: rem, session, entry, view: pomodoroView(session, entry, now, cfg), config: cfg }
}

// ---------------------------------------------------------------------------
// Actions.
// ---------------------------------------------------------------------------

async function startFocus(m: PomodoroModel) {
  const d = getPomodoroDraft()
  const cfg = m.config
  const block = `blk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const fields = { description: d.description.trim(), project_id: d.project_id, task_id: d.task_id, tag_ids: d.tag_ids }
  if (m.remote) {
    const { started } = await startPomodoro({ block_id: block, focus_seconds: cfg.focus_seconds, short_seconds: cfg.short_seconds, long_seconds: cfg.long_seconds, cycles_per_long_break: cfg.cycles_per_long_break, ...fields, exclusive: false })
    selectTimer(started.id)
    haptic.confirm()
    return
  }
  const id = await startTimer({ ...fields, exclusive: false })
  if (!id) return
  localEntryStart = getState().timers.find((t) => t.id === id)?.start_time ?? null
  setLocal(localStartFocus(m.session, cfg, id, Date.now(), block))
  selectTimer(id)
  haptic.confirm()
}

async function startBreak(m: PomodoroModel) {
  markManual()
  if (m.remote) await startPomodoroBreak()
  else if (m.session) setLocal(localStartBreak(m.session, Date.now()))
  haptic.confirm()
}

async function skipBreak(m: PomodoroModel) {
  markManual()
  if (m.remote) await skipPomodoroBreak()
  else if (m.session) setLocal(localEndBreak(m.session, Date.now()))
  haptic.light()
}

/** «Terminar sesión» / «Reiniciar ciclo»: back to round 1. A focus block in course stops now and keeps its real time. */
async function endSession(m: PomodoroModel) {
  markManual()
  const focusing = m.view.phase === 'focus' && m.entry && m.entry.state !== 'completed' ? m.entry : null
  if (m.remote) await resetPomodoro()
  else {
    if (focusing) await stopTimer(focusing.id)
    setLocal(null)
  }
  haptic.confirm()
  clearPomodoroDraft()
  const id = focusing && (findEntry(getState(), focusing.id) ?? focusing).id
  if (id) showSnack('Sesión de enfoque terminada. El tiempo quedó registrado.', { actionLabel: 'Editar', action: () => openEditor({ entryId: id }) })
}

// ---------------------------------------------------------------------------
// Watcher (mounted once in the shell): device-only transitions at the due
// instant, server refresh when a remote phase reaches zero, and the bell.
// ---------------------------------------------------------------------------

export function PomodoroWatcher() {
  const app = useApp()
  const rem = isRemote(app)
  const loc = useLocalSession()
  const session = rem ? (app.pomodoro ?? null) : loc
  const ticking = !!session && session.phase !== 'idle'
  const now = useNow(1000, ticking)
  const m = usePomodoro(now)
  const prev = useRef<string | null>(null)

  // A block restored after a reload has no gesture yet: the next tap anywhere unlocks its chime.
  useEffect(() => {
    if (!ticking) return
    window.addEventListener('pointerdown', primeChime, { once: true, passive: true })
    return () => window.removeEventListener('pointerdown', primeChime)
  }, [ticking])

  // The next round continues with this block's title, project and tags, wherever they were edited.
  const live = m.view.state !== 'ready' && m.view.state !== 'break_done' && m.entry && !m.entry.deleted_at ? m.entry : null
  useEffect(() => {
    if (live) setPomodoroDraft({ description: live.description, project_id: live.project_id ?? null, task_id: live.task_id ?? null, tag_ids: live.tag_ids })
  }, [live])

  // First mount: read the current session (any device may have started one).
  useEffect(() => {
    void refreshPomodoro()
  }, [])

  useEffect(() => {
    const state = m.view.state
    const before = prev.current as PomodoroView['state'] | null
    prev.current = state
    if (finishedTransition(before, state) && Date.now() - manualAt > 1500) {
      haptic.pomodoro()
      playChime(before === 'focus' ? 'focus' : 'break')
      if (state === 'focus_done' || state === 'break_offer') {
        const eid = m.session?.entry_id
        showSnack('Bloque de enfoque completado.', eid ? { actionLabel: 'Etiquetar', action: () => openEditor({ entryId: eid }) } : undefined)
      } else showSnack('Descanso terminado. Inicia el siguiente enfoque cuando quieras.')
    }

    // The store wakes itself at `due_at` and closes the phase; nothing to drive here.
    if (m.remote) return

    const s = m.session
    if (!s) return
    if (s.phase === 'focus') {
      const entry = m.entry
      if (entry && entry.id !== s.entry_id && !entry.id.startsWith('tmp-')) {
        // The queued start got its server ID: keep the link.
        setLocal({ ...s, entry_id: entry.id })
        return
      }
      if (state === 'focus_done' && entry && entry.state !== 'completed') {
        // Close that same entry at the exact due instant (even if the app woke late).
        const due = focusDueInstant(entry, s.focus_seconds * 1000, Date.now())
        void stopTimer(entry.id, due != null ? new Date(due).toISOString() : undefined)
        setLocal(localCompleteFocus(s, Date.now()))
        return
      }
      if (state === 'focus_done' && (!entry || entry.state === 'completed')) {
        setLocal(localCompleteFocus(s, Date.now()))
        return
      }
      if (state === 'ready') {
        // Stopped early or discarded elsewhere: real time kept, cycle not advanced.
        setLocal(localAbortFocus(s, Date.now()))
      }
      return
    }
    if (state === 'break_done') setLocal(localEndBreak(s, Date.now()))
  }, [m.view.state, m.remote, m.session, m.entry])

  return null
}

// ---------------------------------------------------------------------------
// The tab.
// ---------------------------------------------------------------------------

const STATE_LABEL: Record<PomodoroView['state'], string> = {
  ready: 'Listo',
  focus: 'En marcha',
  focus_paused: 'En pausa',
  focus_done: 'Bloque completado',
  break_offer: 'Descanso disponible',
  break: 'Descansando',
  break_paused: 'Descanso en pausa',
  break_done: 'Descanso terminado',
}

/** Title, project and tags of the block: one button that opens the edit sheet. */
function FocusHeader({ m, onEdit }: { m: PomodoroModel; onEdit: (t: EditTarget) => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const draft = usePomodoroDraft()
  // Once a block runs (or just ended, during its break) the header edits that entry; otherwise the next one.
  const entry = m.view.state !== 'ready' && m.view.state !== 'break_done' && m.entry && !m.entry.deleted_at ? m.entry : null
  const src = entry ?? draft
  const mark = markFor(lk, { project_id: src.project_id, quick_activity_id: entry?.quick_activity_id })
  const project = lk.projectName(src.project_id)
  const tags = src.tag_ids.map((id) => lk.tagName(id))
  const shown = tags.slice(0, 2)
  return (
    <button
      type="button"
      className="cw-pomo__head"
      aria-haspopup="dialog"
      aria-label={`${src.description ? `Editar «${src.description}»` : 'Añadir descripción'}. ${project}${tags.length ? `. Etiquetas: ${tags.join(', ')}` : ''}`}
      onClick={() => {
        haptic.light()
        onEdit({ entry })
      }}
    >
      <span className="cw-pomo__title" data-empty={src.description ? undefined : 'true'}>
        {src.description || '+ Añadir descripción'}
      </span>
      <span className="cw-pomo__sub">
        {mark.icon ? (
          <ActivityMark icon={mark.icon} color={mark.color} size={18} />
        ) : (
          <span className="cw-pomo__dot" style={{ background: src.project_id ? swatchVar(lk.swatch(src.project_id)) : undefined }} />
        )}
        <span className="cw-pomo__project">{project}</span>
        {shown.map((t, i) => (
          <span key={src.tag_ids[i]} className="cw-pomo__tag">
            #{t}
          </span>
        ))}
        {tags.length > shown.length && <span className="cw-pomo__tag cw-metric">+{tags.length - shown.length}</span>}
      </span>
    </button>
  )
}

function Stage({
  m,
  full,
  onToggleFull,
  onEdit,
  onSettings,
}: {
  m: PomodoroModel
  full: boolean
  onToggleFull: () => void
  onEdit: (t: EditTarget) => void
  onSettings: () => void
}) {
  const v = m.view
  const sound = useChimeEnabled()
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<void>) => {
    if (busy) return
    primeChime()
    setBusy(true)
    try {
      await fn()
    } catch {
      haptic.error()
    } finally {
      setBusy(false)
    }
  }

  const ready = v.state === 'ready' || v.state === 'break_done'
  const focusing = v.state === 'focus' || v.state === 'focus_paused'
  const offer = v.state === 'focus_done' || v.state === 'break_offer'
  const breaking = v.state === 'break' || v.state === 'break_paused'
  const secs = m.session ?? m.config
  const breakMin = Math.round((v.nextBreak === 'long_break' ? secs.long_seconds : secs.short_seconds) / 60)
  const entry = m.entry

  const skip = (
    <button type="button" className="cw-pomo__link" disabled={busy} onClick={() => void run(() => skipBreak(m))}>
      Omitir descanso
    </button>
  )
  const end = (label: string) => (
    <button type="button" className="cw-pomo__link" disabled={busy} onClick={() => void run(() => endSession(m))}>
      {label}
    </button>
  )

  let cta: ReactNode = null
  let links: ReactNode = null
  if (ready) {
    cta = (
      // `cw-pomo__primary` marks «start» only: the command palette presses it.
      <button type="button" className="cw-button cw-pomo__cta cw-pomo__primary" disabled={busy} onClick={() => void run(() => startFocus(m))}>
        <Icon name="play_arrow" filled size={24} /> Iniciar enfoque
      </button>
    )
    if (m.session && m.session.cycle_index > 1) links = end('Reiniciar ciclo')
  } else if (focusing && entry) {
    cta = (
      <>
        {v.state === 'focus' ? (
          <button
            type="button"
            className="cw-button cw-pomo__cta"
            data-state="running"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                haptic.light()
                await pauseTimer(entry.id)
              })
            }
          >
            <Icon name="pause" filled size={24} /> Pausar
          </button>
        ) : (
          <button
            type="button"
            className="cw-button cw-pomo__cta cw-pomo__resume"
            data-state="paused"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                haptic.confirm()
                await resumeTimer(entry.id)
              })
            }
          >
            <Icon name="resume" filled size={24} /> Reanudar
          </button>
        )}
        <button
          type="button"
          className="cw-button cw-pomo__cta cw-pomo__stop"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              markManual()
              haptic.confirm()
              await stopTimer(entry.id)
            })
          }
        >
          <Icon name="stop" filled size={24} /> Detener
        </button>
      </>
    )
    links = end('Terminar sesión de enfoque')
  } else if (focusing) {
    // The linked entry is not on this device: only the whole session can be ended here.
    links = end('Terminar sesión de enfoque')
  } else if (offer) {
    cta = (
      <button type="button" className="cw-button cw-pomo__cta cw-pomo__break" disabled={busy} onClick={() => void run(() => startBreak(m))}>
        <Icon name="self_improvement" size={24} /> Descansar {breakMin} min
      </button>
    )
    links = skip
  } else if (breaking) {
    // Only a device-only cycle can pause a break; the shared session has no such transition.
    const canPause = !m.remote && !!m.session
    if (v.state === 'break_paused') {
      cta = (
        <button type="button" className="cw-button cw-pomo__cta cw-pomo__resume" data-state="paused" disabled={busy} onClick={() => void run(() => startBreak(m))}>
          <Icon name="resume" filled size={24} /> Reanudar
        </button>
      )
    } else if (canPause) {
      cta = (
        <button
          type="button"
          className="cw-button cw-pomo__cta cw-pomo__break"
          onClick={() => {
            markManual()
            setLocal(localPauseBreak(m.session!, Date.now()))
            haptic.light()
          }}
        >
          <Icon name="pause" filled size={24} /> Pausar
        </button>
      )
    } else {
      cta = (
        <button type="button" className="cw-button cw-pomo__cta cw-pomo__break" disabled={busy} onClick={() => void run(() => skipBreak(m))}>
          <Icon name="skip_next" filled size={24} /> Omitir descanso
        </button>
      )
    }
    links = (
      <>
        {(canPause || v.state === 'break_paused') && skip}
        {end('Terminar sesión de enfoque')}
      </>
    )
  }

  return (
    <div className="cw-pomo__stage" data-tone={viewTone(v)}>
      <FocusHeader m={m} onEdit={onEdit} />
      <PomodoroRing view={v} stateText={STATE_LABEL[v.state]} />
      <p className="sr-only" role="status" aria-live="polite">
        {STATE_LABEL[v.state]}
      </p>
      <div className="cw-pomo__tools">
        <button
          type="button"
          className="cw-pomo__tool"
          aria-label="Sonido al terminar"
          aria-pressed={sound}
          title={sound ? 'Silenciar' : 'Activar sonido'}
          onClick={() => {
            setChimeEnabled(!sound)
            haptic.light()
          }}
        >
          <Icon name={sound ? 'volume_up' : 'volume_off'} size={22} />
        </button>
        {ready ? (
          <button
            type="button"
            className="cw-pomo__badge cw-metric"
            aria-haspopup="dialog"
            aria-label={`Ajustes de Pomodoro: ${configLabel(m.config)}`}
            onClick={() => {
              haptic.light()
              onSettings()
            }}
          >
            {configLabel(m.config)} <Icon name="arrow_drop_down" size={22} />
          </button>
        ) : (
          <span className="cw-pomo__next">
            {focusing ? `Luego: ${v.nextBreak === 'long_break' ? 'descanso largo' : 'descanso'} ${breakMin} min` : breaking ? 'Luego: siguiente enfoque' : ''}
          </span>
        )}
        <button type="button" className="cw-pomo__tool cw-pomo__fs" aria-label={full ? 'Salir de pantalla completa' : 'Pantalla completa'} title={full ? 'Salir de pantalla completa' : 'Pantalla completa'} onClick={onToggleFull}>
          <Icon name={full ? 'fullscreen_exit' : 'fullscreen'} size={24} />
        </button>
      </div>
      <div className="cw-pomo__actions">{cta}</div>
      <div className="cw-pomo__links">{links}</div>
    </div>
  )
}

export function PomodoroPanel() {
  const app = useApp()
  const uid = useId()
  const loc = useLocalSession()
  const session = isRemote(app) ? (app.pomodoro ?? null) : loc
  const now = useNow(1000, !!session && session.phase !== 'idle')
  const m = usePomodoro(now)
  const [edit, setEdit] = useState<EditTarget | null>(null)
  const [settings, setSettings] = useState(false)
  const [full, setFull] = useState(false)
  const root = useRef<HTMLElement>(null)
  const overlay = useRef<HTMLDivElement>(null)
  const wasFull = useRef(false)
  useFullscreenFocus(full, () => setFull(false))

  // The same button toggles both views: focus follows it (after the hook above lifts `inert`).
  useEffect(() => {
    if (full === wasFull.current) return
    wasFull.current = full
    const host = full ? overlay.current : root.current
    host?.querySelector<HTMLElement>('.cw-pomo__fs')?.focus({ preventScroll: true })
  }, [full])

  const stage = (
    <Stage
      m={m}
      full={full}
      onToggleFull={() => {
        haptic.light()
        setFull((x) => !x)
      }}
      onEdit={setEdit}
      onSettings={() => setSettings(true)}
    />
  )
  const active = m.view.state !== 'ready' && m.view.state !== 'break_done'

  return (
    <section ref={root} className="cw-pomo" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="sr-only">
        Pomodoro
      </h2>
      {!full && stage}
      {full &&
        createPortal(
          <div ref={overlay} className="cw-pomo-full" role="dialog" aria-modal="true" aria-label="Pomodoro en pantalla completa">
            {stage}
          </div>,
          document.body,
        )}
      <PomodoroEditSheet target={edit} onClose={() => setEdit(null)} view={m.view} active={active} deviceOnly={!m.remote} />
      <PomodoroSettingsSheet open={settings} onClose={() => setSettings(false)} active={active} deviceOnly={!m.remote} />
    </section>
  )
}
