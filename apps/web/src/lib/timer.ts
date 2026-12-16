// Client mirror of the multi-segment timer state machine (tracker-core models.rs).
// Elapsed time is always derived from server timestamps, never from a ticking
// counter, so reload, sleep and clock wake-ups never drift.
import type { PomodoroPhase, PomodoroSession, TimeEntry, TimerSegment } from './types'

export function segEnd(seg: TimerSegment, now: number): number {
  return seg.ended_at ? Date.parse(seg.ended_at) : now
}

export function elapsedMs(e: TimeEntry, now = Date.now()): number {
  if (!e.segments?.length) {
    const start = Date.parse(e.start_time)
    const end = e.end_time ? Date.parse(e.end_time) : now
    return Math.max(0, end - start)
  }
  let total = 0
  for (const s of e.segments) total += Math.max(0, segEnd(s, now) - Date.parse(s.started_at))
  return total
}

export const isActive = (e: TimeEntry) => e.state !== 'completed' && !e.deleted_at

export function entryEnd(e: TimeEntry, now = Date.now()): number {
  if (e.end_time) return Date.parse(e.end_time)
  const last = e.segments[e.segments.length - 1]
  return last ? segEnd(last, now) : now
}

export function localPause(e: TimeEntry, nowIso: string): TimeEntry {
  if (e.state !== 'running') return e
  const segments = e.segments.map((s, i) => (i === e.segments.length - 1 && !s.ended_at ? { ...s, ended_at: nowIso } : s))
  return { ...e, state: 'paused', segments, updated_at: nowIso }
}

export function localResume(e: TimeEntry, nowIso: string): TimeEntry {
  if (e.state !== 'paused') return e
  return { ...e, state: 'running', segments: [...e.segments, { started_at: nowIso, ended_at: null }], updated_at: nowIso }
}

/**
 * Stops a running or paused timer. A running timer ends at `at` (default
 * `nowIso`), clamped like the server (`clamp_action_time`): never before the
 * open segment starts, never after `nowIso`. A paused timer ends at its last pause.
 */
export function localStop(e: TimeEntry, nowIso: string, at?: string): TimeEntry {
  if (e.state === 'completed') return e
  const end = at ? new Date(clampActionMs(e, Date.parse(at), Date.parse(nowIso))).toISOString() : nowIso
  const segments = e.segments.map((s) => (s.ended_at ? s : { ...s, ended_at: end }))
  const last = segments[segments.length - 1]?.ended_at ?? end
  return { ...e, state: 'completed', segments, end_time: last, updated_at: nowIso }
}

/** Earliest instant an action on `e` may use: the latest segment boundary. */
export function actionFloorMs(e: TimeEntry): number {
  const last = e.segments[e.segments.length - 1]
  return last ? Date.parse(last.ended_at ?? last.started_at) : Date.parse(e.start_time)
}

/** Server `TimeEntry::clamp_action_time`: at most `now`, at least the latest boundary. */
export function clampActionMs(e: TimeEntry, atMs: number, nowMs: number): number {
  return Math.max(actionFloorMs(e), Math.min(atMs, nowMs))
}

/** Clock skew tolerated before an explicit stop time counts as "in the future". */
export const STOP_AT_FUTURE_SKEW_MS = 1000

/**
 * Why `at` (ISO UTC) cannot be the stop time of `e`, or `null` when it can.
 * Rejects invalid instants, the future, and times at or before the start of
 * the open segment (a zero or negative last segment). A paused timer always
 * ends at its last pause: an earlier `at` is rejected (correct the end after
 * stopping instead).
 */
export function stopAtError(e: TimeEntry, at: string, now = Date.now()): string | null {
  const t = Date.parse(at)
  if (Number.isNaN(t)) return 'La hora de fin no es válida.'
  if (e.state === 'completed') return 'El registro ya está detenido.'
  if (t > now + STOP_AT_FUTURE_SKEW_MS) return 'La hora de fin no puede estar en el futuro.'
  const last = e.segments[e.segments.length - 1]
  if (!last) return null
  if (e.state === 'running') {
    if (t <= Date.parse(last.started_at)) return 'La hora de fin debe ser posterior al comienzo del tramo en curso.'
    return null
  }
  if (last.ended_at && t < Date.parse(last.ended_at)) return 'En pausa se detiene en la última pausa; corrige el fin después de detener.'
  return null
}

/**
 * Why «Dividir aquí» cannot split `e` at `at` (same rules as
 * `POST /entries/:id/split`), or `null` when it can: completed, not deleted,
 * and `at` strictly inside the entry.
 */
