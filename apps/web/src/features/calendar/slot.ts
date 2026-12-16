// Draft slot placement for a tap (or long press) on empty calendar space.
// Everything is in axis minutes of one day: 0 is the day's first row, `total` its end
// (1440 on ordinary days, 1380 / 1500 on clock changes).
//
//  * The start snaps down to the quarter hour under the finger.
//  * The default length is 60 minutes, cut short by the next entry and by the end of the day.
//  * A free gap between two entries that is 15–60 minutes long is filled exactly.
//  * The slot never starts before 0, never ends after `total` and lasts at least 15 minutes.

export const SLOT_STEP = 15
export const SLOT_DEFAULT = 60

export interface Busy {
  start: number
  end: number
}

export interface Slot {
  start: number
  end: number
}

const floorStep = (m: number) => Math.floor(m / SLOT_STEP) * SLOT_STEP

/** Clamps a slot into the day keeping at least one step. */
export function clampSlot(start: number, end: number, total: number): Slot {
  const s = Math.max(0, Math.min(total - SLOT_STEP, start))
  const e = Math.max(s + SLOT_STEP, Math.min(total, end))
  return { start: s, end: e }
}

export function fitSlot(tap: number, busy: readonly Busy[], total: number, length = SLOT_DEFAULT): Slot {
  const at = Math.max(0, Math.min(total - SLOT_STEP, floorStep(Math.max(0, tap))))
  const t = Math.max(0, Math.min(total, tap))
  // Inside an entry (a sliver too thin to catch the tap): plain default, overlap allowed.
  if (busy.some((b) => b.start <= t && t < b.end)) return clampSlot(at, at + length, total)
  let gapStart = 0
  let gapEnd = total
  for (const b of busy) {
    if (b.end <= t) gapStart = Math.max(gapStart, b.end)
    if (b.start > t) gapEnd = Math.min(gapEnd, b.start)
  }
  gapStart = Math.max(0, gapStart)
  gapEnd = Math.min(total, gapEnd)
  const gap = gapEnd - gapStart
  // A gap too short for a quarter hour: the plain default, overlap allowed.
  if (gap < SLOT_STEP) return clampSlot(at, at + length, total)
  // A short gap between two entries is exactly what the person means: fill it.
  if (gap <= length) return { start: gapStart, end: gapEnd }
  const start = Math.max(gapStart, at)
  let end = Math.min(gapEnd, start + length)
  if (end - start < SLOT_STEP) {
    // Near the end of the gap: keep a full quarter hour by starting earlier.
    end = Math.min(gapEnd, Math.max(end, start + SLOT_STEP))
    return { start: Math.max(gapStart, end - SLOT_STEP), end }
  }
  return { start, end }
}

/** Moves one edge of a slot to `min`, snapped to the step, within the day and keeping 15 minutes. */
export function resizeSlot(slot: Slot, edge: 'start' | 'end', min: number, total: number): Slot {
  const m = Math.round(min / SLOT_STEP) * SLOT_STEP
  if (edge === 'start') return { start: Math.max(0, Math.min(slot.end - SLOT_STEP, m)), end: slot.end }
  return { start: slot.start, end: Math.min(total, Math.max(slot.start + SLOT_STEP, m)) }
}
