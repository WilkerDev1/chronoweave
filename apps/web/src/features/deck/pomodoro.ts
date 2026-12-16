// Guided Pomodoro cycle: presets, view derivation and the device-only fallback.
// Pure (no React, no store) so `node --test` runs it directly.
//
// Session model is Front D's (lib/types.ts, helpers in lib/timer.ts):
//  * `cycle_index` is 1-based: the block running now (or next) inside its set;
//  * a completed focus advances it once and leaves `idle` with
//    `remaining_seconds === 0` = break ready (long when it wrapped to 1);
//  * early stop / discard → `idle` with `remaining_seconds = focus_seconds`;
//  * breaks run until `due_at`, then `idle`. Breaks are never logged.
// Focus remaining is always `max(0, target − elapsedMs(entry))` from segments.

import {
  elapsedMs,
  pomodoroBreakPhase,
  pomodoroBreakReady,
  pomodoroCompleteFocus,
  pomodoroSettleIdle,
  pomodoroStartBreak,
} from '../../lib/timer'
import type { PomodoroPhase, PomodoroSession, TimeEntry } from '../../lib/types'

export type { PomodoroPhase }
/** The store's session type (kept as an alias for the fallback helpers). */
export type PomodoroSessionLike = PomodoroSession

export interface PomodoroConfig {
  focus_seconds: number
  short_seconds: number
  long_seconds: number
  cycles_per_long_break: number
}

export interface PomodoroPreset {
  id: '25-5' | '50-10' | '45-15'
  label: string
  focus: number
  short: number
  long: number
}

/** Minutes. Long break defaults to 20 min every four blocks (spec §2). */
export const PRESETS: readonly PomodoroPreset[] = [
  { id: '25-5', label: '25/5', focus: 25, short: 5, long: 20 },
  { id: '50-10', label: '50/10', focus: 50, short: 10, long: 20 },
  { id: '45-15', label: '45/15', focus: 45, short: 15, long: 20 },
]

export const DEFAULT_CYCLES = 4
export const MAX_MINUTES = 600
/** Blocks per long break the server accepts. */
export const MAX_CYCLES = 12

export function presetConfig(p: Pick<PomodoroPreset, 'focus' | 'short' | 'long'>, cycles = DEFAULT_CYCLES): PomodoroConfig {
  return { focus_seconds: p.focus * 60, short_seconds: p.short * 60, long_seconds: p.long * 60, cycles_per_long_break: cycles }
}

/** Positive whole minutes (1…600) from user input, or null. "25", " 25 " ok; "2.5", "0", "-1", "25m" rejected. */
export function parseMinutes(raw: string | number): number | null {
  const s = String(raw).trim()
  if (!/^\d{1,3}$/.test(s)) return null
  const n = Number(s)
  return n >= 1 && n <= MAX_MINUTES ? n : null
}

/** Whole blocks (1…12) before the long break, or null. */
export function parseCycles(raw: string | number): number | null {
  const n = parseMinutes(raw)
  return n != null && n <= MAX_CYCLES ? n : null
}

export interface CustomInput {
  focus: string | number
  short: string | number
  long: string | number
  /** Blocks per long break; the default (4) when omitted. */
  cycles?: string | number
}

/** Validates «Personalizar». Returns the config or field-level Spanish messages. */
export function validateCustom(input: CustomInput): { ok: true; config: PomodoroConfig } | { ok: false; errors: Partial<Record<keyof CustomInput, string>> } {
  const errors: Partial<Record<keyof CustomInput, string>> = {}
  const focus = parseMinutes(input.focus)
  const short = parseMinutes(input.short)
  const long = parseMinutes(input.long)
  const msg = `Usa minutos enteros entre 1 y ${MAX_MINUTES}.`
  if (focus == null) errors.focus = msg
  if (short == null) errors.short = msg
  if (long == null) errors.long = msg
  const cycles = input.cycles === undefined ? DEFAULT_CYCLES : parseCycles(input.cycles)
  if (cycles == null) errors.cycles = `Usa un número entero entre 1 y ${MAX_CYCLES}.`
  if (focus == null || short == null || long == null || cycles == null) return { ok: false, errors }
  return { ok: true, config: presetConfig({ focus, short, long }, cycles) }
}

