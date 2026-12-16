// «Notificación persistente» of running timers (Android). Per device, on by default.
//
// The value lives in `localStorage['cw.notif.ongoing']` ('true' | 'false') and every
// change fires `cw-notif-ongoing` on window, so the native shell (a foreground service)
// can follow it without another command.

const STORAGE_KEY = 'cw.notif.ongoing'
export const ONGOING_EVENT = 'cw-notif-ongoing'

export function isOngoingNotificationEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

export function setOngoingNotificationEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false')
  } catch {
    /* blocked storage: the event still reaches whoever listens now */
  }
  window.dispatchEvent(new CustomEvent(ONGOING_EVENT, { detail: { enabled } }))
}

// ---------------------------------------------------------------------------
// Native live timer notification (Tauri Android foreground service).
//
// Contract (apps/desktop/src-tauri/src/timer_notif.rs):
//   invoke('sync_timer_notification', { state: TimerNotificationState }) → { shown }
//   invoke('request_notification_permission') → { granted }
//   event 'timer-notification-action' → { action: 'pause' | 'resume' | 'stop', entry_id }
// Desktop shells answer with no-ops; in a browser every call here does nothing.
// ---------------------------------------------------------------------------

export interface TimerNotificationState {
  enabled: boolean
  /** Running + paused timers; 0 removes the notification. */
  running_count: number
  primary_entry_id: string | null
  primary_title: string | null
  /** `now − elapsed` of the primary timer (pauses excluded), Unix ms: drives the native chronometer. */
  effective_start_epoch_ms: number | null
  paused: boolean
}

export type TimerNotificationActionKind = 'pause' | 'resume' | 'stop'
export interface TimerNotificationAction {
  action: TimerNotificationActionKind
  entry_id: string
}

export const TIMER_NOTIFICATION_EVENT = 'timer-notification-action'
const PERMISSION_ASKED_KEY = 'cw.notif.permAsked'

interface TauriInternals {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  transformCallback?: (cb: (payload: unknown) => void, once?: boolean) => number
}

function tauri(): TauriInternals | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals }
  return w.__TAURI_INTERNALS__ && typeof w.__TAURI_INTERNALS__.invoke === 'function' ? w.__TAURI_INTERNALS__ : null
}

export const hasNativeNotifications = () => tauri() !== null

/** Minimal timer shape the notification needs (keeps this module free of the store). */
export interface NotificationTimer {
  id: string
  state: string
  start_time: string
  segments: Array<{ started_at: string; ended_at: string | null }>
}

/**
 * Pure: the notification state for the active timers. The primary timer is the
 * most recently (re)started running one, else the most recently paused one.
 * `elapsed` must exclude pauses; `now` is shared so the start is exact.
 */
export function buildTimerNotificationState<T extends NotificationTimer>(
  timers: T[],
  enabled: boolean,
  now: number,
  elapsed: (t: T, now: number) => number,
  title: (t: T) => string | null,
): TimerNotificationState {
  const active = timers.filter((t) => t.state === 'running' || t.state === 'paused')
  const lastStart = (t: T) => {
    const seg = t.segments[t.segments.length - 1]
    return Date.parse(seg?.started_at ?? t.start_time) || 0
  }
  const running = active.filter((t) => t.state === 'running').sort((a, b) => lastStart(b) - lastStart(a))
  const paused = active.filter((t) => t.state === 'paused').sort((a, b) => lastStart(b) - lastStart(a))
  const primary = running[0] ?? paused[0] ?? null
  if (!primary) {
    return { enabled, running_count: 0, primary_entry_id: null, primary_title: null, effective_start_epoch_ms: null, paused: false }
  }
  const isPaused = primary.state === 'paused'
  return {
    enabled,
    running_count: active.length,
    primary_entry_id: primary.id,
    primary_title: title(primary),
    effective_start_epoch_ms: Math.round(now - elapsed(primary, now)),
    paused: isPaused,
  }
}

let lastSent: string | null = null
let syncSeq = 0

/**
 * Pushes the state to the native notification. Identical repeats are skipped
 * (`force` resends, e.g. after a notification button changed the native side).
 */
