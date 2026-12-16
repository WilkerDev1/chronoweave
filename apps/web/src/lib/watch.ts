// Whether a watch is already linked to this account, for the top bar, Ajustes and the
// watch dialog. Two sources, merged:
//  * active Wear OS sessions of the account (`GET /account/sessions`), on every platform;
//  * watches with ChronoWeave near this phone (`listConnectedWatches`), Android app only.
//
// Kept in memory and refreshed at most every few minutes; screens that show details ask
// for a fresh read. A failed read keeps what was known.

import { useSyncExternalStore } from 'react'
import { api, auth, serverBase } from './api'
import { autoPairWatch, flushOutbox, getState, onSignOut, pushWearNow, refreshAll } from './store'
import { isWearBridgeAvailable, listConnectedWatches } from './wearBridge'

export interface WatchStatus {
  /** At least one answer arrived for this account. */
  known: boolean
  linked: boolean
  /** A linked watch is within Bluetooth reach of this phone right now. */
  nearby: boolean
  /** Name of the main watch («Galaxy Watch 6 Classic»), when it has one. */
  name: string | null
  /** Last time a watch used its session. */
  lastSyncAt: string | null
  /** Wear OS sessions of the account. */
  count: number
}

const EMPTY: WatchStatus = { known: false, linked: false, nearby: false, name: null, lastSyncAt: null, count: 0 }
const MAX_AGE = 5 * 60_000

let status: WatchStatus = EMPTY
let checkedAt = 0
let inflight: Promise<WatchStatus> | null = null
let epoch = 0
const subs = new Set<() => void>()

function publish(next: WatchStatus) {
  status = next
  subs.forEach((s) => s())
}

function reset() {
  epoch++
  checkedAt = 0
  inflight = null
  publish(EMPTY)
}
onSignOut(reset)

const owner = () => `${auth.mode}|${serverBase()}|${auth.session?.user?.id ?? ''}`

async function read(): Promise<WatchStatus> {
  const prev = status
  const [sessions, watches] = await Promise.all([
    api.account.sessions().then(
      (list) => list.filter((s) => s.device_kind === 'wear' && !(Date.parse(s.expires_at) <= Date.now())),
      () => null,
    ),
    isWearBridgeAvailable() ? listConnectedWatches() : Promise.resolve([]),
  ])
  // The phone relays for any watch that runs the app, with or without its own session.
  const ready = watches.filter((w) => w.has_app)
  // A watch that showed up after sign-in (or a new one) joins this account without a tap.
  if (ready.length) void autoPairWatch()
  const near = ready.find((w) => w.is_nearby) ?? null
  if (sessions === null && !ready.length) return prev.known ? { ...prev, nearby: false } : prev
  const used = (s: { last_used_at?: string | null; created_at: string }) => s.last_used_at || s.created_at
  const latest = sessions?.length ? [...sessions].sort((a, b) => used(b).localeCompare(used(a)))[0] : null
  return {
    known: true,
    linked: ready.length > 0 || (sessions ? sessions.length > 0 : prev.linked),
    nearby: !!near,
    name: near?.display_name ?? latest?.device_name ?? ready[0]?.display_name ?? (sessions === null ? prev.name : null),
    lastSyncAt: latest ? used(latest) : sessions === null ? prev.lastSyncAt : null,
    count: sessions ? sessions.length : prev.count,
  }
}

/** Reads the watch status again unless it is recent; `force` skips the age check. */
export function refreshWatch(force = false): Promise<WatchStatus> {
  if (auth.mode !== 'remote' || !auth.session) return Promise.resolve(status)
  if (inflight) return inflight
  if (!force && Date.now() - checkedAt < MAX_AGE) return Promise.resolve(status)
  checkedAt = Date.now()
  const mine = epoch
  const who = owner()
  const p = read().then((next) => {
    // Signed out, or another account or server, while it was loading.
    if (mine !== epoch || who !== owner()) return status
    inflight = null
    publish(next)
    return next
  })
  inflight = p
  return p
}

export function getWatchStatus(): WatchStatus {
  return status
}

export function useWatchStatus(): WatchStatus {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => subs.delete(cb)
    },
    () => status,
  )
}

/**
 * «Sincronizar ahora»: sends what is pending, refetches, and on the phone hands the watch
 * a fresh snapshot over Bluetooth. `sent` reached the bridge; `server` means the server is
 * up to date and the watch picks it up on its own; `failed` when nothing could be synced.
 */
export async function syncWatchNow(): Promise<'sent' | 'server' | 'failed'> {
  await flushOutbox()
  await refreshAll()
  const s = getState().sync.status
  if (s === 'offline' || s === 'error') return 'failed'
  const pushed = await pushWearNow()
  const w = await refreshWatch(true)
  return pushed && w.nearby ? 'sent' : 'server'
}
