import type { KeyboardEvent } from 'react'

/**
 * Keyboard model for a role="tablist" with roving tabIndex (selected tab 0, others -1):
 * ArrowLeft/ArrowRight move and select (wrapping), Home/End jump to the ends.
 * Selection follows focus, matching the calendar and Bitácora tab lists.
 */
export function onTablistKey<T>(e: KeyboardEvent<HTMLElement>, ids: readonly T[], current: T, select: (id: T) => void) {
  const idx = ids.indexOf(current)
  let next: number
  if (e.key === 'ArrowRight') next = (idx + 1) % ids.length
  else if (e.key === 'ArrowLeft') next = (idx - 1 + ids.length) % ids.length
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = ids.length - 1
  else return
  e.preventDefault()
  select(ids[next])
  const tabs = e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')
  tabs[next]?.focus()
}