export async function syncTimerNotification(state: TimerNotificationState, force = false): Promise<boolean> {
  const t = tauri()
  if (!t) return false
  // Running: the effective start is constant. Paused: it moves with the clock, so
  // compare the frozen elapsed time instead.
  const start = state.effective_start_epoch_ms
  const clock = start == null ? null : state.paused ? `p${Math.round((Date.now() - start) / 1000)}` : `r${Math.round(start / 1000)}`
  const key = JSON.stringify({ ...state, effective_start_epoch_ms: clock })
  if (!force && key === lastSent) return false
  lastSent = key
  const seq = ++syncSeq
  try {
    await t.invoke('sync_timer_notification', { state })
    return true
  } catch (e) {
    // Let the next change retry (older shells without the command just fail again quietly).
    if (seq === syncSeq) lastSent = null
    console.debug('[cw] sync_timer_notification failed', e)
    return false
  }
}

/** Forget the last state sent (sign-out, a new shell session): the next sync always goes out. */
export function resetTimerNotificationCache() {
  lastSent = null
}

function permissionAsked(): boolean {
  try {
    return localStorage.getItem(PERMISSION_ASKED_KEY) === 'true'
  } catch {
    return false
  }
}

/**
 * Android 13+ `POST_NOTIFICATIONS`. With `onlyOnce`, the prompt is shown at most
 * once per device (first timer started); an explicit switch in Ajustes asks again.
 * Resolves `null` when nothing was asked (browser, already asked).
 */
export async function requestNotificationPermission(onlyOnce = false): Promise<boolean | null> {
  const t = tauri()
  if (!t) return null
  if (onlyOnce && permissionAsked()) return null
  try {
    localStorage.setItem(PERMISSION_ASKED_KEY, 'true')
  } catch {
    /* blocked storage: may ask again next launch */
  }
  try {
    const res = (await t.invoke('request_notification_permission')) as { granted?: unknown } | null
    return res && typeof res === 'object' ? res.granted === true : null
  } catch (e) {
    console.debug('[cw] request_notification_permission failed', e)
    return null
  }
}

function parseAction(raw: unknown): TimerNotificationAction | null {
  const p = raw && typeof raw === 'object' && 'payload' in (raw as object) ? (raw as { payload: unknown }).payload : raw
  if (!p || typeof p !== 'object') return null
  const { action, entry_id } = p as { action?: unknown; entry_id?: unknown }
  if (action !== 'pause' && action !== 'resume' && action !== 'stop') return null
  if (typeof entry_id !== 'string' || !entry_id.trim()) return null
  return { action, entry_id: entry_id.trim() }
}

/** Listens to notification button taps. Resolves an unlisten function (a no-op outside Tauri). */
export async function listenTimerNotificationActions(cb: (a: TimerNotificationAction) => void): Promise<() => void> {
  const t = tauri()
  if (!t || typeof t.transformCallback !== 'function') return () => undefined
  const handler = t.transformCallback((ev) => {
    const a = parseAction(ev)
    if (a) cb(a)
  })
  try {
    const eventId = await t.invoke('plugin:event|listen', { event: TIMER_NOTIFICATION_EVENT, target: { kind: 'Any' }, handler })
    return () => {
      try {
        const w = window as unknown as { __TAURI_EVENT_PLUGIN_INTERNALS__?: { unregisterListener?: (e: string, id: unknown) => void } }
        w.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener?.(TIMER_NOTIFICATION_EVENT, eventId)
      } catch {
        /* ignore */
      }
      void t.invoke('plugin:event|unlisten', { event: TIMER_NOTIFICATION_EVENT, eventId }).catch(() => undefined)
    }
  } catch (e) {
    console.debug('[cw] timer notification listener not attached', e)
    return () => undefined
  }
}

/**
 * Taps that happened before the WebView listened (if the shell keeps them).
 * Shells without the command resolve an empty list.
 */
export async function drainTimerNotificationActions(): Promise<TimerNotificationAction[]> {
  const t = tauri()
  if (!t) return []
  try {
    const res = await t.invoke('drain_timer_notification_actions')
    const list = Array.isArray(res) ? res : res && typeof res === 'object' && Array.isArray((res as { actions?: unknown }).actions) ? (res as { actions: unknown[] }).actions : []
    return list.map(parseAction).filter((a): a is TimerNotificationAction => a !== null)
  } catch {
    return []
  }
}
