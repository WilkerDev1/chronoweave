// Timezone-aware calendar math. Day keys are "YYYY-MM-DD" in the workspace zone.
// Instants are epoch milliseconds; wall-clock conversion goes through Intl so
// midnight and daylight-saving transitions keep real instants.
import type { DateFormat, DurationFormat, TimeFormat } from './types'

export const MINUTE = 60_000
export const HOUR = 3_600_000
export const DAY = 86_400_000

const dtfCache = new Map<string, Intl.DateTimeFormat>()
function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz)
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
      })
    } catch {
      f = partsFormatter('UTC')
    }
    dtfCache.set(tz, f)
  }
  return f
}

const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

export interface ZonedParts {
  y: number
  m: number
  d: number
  h: number
  mi: number
  s: number
  wd: number
}

export function zonedParts(ms: number, tz: string): ZonedParts {
  const out: ZonedParts = { y: 1970, m: 1, d: 1, h: 0, mi: 0, s: 0, wd: 4 }
  for (const p of partsFormatter(tz).formatToParts(new Date(ms))) {
    switch (p.type) {
      case 'year': out.y = +p.value; break
      case 'month': out.m = +p.value; break
      case 'day': out.d = +p.value; break
      case 'hour': out.h = +p.value % 24; break
      case 'minute': out.mi = +p.value; break
      case 'second': out.s = +p.value; break
      case 'weekday': out.wd = WD[p.value] ?? 0; break
    }
  }
  return out
}

/** Offset (local − UTC) in ms at a given instant. */
export function tzOffset(ms: number, tz: string): number {
  const p = zonedParts(ms, tz)
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - (ms - (((ms % 1000) + 1000) % 1000))
}

/** Converts a wall-clock time in `tz` to an instant. Skipped hours resolve forward. */
export function zonedToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, h, mi)
  const off1 = tzOffset(guess - tzOffset(guess, tz), tz)
  let t = guess - off1
  const off2 = tzOffset(t, tz)
  if (off2 !== off1) {
    const alt = guess - off2
    // Neither offset maps back to the requested wall time: it was skipped, so go forward
    // (east of Greenwich the last guess would otherwise land an hour early).
    t = tzOffset(alt, tz) === off2 ? alt : Math.max(t, alt)
  }
  return t
}

export const pad = (n: number, w = 2) => String(Math.trunc(n)).padStart(w, '0')

export function dayKey(ms: number, tz: string): string {
  const p = zonedParts(ms, tz)
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`
}

export function parseKey(key: string): { y: number; m: number; d: number } {
  const [y, m, d] = key.split('-').map(Number)
  return { y, m, d }
}

export function addDays(key: string, n: number): string {
  const { y, m, d } = parseKey(key)
  const dt = new Date(Date.UTC(y, m - 1, d + n))
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`
}

export function weekdayOfKey(key: string): number {
  const { y, m, d } = parseKey(key)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

export function diffDays(a: string, b: string): number {
  const pa = parseKey(a)
  const pb = parseKey(b)
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / DAY)
}

export function startOfDay(key: string, tz: string): number {
  const { y, m, d } = parseKey(key)
  return zonedToUtc(y, m, d, 0, 0, tz)
}

export function endOfDay(key: string, tz: string): number {
  return startOfDay(addDays(key, 1), tz)
}

export function weekStartKey(key: string, weekStart: number): string {
  const wd = weekdayOfKey(key)
  return addDays(key, -((wd - weekStart + 7) % 7))
}

export function monthStartKey(key: string): string {
  return key.slice(0, 8) + '01'
}

export function todayKey(tz: string): string {
  return dayKey(Date.now(), tz)
}

/** Wall-clock minutes since local midnight of `key` (can exceed 1440 or be negative). */
export function minutesInDay(ms: number, key: string, tz: string): number {
  const k = dayKey(ms, tz)
  const p = zonedParts(ms, tz)
  return diffDays(key, k) * 1440 + p.h * 60 + p.mi + p.s / 60
}

export function wallToUtc(key: string, minutes: number, tz: string): number {
  const dayShift = Math.floor(minutes / 1440)
  const k = addDays(key, dayShift)
  const rem = minutes - dayShift * 1440
  const { y, m, d } = parseKey(k)
  return zonedToUtc(y, m, d, Math.floor(rem / 60), Math.round(rem % 60), tz)
}