export function splitAtError(e: TimeEntry, at: string): string | null {
  const t = Date.parse(at)
  if (Number.isNaN(t)) return 'La hora de división no es válida.'
  if (e.state !== 'completed') return 'Detén el temporizador antes de dividirlo.'
  if (e.deleted_at) return 'El registro está en la papelera.'
  const first = e.segments[0]
  const last = e.segments[e.segments.length - 1]
  if (!first || !last?.ended_at) return 'El registro no tiene tramos cerrados.'
  if (t <= Date.parse(first.started_at) || t >= Date.parse(last.ended_at))
    return 'Elige una hora entre el inicio y el fin del registro.'
  return null
}

/**
 * Splits the segments of a completed entry at `at`: a segment containing `at`
 * is cut in two; pauses on either side are kept. Mirrors `TimeEntry::split_at`.
 * Returns `null` when {@link splitAtError} refuses.
 */
export function splitSegments(e: TimeEntry, at: string): { before: TimerSegment[]; after: TimerSegment[] } | null {
  if (splitAtError(e, at)) return null
  const t = Date.parse(at)
  const iso = new Date(t).toISOString()
  const before: TimerSegment[] = []
  const after: TimerSegment[] = []
  for (const seg of e.segments) {
    const s = Date.parse(seg.started_at)
    const end = seg.ended_at ? Date.parse(seg.ended_at) : s
    if (end <= t) before.push(seg)
    else if (s >= t) after.push(seg)
    else {
      before.push({ started_at: seg.started_at, ended_at: iso })
      after.push({ started_at: iso, ended_at: seg.ended_at ?? iso })
    }
  }
  return { before, after }
}

/** Worked time (pauses excluded) of each half, for the «Dividir aquí» preview. */
export function previewSplit(e: TimeEntry, at: string): { firstMs: number; secondMs: number } | null {
  const parts = splitSegments(e, at)
  if (!parts) return null
  const sum = (segs: TimerSegment[]) => segs.reduce((acc, s) => acc + Math.max(0, Date.parse(s.ended_at ?? s.started_at) - Date.parse(s.started_at)), 0)
  return { firstMs: sum(parts.before), secondMs: sum(parts.after) }
}

export interface TimePatch {
  start_time?: string
  end_time?: string | null
}

/** Tolerated skew for "start now" edits of active timers (server `FUTURE_START_SKEW_SECS`). */
const FUTURE_START_SKEW_MS = 60_000

/**
 * Applies start/end edits exactly like `PATCH /entries/:id` on the server:
 * the start moves only the first segment's start and the end only the last
 * segment's end, so pauses in between are preserved (never summed or
 * collapsed). A single-segment completed entry with both bounds is replaced.
 * Returns `null` when the server would reject the change.
 */
export function applyTimePatch(e: TimeEntry, patch: TimePatch, now = Date.now()): TimeEntry | null {
  const start = patch.start_time || undefined
  const end = patch.end_time || undefined
  if (!start && !end) return e
  let segments: TimerSegment[] = e.segments.length
    ? e.segments.map((g) => ({ ...g }))
    : [{ started_at: e.start_time, ended_at: e.end_time ?? null }]
  const completed = e.state === 'completed'
  if (completed && start && end && segments.length === 1) {
    if (Date.parse(end) <= Date.parse(start)) return null
    segments = [{ started_at: start, ended_at: end }]
  } else {
    if (end) {
      if (!completed) return null
      const last = segments[segments.length - 1]
      if (Date.parse(end) <= Date.parse(last.started_at)) return null
      last.ended_at = end
    }
    if (start) {
      let s = start
      if (!completed) {
        if (Date.parse(s) > now + FUTURE_START_SKEW_MS) return null
        if (Date.parse(s) > now) s = new Date(now).toISOString()
      }
      const first = segments[0]
      if (first.ended_at && Date.parse(s) >= Date.parse(first.ended_at)) return null
      first.started_at = s
    }
  }
  return {
    ...e,
    segments,
    start_time: segments[0].started_at,
    end_time: completed ? segments[segments.length - 1].ended_at : null,
  }
}

/** Union length of a list of [start, end) intervals. */
export function unionMs(intervals: Array<[number, number]>): number {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  let total = 0
  let curS = -Infinity
  let curE = -Infinity
  for (const [s, e] of sorted) {
    if (s > curE) {
      if (curE > curS) total += curE - curS
      curS = s
      curE = e
    } else if (e > curE) curE = e
  }
  if (curE > curS) total += curE - curS
  return total
}