/** A persisted config, or 25/5 when any field is missing or out of range (older or damaged data). */
export function normalizeConfig(raw: unknown): PomodoroConfig {
  const c = (raw ?? {}) as Partial<PomodoroConfig>
  const minutes = (v: unknown) => (typeof v === 'number' ? v / 60 : '')
  const r = validateCustom({ focus: minutes(c.focus_seconds), short: minutes(c.short_seconds), long: minutes(c.long_seconds), cycles: c.cycles_per_long_break ?? DEFAULT_CYCLES })
  return r.ok ? r.config : presetConfig(PRESETS[0])
}

/** «25/5»: focus / short break in minutes. */
export function configLabel(c: Pick<PomodoroConfig, 'focus_seconds' | 'short_seconds'>): string {
  return `${Math.round(c.focus_seconds / 60)}/${Math.round(c.short_seconds / 60)}`
}

/** Next value of a − / + stepper: the neighbouring multiple of `step`, inside 1…max. */
export function stepValue(value: number, dir: 1 | -1, step: number, max: number): number {
  const next = dir > 0 ? (Math.floor(value / step) + 1) * step : (Math.ceil(value / step) - 1) * step
  return Math.min(max, Math.max(1, next))
}

/** Title to save: trimmed, without an abandoned «@» or «#» trigger at the end. */
export function cleanTitle(raw: string): string {
  return raw.replace(/(^|\s)[@#]\s*$/, '').trim()
}

/** Which preset (if any) a config equals. */
export function presetIdOf(c: Pick<PomodoroConfig, 'focus_seconds' | 'short_seconds' | 'long_seconds'>): PomodoroPreset['id'] | 'custom' {
  const hit = PRESETS.find((p) => p.focus * 60 === c.focus_seconds && p.short * 60 === c.short_seconds && p.long * 60 === c.long_seconds)
  return hit ? hit.id : 'custom'
}

/**
 * Next duration of the dial's phase pill: the presets in order, then the user's own
 * durations (when they kept any), and around again. The blocks per long break never change.
 */
export function cycleConfig(current: PomodoroConfig, custom: PomodoroConfig | null): PomodoroConfig {
  const ring = PRESETS.map((p) => presetConfig(p, current.cycles_per_long_break))
  if (custom && presetIdOf(custom) === 'custom') ring.push({ ...custom, cycles_per_long_break: current.cycles_per_long_break })
  const id = presetIdOf(current)
  const at = id === 'custom' ? ring.length - 1 : PRESETS.findIndex((p) => p.id === id)
  return ring[(at + 1) % ring.length]
}

const per = (s: Pick<PomodoroSession, 'cycles_per_long_break'>) => Math.max(1, Math.trunc(s.cycles_per_long_break) || DEFAULT_CYCLES)
const wrap = (n: number, cycles: number) => ((((n - 1) % cycles) + cycles) % cycles) + 1

/** Break that follows block `block` (1-based) of a set of `cycles`: long after the last one. */
export function breakAfter(block: number, cyclesPerLong: number): 'short_break' | 'long_break' {
  const n = Math.max(1, Math.trunc(cyclesPerLong) || DEFAULT_CYCLES)
  return wrap(block, n) === n ? 'long_break' : 'short_break'
}

/**
 * 1-based block worth naming: the running/next focus block, or — once a block
 * completed (break ready or on break) — the block that just finished.
 */
export function blockOrdinal(s: PomodoroSession): number {
  const n = per(s)
  const idx = Math.max(1, Math.trunc(s.cycle_index) || 1)
  const finished = s.phase === 'short_break' || s.phase === 'long_break' || pomodoroBreakReady(s)
  return wrap(finished ? idx - 1 : idx, n)
}

export type PomodoroViewState = 'ready' | 'focus' | 'focus_paused' | 'focus_done' | 'break_offer' | 'break' | 'break_paused' | 'break_done'

export interface PomodoroView {
  state: PomodoroViewState
  /** Phase the ring speaks about (break ready reports the break it offers). */
  phase: PomodoroPhase
  remainingMs: number
  totalMs: number
  /** Remaining share of the ring, 0…1. */
  fraction: number
  ordinal: number
  perLong: number
  /** Break that follows the current/next focus block. */
  nextBreak: 'short_break' | 'long_break'
}

const frac = (remaining: number, total: number) => (total > 0 ? Math.min(1, Math.max(0, remaining / total)) : 0)

/**
 * What the ring shows. `entry` is the linked focus timer when known (it may carry
 * the server ID that replaced a queued `tmp-*`). `config` drives the ready state.
 */
export function pomodoroView(session: PomodoroSession | null, entry: TimeEntry | null | undefined, now: number, config: PomodoroConfig): PomodoroView {
  const perLong = session ? per(session) : Math.max(1, config.cycles_per_long_break)
  const ready = (s: PomodoroSession | null): PomodoroView => {
    // The next block uses the chosen config; like the server, a shorter set clamps the block number.
    const perLong = Math.max(1, config.cycles_per_long_break)
    const ordinal = s ? Math.min(perLong, Math.max(1, s.cycle_index || 1)) : 1
    const total = config.focus_seconds * 1000
    return { state: 'ready', phase: 'idle', remainingMs: total, totalMs: total, fraction: 1, ordinal, perLong, nextBreak: breakAfter(ordinal, perLong) }
  }
  if (!session) return ready(null)
  const s = session

  if (s.phase === 'idle') {
    if (!pomodoroBreakReady(s)) return ready(s)
    const phase = pomodoroBreakPhase(s)
    const total = (phase === 'long_break' ? s.long_seconds : s.short_seconds) * 1000
    return { state: 'break_offer', phase, remainingMs: total, totalMs: total, fraction: 1, ordinal: blockOrdinal(s), perLong, nextBreak: phase }
  }

  if (s.phase === 'focus') {
    const ordinal = blockOrdinal(s)
    const nextBreak = breakAfter(ordinal, perLong)
    const focusMs = s.focus_seconds * 1000
    const mk = (state: PomodoroViewState, remainingMs: number): PomodoroView => ({
      state,
      phase: 'focus',
      remainingMs,
      totalMs: focusMs,
      fraction: frac(remainingMs, focusMs),
      ordinal,
      perLong,
      nextBreak,
    })
    if (entry) {
      const remaining = Math.max(0, focusMs - elapsedMs(entry, now))
      if (remaining <= 0) return mk('focus_done', 0)
      // Stopped early or discarded: real time is kept, the cycle does not advance.
      if (entry.state === 'completed' || entry.deleted_at) return ready(s)
      return mk(entry.state === 'paused' ? 'focus_paused' : 'focus', remaining)
    }
    // Entry not loaded on this device: trust the session.
    if (s.paused || !s.due_at) return mk('focus_paused', Math.max(0, s.remaining_seconds * 1000))
    const remaining = Math.max(0, Date.parse(s.due_at) - now)
    return mk(remaining <= 0 ? 'focus_done' : 'focus', remaining)
  }

  // Breaks.
  const total = (s.phase === 'long_break' ? s.long_seconds : s.short_seconds) * 1000
  const mk = (state: PomodoroViewState, remainingMs: number): PomodoroView => ({
    state,
    phase: s.phase,
    remainingMs,
    totalMs: total,
    fraction: frac(remainingMs, total),
    ordinal: blockOrdinal(s),
    perLong,
    nextBreak: s.phase as 'short_break' | 'long_break',
  })
  if (s.paused || !s.due_at) return mk('break_paused', Math.max(0, s.remaining_seconds * 1000))
  const remaining = Math.max(0, Date.parse(s.due_at) - now)
  return mk(remaining <= 0 ? 'break_done' : 'break', remaining)
}

/** "25:00", "4:59", "1:05:00". Ceil to whole seconds so 0 appears only at the end. */
export function fmtCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const p = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`
}

export const PHASE_LABEL: Record<PomodoroPhase, string> = {
  idle: 'Listo',
  focus: 'Enfoque',
  short_break: 'Descanso corto',
  long_break: 'Descanso largo',
}

/** Ring stroke: dasharray/dashoffset for the remaining fraction of a circle of radius r. */
export function ringDash(r: number, fraction: number): { length: number; offset: number } {
  const length = 2 * Math.PI * r
  const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0))
  return { length, offset: length * (1 - f) }
}

/** Smallest visible arc: the crisp cap at 12 o'clock of a phase that has not advanced yet. */
export const RING_CAP = 0.004

/** Share of the phase already done (what the ring fills): a cap when idle, full at the end. */
export function ringProgress(v: Pick<PomodoroView, 'state' | 'fraction'>): number {
  if (v.state === 'focus_done' || v.state === 'break_done') return 1
  return Math.max(RING_CAP, 1 - v.fraction)
}

/** Ring tone per DESIGN.md: copper while focusing, sage on breaks, ochre while paused. */
export function ringTone(state: PomodoroViewState): 'primary' | 'secondary' | 'tertiary' | 'neutral' {
  if (state === 'focus_paused' || state === 'break_paused') return 'tertiary'
  if (state === 'focus' || state === 'focus_done') return 'primary'
  if (state === 'break' || state === 'break_offer' || state === 'break_done') return 'secondary'
  return 'neutral'
}

// ---------------------------------------------------------------------------
// Device-only fallback (a server without /pomodoro). Same session shape and the
// same transitions as the store (lib/timer helpers); persisted by the caller.
// ---------------------------------------------------------------------------

const iso = (ms: number) => new Date(ms).toISOString()

/** A focus block linked to `entryId`, keeping the block number of `prev`. */
export function localStartFocus(prev: PomodoroSession | null, cfg: PomodoroConfig, entryId: string, now: number, blockId: string): PomodoroSession {
  return {
    id: prev?.id ?? 'local',
    block_id: blockId,
    cycle_index: Math.min(cfg.cycles_per_long_break, Math.max(1, prev?.cycle_index ?? 1)),
    cycles_per_long_break: cfg.cycles_per_long_break,
    phase: 'focus',
    entry_id: entryId,
    focus_seconds: cfg.focus_seconds,
    short_seconds: cfg.short_seconds,
    long_seconds: cfg.long_seconds,
    due_at: iso(now + cfg.focus_seconds * 1000),
    paused: false,
    remaining_seconds: cfg.focus_seconds,
    version: (prev?.version ?? 0) + 1,
    updated_at: iso(now),
  }
}

/** The linked focus entry reached its target: count it once; the break is ready. */
export function localCompleteFocus(s: PomodoroSession, now: number): PomodoroSession {
  return s.phase === 'focus' ? pomodoroCompleteFocus(s, now) : s
}

/** Focus ended before its target (stop or discard): ready again, cycle unchanged. */
export function localAbortFocus(s: PomodoroSession, now: number): PomodoroSession {
  return s.phase === 'focus' ? pomodoroSettleIdle(s, now) : s
}

/** Starts the offered break, or resumes a paused one. */
export function localStartBreak(s: PomodoroSession, now: number): PomodoroSession {
  if ((s.phase === 'short_break' || s.phase === 'long_break') && s.paused) {
    return { ...s, paused: false, due_at: iso(now + s.remaining_seconds * 1000), version: s.version + 1, updated_at: iso(now) }
  }
  return pomodoroStartBreak(s, now) ?? s
}

/** Device-only extra: pause a running break (the remote contract has no break pause). */
export function localPauseBreak(s: PomodoroSession, now: number): PomodoroSession {
  if ((s.phase !== 'short_break' && s.phase !== 'long_break') || !s.due_at || s.paused) return s
  const left = Math.max(0, Math.ceil((Date.parse(s.due_at) - now) / 1000))
  return { ...s, due_at: null, paused: true, remaining_seconds: left, version: s.version + 1, updated_at: iso(now) }
}

/** Skip or finish the break: ready for the next focus block (explicit start required). */
export function localEndBreak(s: PomodoroSession, now: number): PomodoroSession {
  if (s.phase === 'focus') return s
  if (s.phase === 'idle' && !pomodoroBreakReady(s)) return s
  return pomodoroSettleIdle(s, now)
}

/**
 * Whether a view transition deserves the bell: a focus or break phase reached zero.
 * The server may close a phase between two renders, so focus → break offer and
 * break → ready count too; callers suppress the bell right after a manual action
 * (skip, reset, stop), which produces the same transitions.
 */
export function finishedTransition(prev: PomodoroViewState | null, next: PomodoroViewState): boolean {
  if (!prev || prev === next) return false
  const wasFocus = prev === 'focus'
  const wasBreak = prev === 'break'
  return (wasFocus && (next === 'focus_done' || next === 'break_offer')) || (wasBreak && (next === 'break_done' || next === 'ready'))
}

/**
 * Instant at which `entry` accumulated `targetMs` of real (unpaused) time, or null
 * when it has not yet. Used to close a device-only focus block at the exact due
 * instant even when the app wakes up later.
 */
export function focusDueInstant(entry: Pick<TimeEntry, 'segments' | 'start_time' | 'end_time'>, targetMs: number, now: number): number | null {
  let acc = 0
  const segs = entry.segments?.length ? entry.segments : [{ started_at: entry.start_time, ended_at: entry.end_time ?? null }]
  for (const s of segs) {
    const a = Date.parse(s.started_at)
    const b = s.ended_at ? Date.parse(s.ended_at) : now
    const len = Math.max(0, b - a)
    if (acc + len >= targetMs) return a + (targetMs - acc)
    acc += len
  }
  return null
}
