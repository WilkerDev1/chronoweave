// Active timer quick-edit sheet (spec §1 «Hoja activa»). Elapsed clock and
// editable description on top, @project / #tag chips, a collapsible «Ajustar
// duración» with «Ajustar al último fin», «Redondear fin» and the shared dial,
// and a stable footer: Pausar/Reanudar + Detener, with a separate Descartar.
//
// Closing keeps the timer running. Metadata saves through updateEntry; on a
// temporary (queued) ID the store queues the PATCH behind its start in the
// outbox, so edits survive closing the sheet and land with the server ID.

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import '../../styles/express.css'
import { haptic } from '../../lib/haptics'
import { useLookup } from '../../lib/lookup'
import { deleteEntry, getState, loadEntries, onSignOut, pauseTimer, resumeTimer, showSnack, stopTimer, updateEntry, useApp, useNow } from '../../lib/store'
import { errorMessage } from '../../lib/errors'
import { elapsedMs, segEnd } from '../../lib/timer'
import { fmtClock, fmtDuration, fmtTime, fromLocalInput, HOUR, MINUTE, toLocalInput, tzOffset, dayKey, fmtDayMonth, fmtWeekdayShort } from '../../lib/time'
import type { TimeEntry } from '../../lib/types'
import type { Assignment } from '../../components/AssignPicker'
import { openEditor } from '../../components/EntryEditor'
import { Icon } from '../../components/Icon'
import { ActivityMark, markFor } from '../../components/ActivityMark'
import { Sheet } from '../../components/Sheet'
import { TimeRangeField } from '../../components/dials/TimeRangeField'
import { readPref } from '../../components/dials/prefs'
import { clearFocusIntention } from './focus'
import { useMentions } from './ExpressComposer'

// ---------------------------------------------------------------------------
// Target + "last selected" timer (the Express bar prefers it).
// ---------------------------------------------------------------------------

let target: { id: string; start: string | null } | null = null
let lastSelected: { id: string; start: string | null } | null = null
const subs = new Set<() => void>()
const emit = () => subs.forEach((s) => s())

function startOf(id: string): string | null {
  return getState().timers.find((t) => t.id === id)?.start_time ?? null
}

/** Remembers `id` as the timer the user is working with (Express bar summary). */
export function selectTimer(id: string) {
  lastSelected = { id, start: startOf(id) }
  emit()
}

/** Opens the quick-edit sheet for an active timer. `start` follows a queued tmp-* ID after it is replaced. */
export function openActiveTimer(id: string, start?: string | null) {
  target = { id, start: startOf(id) ?? start ?? null }
  lastSelected = target
  emit()
}

export function closeActiveTimer() {
  target = null
  emit()
}

function useTargets() {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => subs.delete(cb)
    },
    () => target,
  )
}

/** Last selected active timer, following a queued `tmp-*` ID to its server ID by start instant. */
export function useLastSelectedTimer(timers: TimeEntry[]): TimeEntry | undefined {
  const sel = useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => subs.delete(cb)
    },
    () => lastSelected,
  )
  if (!sel) return undefined
  return timers.find((t) => t.id === sel.id) ?? (sel.start ? timers.find((t) => t.start_time === sel.start) : undefined)
}

onSignOut(() => {
  target = null
  lastSelected = null
  emit()
})


// ---------------------------------------------------------------------------
// Time helpers (pure).
// ---------------------------------------------------------------------------

/** Effective end: now while running, the last segment's end while paused. */
export function effectiveEnd(e: TimeEntry, now: number): number {
  const last = e.segments[e.segments.length - 1]
  return last ? segEnd(last, now) : now
}

/** Previous multiple of `stepMin` minutes at or before `t`, on the wall clock of `tz`. */
export function floorToStep(t: number, stepMin: number, tz: string): number {
  const off = tzOffset(t, tz)
  const local = t + off
  const step = stepMin * MINUTE
  const floored = local - (((local % step) + step) % step)
  return floored - tzOffset(floored - off, tz)
}

/**
 * Greatest completed, non-planned, non-deleted end ≤ the entry's start, from other entries.
 * Returns the candidate entry or null.
 */
export function lastEndCandidate(entry: TimeEntry, pool: TimeEntry[]): TimeEntry | null {
  const start = Date.parse(entry.start_time)
  let best: TimeEntry | null = null
  let bestEnd = -Infinity
  for (const e of pool) {
    if (e.id === entry.id || e.kind !== 'logged' || e.state !== 'completed' || e.deleted_at || !e.end_time) continue
    const end = Date.parse(e.end_time)
    if (end <= start && end > bestEnd) {
      best = e
      bestEnd = end
    }
  }
  return best
}