export function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  const out: Array<[number, number]> = []
  for (const iv of sorted) {
    const last = out[out.length - 1]
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1])
    else out.push([iv[0], iv[1]])
  }
  return out
}

export function segmentIntervals(e: TimeEntry, now = Date.now()): Array<[number, number]> {
  if (!e.segments?.length) return [[Date.parse(e.start_time), entryEnd(e, now)]]
  return e.segments.map((s) => [Date.parse(s.started_at), segEnd(s, now)] as [number, number])
}

// ---------------------------------------------------------------------------
// Pomodoro (mirror of tracker-core `PomodoroSession`; see types.ts)
// ---------------------------------------------------------------------------

export const DEFAULT_POMODORO_CYCLES = 4

const ceilSecs = (ms: number) => Math.ceil(Math.max(0, ms) / 1000)
const iso = (ms: number) => new Date(ms).toISOString()

/** A focus block just completed: its break can start (or be skipped). */
export const pomodoroBreakReady = (s: PomodoroSession): boolean => s.phase === 'idle' && s.remaining_seconds === 0

/**
 * The break that follows the current focus block — or, once break ready, the
 * one offered now. Long after the last block of the set.
 */
export function pomodoroBreakPhase(s: PomodoroSession): 'short_break' | 'long_break' {
  if (pomodoroBreakReady(s)) return s.cycle_index <= 1 ? 'long_break' : 'short_break'
  return s.cycle_index >= s.cycles_per_long_break ? 'long_break' : 'short_break'
}

/** Seconds of the given phase (focus or a break). */
export function pomodoroPhaseSeconds(s: PomodoroSession, phase: PomodoroPhase = s.phase): number {
  if (phase === 'short_break') return s.short_seconds
  if (phase === 'long_break') return s.long_seconds
  return s.focus_seconds
}

/** Start of the open segment of the running timer, ms. */
function runningSinceMs(e: TimeEntry): number | null {
  if (e.state !== 'running') return null
  const last = e.segments[e.segments.length - 1]
  return last && !last.ended_at ? Date.parse(last.started_at) : null
}

/** Worked time in closed segments only. */
function accumulatedMs(e: TimeEntry): number {
  let total = 0
  for (const g of e.segments) if (g.ended_at) total += Math.max(0, Date.parse(g.ended_at) - Date.parse(g.started_at))
  return total
}

/** When a running focus entry reaches `focus_seconds` of worked time (ms), or null. */
export function pomodoroFocusDueMs(s: PomodoroSession, e: TimeEntry): number | null {
  const since = runningSinceMs(e)
  return since == null ? null : since + s.focus_seconds * 1000 - accumulatedMs(e)
}

/**
 * Time left in the current phase. During focus it is derived from the linked
 * entry's segments (`max(0, focus − elapsed)`), so reloads, sleep and pauses
 * never drift; breaks use `due_at`. Idle: `remaining_seconds` (0 = break ready).
 */
export function pomodoroRemainingMs(s: PomodoroSession, entry?: TimeEntry | null, now = Date.now()): number {
  if (s.phase === 'focus') {
    if (entry && entry.id === s.entry_id) return Math.max(0, s.focus_seconds * 1000 - elapsedMs(entry, now))
    if (s.due_at && !s.paused) return Math.max(0, Date.parse(s.due_at) - now)
    return Math.max(0, s.remaining_seconds * 1000)
  }
  if (s.phase === 'short_break' || s.phase === 'long_break') {
    if (s.due_at && !s.paused) return Math.max(0, Date.parse(s.due_at) - now)
    return Math.max(0, s.remaining_seconds * 1000)
  }
  return Math.max(0, s.remaining_seconds * 1000)
}

/** Completed fraction of the current phase, 0..1 (for the ring). Idle → 0, or 1 when break ready. */
export function pomodoroProgress(s: PomodoroSession, entry?: TimeEntry | null, now = Date.now()): number {
  if (s.phase === 'idle') return pomodoroBreakReady(s) ? 1 : 0
  const total = pomodoroPhaseSeconds(s) * 1000
  if (total <= 0) return 0
  return Math.min(1, Math.max(0, 1 - pomodoroRemainingMs(s, entry, now) / total))
}

function touch(s: PomodoroSession, nowMs: number, patch: Partial<PomodoroSession>): PomodoroSession {
  return { ...s, ...patch, version: s.version + 1, updated_at: iso(nowMs) }
}

