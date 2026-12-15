// Local focus intentions for running timers (Libre · 25m · 45m · 60m · 90m).
//
// StartTimerInput carries no duration, so the preset is kept on this device,
// keyed by the timer ID that startTimer returns. It never stops a timer and
// never touches the others: once the elapsed time reaches the intention we
// show one in-app notice while the app is open. No background alarm, no sync.
// Intentions are dropped as soon as their timer is no longer active (stop,
// sign-out or local reset all empty the timer list).

import { useSyncExternalStore } from 'react'
import { storage } from '../../lib/storage'
import { getState, onSignOut, showSnack } from '../../lib/store'
import { elapsedMs } from '../../lib/timer'

export const FOCUS_PRESETS = [0, 25, 45, 60, 90] as const
export type FocusPreset = (typeof FOCUS_PRESETS)[number]

export interface FocusIntention {
  minutes: number
  notified: boolean
  /** Start instant, used to follow a queued timer when its temporary ID is replaced. */
  start?: string
}

type FocusMap = Record<string, FocusIntention>

const KEY = 'deck.focus'
let map: FocusMap = storage.getUi<FocusMap>(KEY, {})
const listeners = new Set<() => void>()
let watcher: ReturnType<typeof setInterval> | null = null

function emit(next: FocusMap) {
  map = next
  storage.setUi(KEY, Object.keys(map).length ? map : null)
  for (const l of listeners) l()
  syncWatcher()
}

export function setFocusIntention(timerId: string, minutes: number) {
  const next = { ...map }
  const start = getState().timers.find((t) => t.id === timerId)?.start_time
  if (minutes > 0) next[timerId] = { minutes, notified: false, start }
  else delete next[timerId]
  emit(next)
}

export function clearFocusIntention(timerId: string) {
  if (!(timerId in map)) return
  const next = { ...map }
  delete next[timerId]
  emit(next)
}

export function useFocusIntentions(): FocusMap {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => map,
  )
}

/** Remaining milliseconds of the intention (negative once reached). Frozen while paused because elapsed is. */
export function focusRemaining(intent: FocusIntention, elapsed: number): number {
  return intent.minutes * 60_000 - elapsed
}

function tick() {
  const s = getState()
  // Signed out (or local data reset to the auth screen): intentions belong to the old
  // session. Drop map and storage; emit() then stops this watcher.
  if (s.phase === 'auth') {
    if (Object.keys(map).length) emit({})
    return
  }
  if (s.phase !== 'ready') return
  const active = new Map(s.timers.map((t) => [t.id, t]))
  let changed = false
  const next: FocusMap = { ...map }
  const now = Date.now()
  for (const [id, intent] of Object.entries(map)) {
    const t = active.get(id)
    if (!t) {
      delete next[id]
      changed = true
      // A queued start gets its server ID later: follow it by start instant.
      const heir = id.startsWith('tmp-') && intent.start ? s.timers.find((x) => x.start_time === intent.start && !(x.id in map)) : undefined
      if (heir) next[heir.id] = intent
      continue
    }
    if (!intent.notified && focusRemaining(intent, elapsedMs(t, now)) <= 0) {
      next[id] = { ...intent, notified: true }
      changed = true
      showSnack(`Bloque de enfoque de ${intent.minutes} min cumplido: «${t.description || 'Sin descripción'}». El temporizador sigue en marcha.`)
    }
  }
  if (changed) emit(next)
}

function syncWatcher() {
  const need = Object.keys(map).length > 0
  if (need && !watcher) watcher = setInterval(tick, 1000)
  else if (!need && watcher) {
    clearInterval(watcher)
    watcher = null
  }
}

syncWatcher()

// Intentions belong to the session: drop them the moment it ends.
onSignOut(() => {
  if (Object.keys(map).length) emit({})
})
