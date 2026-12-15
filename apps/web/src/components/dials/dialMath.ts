// Pure geometry, civil-time and goal math shared by the circular dials.
// Civil values are `datetime-local` strings ("YYYY-MM-DDTHH:MM") interpreted in
// the workspace zone through lib/time.ts — never the browser zone. Durations are
// always the difference of real UTC instants, never deduced from the arc.
import {
  HOUR,
  MINUTE,
  addDays,
  diffDays,
  fmtDayMonth,
  fmtDuration,
  fromLocalInput,
  pad,
  parseKey,
  toLocalInput,
  todayKey,
} from '../../lib/time'
import type { GoalPeriod } from '../../lib/types'

export const TAU = Math.PI * 2

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

export interface Point {
  x: number
  y: number
}

export interface MatrixLike {
  a: number
  b: number
  c: number
  d: number
  e: number
  f: number
}

/** Minimal view of an SVGSVGElement so the transform can be unit-tested. */
export interface CtmSource {
  getScreenCTM(): { inverse(): MatrixLike } | null
}

/** Client (viewport) coordinates → SVG user space through the inverse screen CTM. */
export function clientToSvg(svg: CtmSource | null | undefined, clientX: number, clientY: number): Point | null {
  const ctm = svg?.getScreenCTM()
  if (!ctm) return null
  const m = ctm.inverse()
  return { x: m.a * clientX + m.c * clientY + m.e, y: m.b * clientX + m.d * clientY + m.f }
}

/** Clockwise angle from 12 o'clock in [0, 2π): θ = atan2(x − cx, cy − y). */
export function angleAt(x: number, y: number, cx: number, cy: number): number {
  const t = Math.atan2(x - cx, cy - y)
  const out = t < 0 ? t + TAU : t
  return out >= TAU ? 0 : out
}

/** Normalizes an angular difference to (−π, π]. */
export function normalizeDelta(delta: number): number {
  let r = delta % TAU
  if (r <= -Math.PI) r += TAU
  else if (r > Math.PI) r -= TAU
  return r
}

/** Point on a circle for a clockwise-from-top angle. */
export function pointAt(cx: number, cy: number, r: number, theta: number): Point {
  return { x: cx + r * Math.sin(theta), y: cy - r * Math.cos(theta) }
}

/** Angle of a value on a dial where one full turn equals `perTurn` units. */
export function valueToAngle(value: number, perTurn: number): number {
  const v = ((value % perTurn) + perTurn) % perTurn
  return (v / perTurn) * TAU
}

/** Straight-line distance between two points on the same circle. */
export function chordDistance(r: number, a: number, b: number): number {
  return Math.abs(2 * r * Math.sin(normalizeDelta(a - b) / 2))
}

const f2 = (n: number) => Math.round(n * 100) / 100

/** Clockwise SVG arc path from `from` sweeping `sweep` radians (0 < sweep < 2π). */
export function arcPath(cx: number, cy: number, r: number, from: number, sweep: number): string {
  const s = Math.max(0, Math.min(sweep, TAU - 1e-4))
  const p0 = pointAt(cx, cy, r, from)
  const p1 = pointAt(cx, cy, r, from + s)
  const large = s > Math.PI ? 1 : 0
  return `M ${f2(p0.x)} ${f2(p0.y)} A ${f2(r)} ${f2(r)} 0 ${large} 1 ${f2(p1.x)} ${f2(p1.y)}`
}

// ---------------------------------------------------------------------------
// Continuous unwrap accumulator
// ---------------------------------------------------------------------------

export interface Accumulator {
  /** Unsnapped accumulated value in dial units (minutes or seconds). */
  raw: number
  /** Last pointer angle seen, radians. */
  angle: number
}

export function beginAccumulator(value: number, angle: number): Accumulator {
  return { raw: value, angle }
}

/**
 * Adds the normalized angular delta since the previous sample. Crossing 12
 * o'clock yields a small delta instead of a ±2π jump, so the value moves
 * continuously across noon, midnight and laps. Clamping happens on the raw
 * value, so reversing after hitting a bound responds immediately.
 */