/** Focus reached its target: the cycle advances once and the break is ready. */
export function pomodoroCompleteFocus(s: PomodoroSession, nowMs = Date.now()): PomodoroSession {
  const cycle_index = s.cycle_index >= s.cycles_per_long_break ? 1 : s.cycle_index + 1
  return touch(s, nowMs, { cycle_index, phase: 'idle', due_at: null, paused: false, remaining_seconds: 0 })
}

/** Ready for the next focus, cycle untouched (early stop, discard, break over, skip). */
export function pomodoroSettleIdle(s: PomodoroSession, nowMs = Date.now()): PomodoroSession {
  return touch(s, nowMs, { phase: 'idle', due_at: null, paused: false, remaining_seconds: s.focus_seconds })
}

/**
 * Mirrors the linked focus entry after any change to it (server
 * `PomodoroSession::sync_with_entry`). Returns the same object when nothing changed.
 */
export function pomodoroSyncEntry(s: PomodoroSession, e: TimeEntry, now = Date.now()): PomodoroSession {
  if (s.phase !== 'focus' || s.entry_id !== e.id) return s
  if (e.deleted_at) return pomodoroSettleIdle(s, now)
  const focusMs = s.focus_seconds * 1000
  const worked = elapsedMs(e, now)
  if (e.state === 'completed') return worked >= focusMs ? pomodoroCompleteFocus(s, now) : pomodoroSettleIdle(s, now)
  const remaining_seconds = ceilSecs(focusMs - worked)
  if (e.state === 'paused') {
    if (s.paused && !s.due_at && s.remaining_seconds === remaining_seconds) return s
    return touch(s, now, { paused: true, due_at: null, remaining_seconds })
  }
  const dueMs = pomodoroFocusDueMs(s, e)
  const due_at = dueMs == null ? null : iso(dueMs)
  if (!s.paused && s.due_at != null && due_at != null && Date.parse(s.due_at) === dueMs) return s
  return touch(s, now, { paused: false, due_at, remaining_seconds })
}

/** Starts the break offered after a completed focus block; `null` when none is ready. */
export function pomodoroStartBreak(s: PomodoroSession, nowMs = Date.now()): PomodoroSession | null {
  if (s.phase === 'short_break' || s.phase === 'long_break') return s
  if (!pomodoroBreakReady(s)) return null
  const phase = pomodoroBreakPhase(s)
  const secs = pomodoroPhaseSeconds(s, phase)
  return touch(s, nowMs, { phase, paused: false, remaining_seconds: secs, due_at: iso(nowMs + secs * 1000) })
}

/** Skips the pending or running break; `null` while a focus block runs. */
export function pomodoroSkipBreak(s: PomodoroSession, nowMs = Date.now()): PomodoroSession | null {
  if (s.phase === 'focus') return null
  if (s.phase === 'idle' && !pomodoroBreakReady(s)) return s
  return pomodoroSettleIdle(s, nowMs)
}

/** Back to block 1 (the caller stops a running focus entry, keeping its real time). */
export function pomodoroReset(s: PomodoroSession, nowMs = Date.now()): PomodoroSession {
  if (s.phase === 'idle' && s.cycle_index === 1 && s.remaining_seconds === s.focus_seconds) return s
  return touch(s, nowMs, { cycle_index: 1, phase: 'idle', due_at: null, paused: false, remaining_seconds: s.focus_seconds })
}

/**
 * Resolves a due session (server sweep): a due focus block stops **its own**
 * entry at the due instant and advances the cycle once; a due break returns to
 * idle. Returns `null` when nothing is due; `entry` is the stopped entry, if any.
 */
export function pomodoroResolveDue(
  s: PomodoroSession,
  entry: TimeEntry | null | undefined,
  now = Date.now(),
): { session: PomodoroSession; entry: TimeEntry | null } | null {
  if (s.phase === 'idle' || s.paused || !s.due_at || Date.parse(s.due_at) > now) return null
  if (s.phase !== 'focus') return { session: pomodoroSettleIdle(s, now), entry: null }
  if (!entry || entry.id !== s.entry_id || entry.deleted_at || entry.state !== 'running') {
    const synced = entry && entry.id === s.entry_id ? pomodoroSyncEntry(s, entry, now) : s
    return { session: synced === s ? pomodoroSettleIdle(s, now) : synced, entry: null }
  }
  const dueMs = pomodoroFocusDueMs(s, entry) ?? now
  if (dueMs > now) return { session: pomodoroSyncEntry(s, entry, now), entry: null }
  const nowIso = iso(now)
  const stopped = localStop(entry, nowIso, iso(dueMs))
  return { session: pomodoroCompleteFocus(s, now), entry: { ...stopped, updated_at: nowIso } }
}