// ---------------------------------------------------------------------------

export function ActiveTimerSheetHost() {
  const t = useTargets()
  const app = useApp()
  const entry = t ? (app.timers.find((x) => x.id === t.id) ?? (t.start ? app.timers.find((x) => x.start_time === t.start) : undefined)) : undefined
  const finished = t ? (app.entries[t.id] ?? null) : null
  const stoppedHere = useRef(false)
  // A different timer opened here: an earlier stop must not hide its «already stopped» handoff.
  const targetId = t?.id
  useEffect(() => {
    stoppedHere.current = false
  }, [targetId])
  const markStopped = (v: boolean) => {
    stoppedHere.current = v
  }

  // Another device (or Wear) already stopped it: open the existing record instead.
  useEffect(() => {
    if (!t || entry) return
    if (!stoppedHere.current && finished && finished.state === 'completed' && !finished.deleted_at) {
      closeActiveTimer()
      openEditor({ entryId: finished.id })
      return
    }
    if (!finished) closeActiveTimer()
  }, [t, entry, finished])

  const open = !!t && !!entry
  return (
    <Sheet
      open={open}
      onClose={closeActiveTimer}
      title="Temporizador activo"
      className="cw-active-sheet"
      footer={open && entry ? <ActiveFooter key={t!.start ?? t!.id} entry={entry} onStopped={markStopped} /> : undefined}
    >
      {open && entry && <ActiveForm key={t!.start ?? t!.id} entry={entry} onStopped={markStopped} />}
    </Sheet>
  )
}

/** Quick activity → project mark with its readable name (the name is what screen readers get). */
function ActiveIdentity({ lk, quickId, projectId }: { lk: ReturnType<typeof useLookup>; quickId?: string | null; projectId: string | null }) {
  const mark = markFor(lk, { quick_activity_id: quickId, project_id: projectId })
  if (!mark.icon) return null
  const qa = lk.quick(quickId)
  const label = qa?.icon?.trim() ? qa.name : lk.projectName(projectId)
  return (
    <span className="cw-active__identity">
      <ActivityMark icon={mark.icon} color={mark.color} size={20} />
      <span>{label}</span>
    </span>
  )
}