export function toIso(ms: number): string {
  return new Date(ms).toISOString()
}

export function ms(iso: string | null | undefined): number {
  return iso ? Date.parse(iso) : NaN
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const LOCALE = 'es'

export function fmtTime(t: number, tz: string, format: TimeFormat = '24h'): string {
  const p = zonedParts(t, tz)
  if (format === '12h') {
    const h = p.h % 12 || 12
    return `${h}:${pad(p.mi)} ${p.h < 12 ? 'a. m.' : 'p. m.'}`
  }
  return `${pad(p.h)}:${pad(p.mi)}`
}

export function fmtDateKey(key: string, format: DateFormat = 'dd/MM/yyyy'): string {
  const { y, m, d } = parseKey(key)
  if (format === 'MM/dd/yyyy') return `${pad(m)}/${pad(d)}/${y}`
  if (format === 'yyyy-MM-dd') return key
  return `${pad(d)}/${pad(m)}/${y}`
}

const longFmt = new Intl.DateTimeFormat(LOCALE, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
const shortWd = new Intl.DateTimeFormat(LOCALE, { weekday: 'short', timeZone: 'UTC' })
const monthFmt = new Intl.DateTimeFormat(LOCALE, { month: 'long', year: 'numeric', timeZone: 'UTC' })
const shortMonth = new Intl.DateTimeFormat(LOCALE, { day: 'numeric', month: 'short', timeZone: 'UTC' })

function keyDate(key: string) {
  const { y, m, d } = parseKey(key)
  return new Date(Date.UTC(y, m - 1, d, 12))
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export const fmtLongDay = (key: string) => cap(longFmt.format(keyDate(key)))
export const fmtWeekdayShort = (key: string) => cap(shortWd.format(keyDate(key)).replace('.', ''))
export const fmtMonth = (key: string) => cap(monthFmt.format(keyDate(key)))
export const fmtDayMonth = (key: string) => shortMonth.format(keyDate(key)).replace('.', '')
export const WEEKDAY_NAMES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']
export const WEEKDAY_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']

/** hh:mm:ss with fixed digit width; expands naturally past 99 hours. */
export function fmtClock(msValue: number): string {
  const total = Math.max(0, Math.floor(msValue / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${pad(h)}:${pad(m)}:${pad(s)}`
}

export function fmtDuration(msValue: number, format: DurationFormat = 'classic'): string {
  const totalMin = Math.max(0, Math.round(msValue / MINUTE))
  if (format === 'decimal') return `${(msValue / HOUR).toFixed(2).replace('.', ',')} h`
  if (format === 'clock') return `${Math.floor(totalMin / 60)}:${pad(totalMin % 60)}`
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  if (h === 0) return `${m} min`
  if (m === 0) return `${h} h`
  return `${h} h ${pad(m)} min`
}

export function fmtHours(msValue: number): string {
  const h = msValue / HOUR
  return `${h >= 10 ? Math.round(h) : h.toFixed(1).replace('.', ',')} h`
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB`
}

export function relativeTime(iso: string | null): string {
  if (!iso) return 'nunca'
  const diff = Date.now() - Date.parse(iso)
  if (diff < 45_000) return 'hace un momento'
  if (diff < HOUR) return `hace ${Math.round(diff / MINUTE)} min`
  if (diff < DAY) return `hace ${Math.round(diff / HOUR)} h`
  return `hace ${Math.round(diff / DAY)} d`
}

/** `<input type="datetime-local">` value for an instant in tz. */
export function toLocalInput(t: number, tz: string): string {
  const p = zonedParts(t, tz)
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`
}

export function fromLocalInput(value: string, tz: string): number {
  const [date, time = '00:00'] = value.split('T')
  const { y, m, d } = parseKey(date)
  const [h, mi] = time.split(':').map(Number)
  return zonedToUtc(y, m, d, h || 0, mi || 0, tz)
}

export function listTimeZones(): string[] {
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf
    if (fn) return fn('timeZone')
  } catch {
    /* ignore */
  }
  return ['UTC', 'America/Mexico_City', 'America/Bogota', 'America/Santo_Domingo', 'America/New_York', 'Europe/Madrid']
}
