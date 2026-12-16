// One-shot navigation intents between screens («ver en Reportes», «iniciar
// esta meta en el Deck», «crear meta desde este proyecto»…).
//
// `navigateWithIntent` stores the intent for its route and moves the hash
// route (App's `useRoute` follows `hashchange`); the destination screen takes
// it exactly once with `useNavIntent` (on mount, and live while mounted) or
// `consumeNavIntent`. Intents are in memory only: a reload never replays one.

import { useEffect, useRef } from 'react'
import type { GoalFilter } from './types'

export interface DeckIntent {
  route: 'deck'
  tab?: 'timers' | 'pomodoro'
  focusTimerId?: string
}

export interface ReportsIntent {
  route: 'reports'
  projectIds?: string[]
  tagIds?: string[]
  /** Local date keys (`YYYY-MM-DD`), inclusive. */
  from?: string
  toDate?: string
}

export interface JournalIntent {
  route: 'journal'
  projectId?: string | null
  taskId?: string | null
  tagIds?: string[]
  from?: string
  toDate?: string
}

export interface CalendarIntent {
  route: 'calendar'
  dateKey?: string
  editEntryId?: string
}

export interface GoalsIntent {
  route: 'goals'
  /** Open the goal form prefilled with this scope. */
  createFilter?: GoalFilter
  highlightGoalId?: string
}

export type NavIntent = DeckIntent | ReportsIntent | JournalIntent | CalendarIntent | GoalsIntent
export type NavIntentRoute = NavIntent['route']
export type IntentFor<R extends NavIntentRoute> = Extract<NavIntent, { route: R }>

/** Hash of each intent route (same table as App's `HASHES`). */
export const NAV_ROUTE_HASH: Record<NavIntentRoute, string> = {
  deck: '#/temporizadores',
  calendar: '#/calendario',
  journal: '#/bitacora',
  goals: '#/objetivos',
  reports: '#/reportes',
}

/** Window event fired after an intent is stored (`detail.route`). */
export const NAV_INTENT_EVENT = 'cw:nav-intent'

const pending = new Map<NavIntentRoute, NavIntent>()
const listeners = new Set<(route: NavIntentRoute) => void>()

/**
 * Stores `intent` (replacing an unconsumed one for the same route), notifies
 * mounted screens and navigates to its route. Returns the stored intent.
 */
export function navigateWithIntent<I extends NavIntent>(intent: I): I {
  const stored = { ...intent }
  pending.set(intent.route, stored)
  for (const l of [...listeners]) l(intent.route)
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(NAV_INTENT_EVENT, { detail: { route: intent.route } }))
    } catch {
      /* no CustomEvent (tests) */
    }
    const hash = NAV_ROUTE_HASH[intent.route]
    if (typeof location !== 'undefined' && location.hash !== hash) location.hash = hash
  }
  return stored
}

/** Takes the pending intent for `route` (at most once); `null` when there is none. */
export function consumeNavIntent<R extends NavIntentRoute>(route: R): IntentFor<R> | null {
  const intent = pending.get(route)
  if (!intent) return null
  pending.delete(route)
  return intent as IntentFor<R>
}

/** Looks at the pending intent for `route` without taking it. */
export function peekNavIntent<R extends NavIntentRoute>(route: R): IntentFor<R> | null {
  return (pending.get(route) as IntentFor<R> | undefined) ?? null
}

/** Drops every pending intent (sign-out). */
export function clearNavIntents(): void {
  pending.clear()
}

/** Subscribes to stored intents; returns the unsubscribe function. */
export function onNavIntent(listener: (route: NavIntentRoute) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Runs `handler` with the intent for `route`: the one pending when the
 * screen mounts, and any later one while it stays mounted. Each intent is
 * handled once.
 */
export function useNavIntent<R extends NavIntentRoute>(route: R, handler: (intent: IntentFor<R>) => void): void {
  const ref = useRef(handler)
  ref.current = handler
  useEffect(() => {
    const take = () => {
      const intent = consumeNavIntent(route)
      if (intent) ref.current(intent)
    }
    take()
    return onNavIntent((r) => {
      if (r === route) take()
    })
  }, [route])
}