function ActiveForm({ entry, onStopped }: { entry: TimeEntry; onStopped: (v: boolean) => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const tz = app.settings.timezone
  const tf = app.settings.time_format
  const now = useNow(1000, entry.state === 'running')
  const uid = useId()
  const running = entry.state === 'running'
  const tmp = entry.id.startsWith('tmp-')

  // --- metadata draft, saved through updateEntry (a tmp-* ID is queued behind its start) ---
  const [description, setDescription] = useState(entry.description)
  const [assign, setAssign] = useState<Assignment>({ project_id: entry.project_id ?? null, task_id: entry.task_id ?? null, tag_ids: entry.tag_ids })
  const saved = useRef({ description: entry.description, assign: JSON.stringify({ p: entry.project_id ?? null, t: entry.task_id ?? null, g: entry.tag_ids }) })
  const [pendingSave, setPendingSave] = useState(false)

  const flush = (desc = description, a = assign) => {
    const id = entry.id
    const patch: Parameters<typeof updateEntry>[1] = {}
    if (desc.trim() !== saved.current.description) patch.description = desc.trim()
    const aKey = JSON.stringify({ p: a.project_id, t: a.task_id, g: a.tag_ids })
    if (aKey !== saved.current.assign) Object.assign(patch, a)
    if (!Object.keys(patch).length) {
      setPendingSave(false)
      return
    }
    saved.current = { description: desc.trim(), assign: aKey }
    // Offline or still on a queued tmp-* ID: the store keeps it in the outbox and
    // replays it with the server ID, even after this sheet is gone.
    setPendingSave(id.startsWith('tmp-'))
    updateEntry(id, patch).catch(() => {
      /* reported by the store; the refetch restores the server copy */
    })
  }

  // Description: debounced. Assignment: immediate.
  useEffect(() => {
    const h = setTimeout(() => flush(), 700)
    return () => clearTimeout(h)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [description])
  // The queued start got its server ID: the queued edits went with it.
  useEffect(() => {
    if (!tmp) setPendingSave(false)
  }, [tmp])
  // Closing the sheet saves what was typed (closing never stops the timer).
  const latest = useRef(flush)
  latest.current = flush
  useEffect(() => () => latest.current(), [])

  // The assignment saves at once and takes the description with it: read the text as it is
  // now, not as it was when the handler was created (a chosen @token was just removed).
  const descNow = useRef(description)
  const m = useMentions({
    value: description,
    onChange: (text) => {
      descNow.current = text
      setDescription(text)
    },
    assign,
    onAssign: (a) => {
      setAssign(a)
      flush(descNow.current, a)
    },
    onSubmit: () => flush(),
  })

  // --- Ajustar duración ---
  const [adjust, setAdjust] = useState(false)
  const startMs = Date.parse(entry.start_time)
  const endMs = effectiveEnd(entry, now)
  const elapsed = elapsedMs(entry, now)
  const firstSeg = entry.segments[0]
  const firstSegEnd = firstSeg ? segEnd(firstSeg, now) : endMs

  // Make sure the previous day is loaded before looking for the last end.
  useEffect(() => {
    if (!adjust) return
    void loadEntries(startMs - 36 * HOUR, startMs + MINUTE)
  }, [adjust, startMs])

  const pool = useMemo(() => [...Object.values(app.entries), ...app.timers], [app.entries, app.timers])
  const candidate = adjust ? lastEndCandidate(entry, pool) : null
  const candEnd = candidate?.end_time ? Date.parse(candidate.end_time) : null
  const candReason = !candidate
    ? 'No hay registros terminados antes de este inicio.'
    : candEnd === startMs
      ? 'Ya empieza justo al terminar el anterior.'
      : candEnd != null && candEnd >= firstSegEnd
        ? 'Ese fin queda después del primer tramo.'
        : null
  const overlaps = useMemo(() => {
    if (candEnd == null) return [] as TimeEntry[]
    return pool.filter((e) => e.id !== entry.id && e.id !== candidate?.id && e.kind === 'logged' && !e.deleted_at && Date.parse(e.start_time) < startMs && effectiveEnd(e, now) > candEnd)
  }, [pool, candEnd, candidate?.id, entry.id, startMs, now])

  const applyLastEnd = async () => {
    if (candEnd == null || candReason || tmp) return
    await updateEntry(entry.id, { start_time: new Date(candEnd).toISOString() })
    haptic.confirm()
  }

  // Round end: proposal frozen on first tap, confirmed by a second explicit tap.
  const step = Number(readPref<'5' | '15'>('time-snap', ['5', '15'], '5'))
  const lastSegStart = entry.segments.length ? Date.parse(entry.segments[entry.segments.length - 1].started_at) : startMs
  const proposalLive = floorToStep(endMs, step, tz)
  // A paused timer always ends at its last pause (the server would refuse another end).
  const roundReason = !running
    ? 'Disponible solo mientras está en marcha.'
    : proposalLive <= lastSegStart
      ? 'Redondear cruzaría el comienzo del último tramo.'
      : proposalLive > Date.now()
        ? 'No se puede detener en el futuro.'
        : null
  const [frozen, setFrozen] = useState<number | null>(null)
  useEffect(() => setFrozen(null), [entry.state])

  const doStop = (at?: number) => stopActive(entry.id, at, onStopped)

  // Start edit through the shared dial (end follows the clock while active).
  const [startDraft, setStartDraft] = useState(toLocalInput(startMs, tz))
  useEffect(() => setStartDraft(toLocalInput(startMs, tz)), [startMs, tz])
  const startEdited = startDraft !== toLocalInput(startMs, tz)
  const startDraftMs = fromLocalInput(startDraft, tz)
  const startInvalid = !(startDraftMs < firstSegEnd) || startDraftMs > Date.now()

  const when = (t: number) => {
    const key = dayKey(t, tz)
    const today = dayKey(Date.now(), tz)
    return `${key === today ? '' : `${fmtWeekdayShort(key)} ${fmtDayMonth(key)}, `}${fmtTime(t, tz, tf)}`
  }
  const delta = (a: number, b: number) => {
    const d = b - a
    const s = fmtDuration(Math.abs(d))
    return d === 0 ? '0 min' : `${d < 0 ? '−' : '+'}${s}`
  }

  return (
    // Edits save as they happen (closing keeps the timer), so the sheet never guards a draft.
    <div className="cw-active" data-state={entry.state} data-dirty="false">
      <div className="cw-active__top">
        <span className="state-pill" data-state={entry.state}>
          {running ? <span className="live-dot" aria-hidden="true" /> : <span className="pause-bars" aria-hidden="true" />}
          {running ? 'En marcha' : 'En pausa'}
        </span>
        {(entry._pending || pendingSave) && <span className="pending-badge">{tmp ? 'Se guardará al sincronizar' : 'Pendiente'}</span>}
        <ActiveIdentity lk={lk} quickId={entry.quick_activity_id} projectId={assign.project_id} />
      </div>
      <p className="cw-timer cw-active__clock" aria-label={`Transcurrido ${fmtDuration(elapsed)}`}>
        {fmtClock(elapsed)}
      </p>

      <label className="cw-active__desc">
        <span className="field-label">Descripción</span>
        <input {...m.inputProps} className="input input--lg" placeholder="Sin descripción · @ proyecto · # etiquetas" />
      </label>
      {m.listbox}
      <div className="cw-active__assign">
        {m.chips}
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
          <button type="button" className="cw-chip cw-xc__tool" onClick={() => (closeActiveTimer(), openEditor({ entryId: entry.id }))}>
            <Icon name="notes" size={18} />
            Notas y adjuntos
          </button>
        </div>
      </div>
      {m.status}

      <section className="cw-active__adjust">
        <button
          type="button"
          className="cw-active__disclosure"
          aria-expanded={adjust}
          aria-controls={`${uid}-adjust`}
          onClick={() => {
            setAdjust((x) => !x)
            haptic.light()
          }}
        >
          <Icon name="more_time" size={20} />
          <span>Ajustar duración</span>
          <Icon name={adjust ? 'expand_less' : 'expand_more'} size={20} className="cw-active__chev" />
        </button>
        <div id={`${uid}-adjust`} className="cw-active__adjust-body" hidden={!adjust}>
          {adjust && (
            <>
              <dl className="cw-active__range">
                <div>
                  <dt>Inicio</dt>
                  <dd className="cw-timer">{when(startMs)}</dd>
                </div>
                <div>
                  <dt>{running ? 'Fin (ahora)' : 'Último fin'}</dt>
                  <dd className="cw-timer">{when(endMs)}</dd>
                </div>
              </dl>

              <div className="cw-active__shortcut">
                <button type="button" className="cw-button" data-tone="tonal" disabled={!!candReason || tmp} onClick={() => void applyLastEnd()} aria-describedby={`${uid}-last`}>
                  <Icon name="vertical_align_top" size={20} /> Ajustar al último fin
                </button>
                <p id={`${uid}-last`} className="cw-active__note">
                  {tmp
                    ? 'Disponible cuando el temporizador se sincronice.'
                    : candReason ??
                      `Inicio ${when(startMs)} → ${when(candEnd!)} (${delta(startMs, candEnd!)}), tras «${candidate!.description || 'Sin descripción'}».`}
                </p>
                {!candReason && overlaps.length > 0 && (
                  <p className="cw-active__warn" role="note">
                    <Icon name="warning" size={18} /> Se solapará con «{overlaps[0].description || 'Sin descripción'}»
                    {overlaps.length > 1 ? ` y ${overlaps.length - 1} más` : ''}. No se recorta nada.
                  </p>
                )}
              </div>

              <div className="cw-active__shortcut">
                {frozen == null ? (
                  <button
                    type="button"
                    className="cw-button"
                    data-tone="tonal"
                    disabled={!!roundReason}
                    aria-disabled={!!roundReason}
                    aria-describedby={`${uid}-round`}
                    onClick={() => {
                      setFrozen(proposalLive)
                      haptic.light()
                    }}
                  >
                    <Icon name="timer_off" size={20} /> Redondear fin
                  </button>
                ) : (
                  <span className="cw-active__confirm">
                    <button type="button" className="cw-button" disabled={!running || app.busy[`stop:${entry.id}`]} onClick={() => void doStop(frozen)}>
                      <Icon name="stop" filled size={20} /> Detener a las {fmtTime(frozen, tz, tf)}
                    </button>
                    <button type="button" className="text-btn" onClick={() => setFrozen(null)}>
                      Cancelar
                    </button>
                  </span>
                )}
                <p id={`${uid}-round`} className="cw-active__note">
                  {roundReason ??
                    (frozen != null
                      ? `Se registrará hasta ${when(frozen)} (${delta(endMs, frozen)}). Puedes deshacerlo.`
                      : `Propuesta: ${fmtTime(proposalLive, tz, tf)}, múltiplo de ${step} min anterior a ${fmtTime(endMs, tz, tf)}.`)}
                </p>
              </div>

              <TimeRangeField
                start={startDraft}
                end={toLocalInput(now, tz)}
                tz={tz}
                kind="logged"
                active
                timeFormat={tf}
                label="Inicio del temporizador"
                onChange={({ start }) => setStartDraft(start)}
              />
              {startEdited && (
                <div className="cw-active__confirm">
                  <button
                    type="button"
                    className="cw-button"
                    disabled={startInvalid || tmp}
                    onClick={async () => {
                      await updateEntry(entry.id, { start_time: new Date(startDraftMs).toISOString() })
                      haptic.confirm()
                    }}
                  >
                    <Icon name="save" size={20} /> Guardar inicio {fmtTime(startDraftMs, tz, tf)}
                  </button>
                  <button type="button" className="text-btn" onClick={() => setStartDraft(toLocalInput(startMs, tz))}>
                    Restablecer
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </section>

    </div>
  )
}

/**
 * Stop now or at an exact instant; the store offers Undo. The stop is confirmed
 * (or queued offline) before the confirmation haptic, the focus intention is
 * dropped and the sheet closes; a refusal keeps the sheet open with the reason.
 */
async function stopActive(id: string, at: number | undefined, onStopped: (v: boolean) => void): Promise<boolean> {
  // Mark first: the optimistic stop must not be mistaken for a stop on another device.
  onStopped(true)
  try {
    await stopTimer(id, at != null ? new Date(at).toISOString() : undefined)
  } catch (e) {
    onStopped(false)
    haptic.error()
    showSnack(`No se pudo detener: ${errorMessage(e)}`, { tone: 'error' })
    return false
  }
  haptic.confirm()
  clearFocusIntention(id)
  closeActiveTimer()
  return true
}

/** Stable footer: Pausar/Reanudar + Detener, and a separate Descartar with confirmation. */
function ActiveFooter({ entry, onStopped }: { entry: TimeEntry; onStopped: (v: boolean) => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const uid = useId()
  const running = entry.state === 'running'
  const now = useNow(1000, running)
  const elapsed = elapsedMs(entry, now)
  const name = entry.description || lk.quick(entry.quick_activity_id)?.name || 'Sin descripción'
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const doStop = () => stopActive(entry.id, undefined, onStopped)
  return (
    <div className="cw-active__footwrap">
        {confirmDiscard ? (
        <div className="cw-active__discard" role="alertdialog" aria-labelledby={`${uid}-discard`}>
          <p id={`${uid}-discard`}>
            ¿Descartar «{name}» ({fmtClock(elapsed)})? Se eliminará el registro; podrás deshacerlo.
          </p>
          <span className="cw-active__confirm">
            <button type="button" className="text-btn" autoFocus onClick={() => setConfirmDiscard(false)}>
              Conservar
            </button>
            <button
              type="button"
              className="cw-button btn-danger"
              onClick={() => {
                onStopped(true)
                clearFocusIntention(entry.id)
                haptic.error()
                closeActiveTimer()
                void deleteEntry(entry.id)
              }}
            >
              <Icon name="delete" size={20} /> Descartar
            </button>
          </span>
        </div>
      ) : null}

      <div className="cw-active__foot">
        {running ? (
          <button
            type="button"
            className="cw-button cw-active__toggle"
            data-state="running"
            disabled={app.busy[`pause:${entry.id}`]}
            onClick={() => {
              haptic.light()
              void pauseTimer(entry.id)
            }}
          >
            <Icon name="pause" filled size={22} /> Pausar
          </button>
        ) : (
          <button
            type="button"
            className="cw-button cw-active__toggle"
            data-state="paused"
            disabled={app.busy[`resume:${entry.id}`]}
            onClick={() => {
              haptic.confirm()
              void resumeTimer(entry.id)
            }}
          >
            <Icon name="resume" filled size={22} /> Reanudar
          </button>
        )}
        <button type="button" className="cw-button cw-active__stop" disabled={app.busy[`stop:${entry.id}`]} onClick={() => void doStop()}>
          <Icon name="stop" filled size={22} /> Detener
        </button>
        <button
          type="button"
          className="text-btn text-btn--danger cw-active__discard-btn"
          aria-expanded={confirmDiscard}
          onClick={() => {
            setConfirmDiscard(true)
            haptic.warning()
          }}
        >
          <Icon name="delete" size={18} /> Descartar
        </button>
      </div>
    </div>
  )
}
