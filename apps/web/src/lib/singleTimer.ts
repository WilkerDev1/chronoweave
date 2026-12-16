// One guard for every one-tap start («Continuar», favorites, command palette).
//
// With «un solo temporizador a la vez», starting stops whatever is running. Like ▶ in
// the Express bar, the first tap only warns and the second one within a few seconds
// switches; the snackbar's «Cambiar» does the same without finding the button again.

import { haptic } from './haptics'
import { dismissSnack, getState, showSnack, startTimer } from './store'
import type { StartTimerInput } from './types'

/** «Cambiar actividad» stays armed this long after the first tap (shared with the Express bar). */
export const ARM_MS = 4000

let armed: { key: string; until: number } | null = null

const keyOf = (i: StartTimerInput) => JSON.stringify([i.quick_activity_id ?? null, i.description ?? '', i.project_id ?? null, i.task_id ?? null, [...(i.tag_ids ?? [])].sort()])

/** Name of the timer a new start would stop, or null when nothing is at stake. */
export function timerAtRisk(input: StartTimerInput): string | null {
  const s = getState()
  if (s.settings.allow_multiple_timers || !s.timers.length) return null
  // Starting a favorite that already runs just returns to it.
  if (input.quick_activity_id && s.timers.some((t) => t.quick_activity_id === input.quick_activity_id)) return null
  const t = s.timers[0]
  return t.description || s.catalog.quick_activities.find((a) => a.id === t.quick_activity_id)?.name || 'Sin descripción'
}

/**
 * Starts `input`, warning first when it would stop the active timer. `onStarted` runs
 * with the new id, also when the person confirms from the snackbar.
 */
export async function startTimerGuarded(input: StartTimerInput, onStarted?: (id: string) => void): Promise<string | undefined> {
  const go = async () => {
    armed = null
    haptic.confirm()
    const id = await startTimer(input)
    if (id) onStarted?.(id)
    return id
  }
  const stops = timerAtRisk(input)
  if (stops === null) return go()
  const key = keyOf(input)
  if (armed && armed.key === key && Date.now() < armed.until) {
    dismissSnack()
    return go()
  }
  armed = { key, until: Date.now() + ARM_MS }
  haptic.warning()
  showSnack(`Solo un temporizador a la vez: se detendrá «${stops}».`, { actionLabel: 'Cambiar', action: () => void go() })
  return undefined
}
