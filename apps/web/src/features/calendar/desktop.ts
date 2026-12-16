// Pure helpers for the wide (≥960px) Agenda: week numbering, labels and popover placement.

/** Same reactive query as the other wide-screen fronts. */
export const DESKTOP_QUERY = '(min-width: 960px)'
/** From here the Metas panel may sit beside the week. */
export const GOALS_QUERY = '(min-width: 1180px)'
export const GOALS_W = 320
export const GOALS_GAP = 16
/** Minimum room the hour axis (56px) and seven days need beside the panel. */
export const GRID_MIN = 728
export const POPOVER_W = 372
export const POPOVER_GAP = 8
export const VIEWPORT_MARGIN = 12

/** True when the panel fits beside a grid that keeps ≥728px. */
export const goalsFit = (available: number) => available - GOALS_W - GOALS_GAP >= GRID_MIN

/** ISO-8601 week number of a `YYYY-MM-DD` key (weeks start on Monday, week 1 holds 4 January). */
export function isoWeek(key: string): number {
  const [y, m, d] = key.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  const wd = (dt.getUTCDay() + 6) % 7
  // Thursday of the same ISO week decides the year.
  dt.setUTCDate(dt.getUTCDate() - wd + 3)
  const year = dt.getUTCFullYear()
  const firstThursday = new Date(Date.UTC(year, 0, 4))
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3)
  return 1 + Math.round((dt.getTime() - firstThursday.getTime()) / (7 * 86_400_000))
}

/** «Esta semana», «Semana pasada», «Próxima semana» or null when further away. */
export function relativeWeek(weekStart: string, todayWeekStart: string): string | null {
  const diff = Math.round((Date.parse(`${weekStart}T00:00:00Z`) - Date.parse(`${todayWeekStart}T00:00:00Z`)) / (7 * 86_400_000))
  if (diff === 0) return 'Esta semana'
  if (diff === -1) return 'Semana pasada'
  if (diff === 1) return 'Próxima semana'
  return null
}

/** «Hoy», «Ayer», «Mañana» or null. */
export function relativeDay(key: string, today: string): string | null {
  const diff = Math.round((Date.parse(`${key}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)
  if (diff === 0) return 'Hoy'
  if (diff === -1) return 'Ayer'
  if (diff === 1) return 'Mañana'
  return null
}

/** «1h 15m», «45m», «2h» (minutes truncated, never negative). */
export function fmtShortSpan(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 60_000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (!h) return `${m}m`
  return m ? `${h}h ${m}m` : `${h}h`
}

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

export interface Placement {
  left: number
  top: number
  side: 'end' | 'start'
  maxHeight: number
}

/**
 * Beside the anchor at `gap`, on the end side unless it would be clipped (then the start
 * side; if neither fits, the roomier one), kept `margin` inside the viewport on every edge.
 */
export function placePopover(anchor: Box, size: { w: number; h: number }, vp: { w: number; h: number }, gap = POPOVER_GAP, margin = VIEWPORT_MARGIN): Placement {
  const maxHeight = Math.max(0, vp.h - margin * 2)
  const h = Math.min(size.h, maxHeight)
  const endLeft = anchor.right + gap
  const startLeft = anchor.left - gap - size.w
  const endFits = endLeft + size.w <= vp.w - margin
  const startFits = startLeft >= margin
  let side: 'end' | 'start'
  if (endFits) side = 'end'
  else if (startFits) side = 'start'
  else side = vp.w - anchor.right >= anchor.left ? 'end' : 'start'
  const rawLeft = side === 'end' ? endLeft : startLeft
  const left = Math.max(margin, Math.min(rawLeft, vp.w - margin - size.w))
  const top = Math.max(margin, Math.min(anchor.top, vp.h - margin - h))
  return { left, top, side, maxHeight }
}