export function stepAccumulator(acc: Accumulator, nextAngle: number, perTurn: number, min: number, max: number): Accumulator {
  const delta = normalizeDelta(nextAngle - acc.angle)
  const raw = clamp(acc.raw + (delta / TAU) * perTurn, min, max)
  return { raw, angle: nextAngle }
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

/**
 * Snaps a dragged value to the step grid. While the pointer stays within half a
 * step of the untouched initial value, the initial value is returned as-is so
 * an exact minute such as 10:07 is never silently rounded by a mere press.
 */
export function snapValue(raw: number, initial: number, step: number, min = -Infinity, max = Infinity): number {
  if (Math.abs(raw - initial) < step / 2) return initial
  return clamp(Math.round(raw / step) * step, min, max)
}

/** Value reached by tapping the track: nearest point of the handle's own cycle. */
export function tapTarget(current: number, tapAngle: number, perTurn: number, step: number, min: number, max: number): number {
  const delta = normalizeDelta(tapAngle - valueToAngle(current, perTurn))
  const raw = current + (delta / TAU) * perTurn
  return clamp(Math.round(raw / step) * step, min, max)
}

export interface KeyStep {
  unit: number
  step: number
  page: number
}

/** Slider keyboard deltas: arrows ±unit, Shift+arrows ±step, PageUp/Down ±page. */
export function keyDelta(key: string, shift: boolean, s: KeyStep): number | null {
  switch (key) {
    case 'ArrowUp':
    case 'ArrowRight':
      return shift ? s.step : s.unit
    case 'ArrowDown':
    case 'ArrowLeft':
      return shift ? -s.step : -s.unit
    case 'PageUp':
      return s.page
    case 'PageDown':
      return -s.page
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// Civil time (datetime-local strings)
// ---------------------------------------------------------------------------

export interface Civil {
  key: string
  /** Minutes since local midnight of `key`. */
  minutes: number
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/

export function parseLocal(value: string | null | undefined): Civil | null {
  const m = value ? LOCAL_RE.exec(value) : null
  if (!m) return null
  const h = +m[4]
  const mi = +m[5]
  if (h > 23 || mi > 59) return null
  return { key: `${m[1]}-${m[2]}-${m[3]}`, minutes: h * 60 + mi }
}

/** Civil minutes relative to an anchor day (may be negative or exceed 1440) → datetime-local. */
export function formatLocal(anchorKey: string, minutes: number): string {
  const total = Math.round(minutes)
  const shift = Math.floor(total / 1440)
  const rem = total - shift * 1440
  return `${addDays(anchorKey, shift)}T${pad(Math.floor(rem / 60))}:${pad(rem % 60)}`
}

/** Civil minutes of `value` measured from local midnight of `anchorKey`. */
export function civilOffset(anchorKey: string, value: string): number {
  const c = parseLocal(value)
  if (!c) return NaN
  return diffDays(anchorKey, c.key) * 1440 + c.minutes
}

export function addCivilMinutes(value: string, minutes: number): string {
  const c = parseLocal(value)
  if (!c) return value
  return formatLocal(c.key, c.minutes + minutes)
}

/** Exact elapsed milliseconds between two wall times in `tz` (UTC subtraction). */
export function durationMs(start: string, end: string, tz: string): number {
  return fromLocalInput(end, tz) - fromLocalInput(start, tz)
}

/** Calendar days between the two civil dates (the "+1 día" badge). */
export function dayOffset(start: string, end: string): number {
  const a = parseLocal(start)
  const b = parseLocal(end)
  return a && b ? diffDays(a.key, b.key) : 0
}

export type WallStatus = 'ok' | 'skipped' | 'repeated'

/** Detects wall times that do not exist (spring forward) or occur twice (fall back). */
export function wallStatus(value: string, tz: string): WallStatus {
  const c = parseLocal(value)
  if (!c) return 'ok'
  const norm = value.slice(0, 16)
  const t = fromLocalInput(norm, tz)
  if (toLocalInput(t, tz) !== norm) return 'skipped'
  for (const d of [30 * MINUTE, HOUR, 2 * HOUR]) {
    if (toLocalInput(t + d, tz) === norm || toLocalInput(t - d, tz) === norm) return 'repeated'
  }
  return 'ok'
}

export interface RangeIssue {
  level: 'error' | 'note'
  field: 'start' | 'end' | 'range'
  message: string
}

const hm = (c: Civil) => `${pad(Math.floor(c.minutes / 60))}:${pad(c.minutes % 60)}`

/** Validation shared by the dial, the manual inputs and the editor's Save. */
export function validateRange(start: string, end: string, tz: string, active = false): RangeIssue[] {
  const out: RangeIssue[] = []
  const s = parseLocal(start)
  const e = parseLocal(end)
  if (!s) out.push({ level: 'error', field: 'start', message: 'Indica una fecha y hora de inicio.' })
  if (!active && !e) out.push({ level: 'error', field: 'end', message: 'Indica una fecha y hora de fin.' })
  const check = (c: Civil | null, value: string, field: 'start' | 'end', label: string) => {
    if (!c) return
    const st = wallStatus(value, tz)
    if (st === 'skipped')
      out.push({
        level: 'error',
        field,
        message: `${label} ${hm(c)} no existe el ${fmtDayMonth(c.key)} en ${tz}: el reloj salta esa hora por el cambio de horario. Elige otra hora.`,
      })
    else if (st === 'repeated')
      out.push({
        level: 'note',
        field,
        message: `${label} ${hm(c)} se repite el ${fmtDayMonth(c.key)} por el cambio de horario. Se usa la primera aparición salvo que no la modifiques.`,
      })
  }
  check(s, start, 'start', 'La hora de inicio')
  if (!active) check(e, end, 'end', 'La hora de fin')
  if (s && e && !out.some((i) => i.level === 'error')) {
    const d = durationMs(start, end, tz)
    if (active) {
      if (!(d >= 0)) out.push({ level: 'error', field: 'start', message: 'El inicio no puede ser posterior a ahora.' })
    } else if (!(d > 0)) {
      out.push({ level: 'error', field: 'range', message: 'El fin debe ser posterior al inicio.' })
    }
  }
  return out
}

/** "1 h 30 min" split for big tabular readouts. Negative or NaN → null. */
export function splitDuration(msValue: number): { h: number; m: number } | null {
  if (!(msValue >= 0)) return null
  const total = Math.round(msValue / MINUTE)
  return { h: Math.floor(total / 60), m: total % 60 }
}

// ---------------------------------------------------------------------------
// Goal dial
// ---------------------------------------------------------------------------

/** One full revolution of the goal dial equals ten hours. */
export const GOAL_LAP_SECONDS = 36_000
export const GOAL_SNAP_SECONDS = 300
/** Mirrors the goal form's 8784-hour field limit (one leap year). */
export const GOAL_MAX_SECONDS = 8784 * 3600

export interface GoalLaps {
  /** Exact laps as a fraction (25 h → 2.5). */
  laps: number
  /** Completed revolutions drawn as full rings beneath the residual arc. */
  fullTurns: number
  /** Seconds into the current revolution. */
  residual: number
  /** Exact non-zero multiple of 10 h: the ring stays completely full. */
  fullRing: boolean
  /** Handle angle, radians clockwise from top. */
  angle: number
}

export function goalLaps(seconds: number): GoalLaps {
  const s = Math.max(0, seconds || 0)
  if (s === 0) return { laps: 0, fullTurns: 0, residual: 0, fullRing: false, angle: 0 }
  const fullTurns = Math.floor(s / GOAL_LAP_SECONDS)
  const residual = s - fullTurns * GOAL_LAP_SECONDS
  return {
    laps: s / GOAL_LAP_SECONDS,
    fullTurns,
    residual,
    fullRing: residual === 0,
    angle: (residual / GOAL_LAP_SECONDS) * TAU,
  }
}

export function fmtLaps(laps: number): string {
  const rounded = Math.round(laps * 10) / 10
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace('.', ',')
  return `×${text} ${rounded === 1 ? 'vuelta' : 'vueltas'}`
}

export function daysInMonth(key: string): number {
  const { y, m } = parseKey(key)
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

const KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Civil days in the goal period: daily 1, weekly 7, monthly the real length of
 * the month containing `startDate` (today in `tz` when absent), custom
 * diffDays(start, end) + 1. Returns null for an invalid custom range.
 */
export function periodDays(period: GoalPeriod, startDate: string, endDate: string, tz: string): number | null {
  switch (period) {
    case 'daily':
      return 1
    case 'weekly':
      return 7
    case 'monthly':
      return daysInMonth(KEY_RE.test(startDate) ? startDate : todayKey(tz))
    case 'custom': {
      if (!KEY_RE.test(startDate) || !KEY_RE.test(endDate)) return null
      const n = diffDays(startDate, endDate) + 1
      return n >= 1 ? n : null
    }
    default:
      return null
  }
}

/** Seconds per civil day, unrounded. */
export function dailyPaceSeconds(seconds: number, days: number | null): number | null {
  if (!days || days < 1 || !(seconds >= 0)) return null
  return seconds / days
}

/** "≈ 2 h 51 min / día" — rounded to the minute only for display. */
export function fmtPace(seconds: number, days: number | null): string | null {
  const pace = dailyPaceSeconds(seconds, days)
  if (pace == null) return null
  const minutes = Math.round(pace / 60)
  return `≈ ${fmtDuration(minutes * MINUTE, 'classic')} / día`
}

/** Whole hours and residual whole minutes (never capped). */
export function splitHM(seconds: number): { h: number; m: number } {
  const s = Math.max(0, Math.floor(seconds || 0))
  return { h: Math.floor(s / 3600), m: Math.floor((s % 3600) / 60) }
}
