// Phone ↔ Wear OS bridge (Tauri Android only).
//
// The Android shell exposes `wear_*` commands (apps/desktop/src-tauri/src/mobile.rs)
// that hand data to the `wear-bridge` Kotlin module, which talks to the watch over
// the Wear Data Layer (Bluetooth). When the WebView signs in over HTTP, the bridge
// would otherwise never learn the token (`NO_CREDENTIALS`) nor receive snapshots.
//
// Every call is a safe no-op outside the Tauri shell, and the bridge switches itself
// off for the session after the first `unsupported_on_desktop` answer (Linux/Windows
// builds), so callers never need to check the platform.

import { computeGoalProgress, liveGoalProgress } from './analytics'
import { effectiveGoalFilter, isCombinedScope, normalizeGoal } from './scope'
import type { Catalog, Goal, GoalProgress, PomodoroSession, TimeEntry } from './types'

interface TauriInternals {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

export interface ConnectedWatch {
  id: string
  display_name: string
  is_nearby: boolean
  has_app: boolean
}

const UNSUPPORTED = 'unsupported_on_desktop'

let unsupported = false
/** Last credentials handed over, to skip identical repeats (every refresh, every boot). */
let lastCreds: string | null = null

function tauri(): TauriInternals | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals }
  return w.__TAURI_INTERNALS__ && typeof w.__TAURI_INTERNALS__.invoke === 'function' ? w.__TAURI_INTERNALS__ : null
}

function errorCode(e: unknown): string | undefined {
  if (e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string') return (e as { code: string }).code
  if (typeof e === 'string' && e.includes(UNSUPPORTED)) return UNSUPPORTED
  return undefined
}

/** `true` while the bridge may exist (inside Tauri and not yet refused as desktop). */
export function isWearBridgeAvailable(): boolean {
  return !unsupported && tauri() !== null
}

/**
 * Invokes a bridge command. Resolves `null` when there is no bridge (browser,
 * desktop shell) or the call failed; failures are logged at debug level only:
 * the watch is a convenience and must never break the phone UI.
 */
async function call<T>(cmd: string, args: Record<string, unknown>): Promise<T | null> {
  const t = unsupported ? null : tauri()
  if (!t) return null
  try {
    return (await t.invoke(cmd, args)) as T
  } catch (e) {
    if (errorCode(e) === UNSUPPORTED) unsupported = true
    else console.debug(`[cw] wear bridge ${cmd} failed`, e)
    return null
  }
}

function cleanServerUrl(serverUrl: string): string | null {
  const url = serverUrl.trim().replace(/\/+$/, '')
  return /^https?:\/\/[^/]/i.test(url) ? url : null
}

/**
 * Stores server URL + access token in the bridge (Android Keystore) so watch taps
 * reach the server even while the app is closed. Call on login, register, restore
 * and every token refresh. Identical repeats are skipped.
 */
export function syncWearCredentials(serverUrl: string, accessToken: string): void {
  const url = cleanServerUrl(serverUrl)
  if (!url || !accessToken || !isWearBridgeAvailable()) return
  const key = `${url}\n${accessToken}`
  if (key === lastCreds) return
  lastCreds = key
  void call<unknown>('wear_save_sync_creds', { server_url: url, access_token: accessToken }).then((res) => {
    // Let the next call retry if the bridge refused these credentials.
    if (res === null && lastCreds === key) lastCreds = null
  })
}

/** Sign-out / disabled account: the bridge forgets token, offline queue and cached snapshot. */
export function clearWearCredentials(): void {
  lastCreds = null
  if (!isWearBridgeAvailable()) return
  void call<unknown>('wear_clear_sync_creds', {})
}

/**
 * Sends a snapshot JSON to the connected watches: a `GET /api/v1/wear/snapshot` body, or the
 * optimistic one from `buildOfflineWearSnapshot` (`stale: true`). Resolves whether the bridge took it.
 */
export async function pushWearSnapshot(snapshotJson: string): Promise<boolean> {
  if (!snapshotJson || !isWearBridgeAvailable()) return false
  return (await call<unknown>('wear_push_snapshot', { snapshot_json: snapshotJson })) !== null
}

/**
 * «Vincular reloj» over Bluetooth: sends server URL + pairing code to nearby watches.
 * Resolves `{ reached }` (watches that got it) or `null` without a bridge.
 */
export async function pushWearPairConfig(
  serverUrl: string,
  pairingCode: string,
  ttlMs?: number,
): Promise<{ reached: number } | null> {
  const url = cleanServerUrl(serverUrl)
  if (!url || !pairingCode) return null
  const res = await call<{ reached?: unknown } | null>('wear_push_pair_config', {
    server_url: url,
    pairing_code: pairingCode,
    ...(typeof ttlMs === 'number' && ttlMs > 0 ? { ttl_ms: Math.round(ttlMs) } : {}),
  })
  if (!res || typeof res !== 'object') return null
  const reached = typeof res.reached === 'number' ? res.reached : 0
  return { reached }
}

/** Watches paired with this phone (empty without a bridge). */
export async function listConnectedWatches(): Promise<ConnectedWatch[]> {
  const res = await call<unknown>('wear_list_watches', {})
  const list = Array.isArray(res) ? res : res && typeof res === 'object' ? (res as { watches?: unknown }).watches : null
  if (!Array.isArray(list)) return []
  return list
    .filter((w): w is Record<string, unknown> => !!w && typeof w === 'object' && typeof (w as { id?: unknown }).id === 'string')
    .map((w) => ({
      id: w.id as string,
      display_name: typeof w.display_name === 'string' && w.display_name ? w.display_name : 'Reloj',
      is_nearby: w.is_nearby === true,
      has_app: w.has_app === true,
    }))
}

// ---------------------------------------------------------------------------
// Offline (BT-only) snapshot: the phone has no internet but the watch is still
// connected over Bluetooth. Built from the phone's own state so phone-side starts,
// pauses and stops (queued in the outbox) still reach the wrist immediately.
// ---------------------------------------------------------------------------

/** Same fallbacks as the server (`DEFAULT_PROJECT_COLOR`, `WEAR_MAX_*`). */
const DEFAULT_TIMER_COLOR = '#943B20'
const MAX_WEAR_PROJECTS = 12
const MAX_WEAR_TAGS = 12
const MAX_WEAR_GOALS = 5

export interface OfflineWearInput {
  now: number
  timers: TimeEntry[]
  /** Loaded entries (any range); only today's logged time is summed. */
  entries: TimeEntry[]
  catalog: Catalog
  goals: Goal[]
  progress: Record<string, GoalProgress>
  /** When `progress` was computed: with `tz` it ticks live while timers run (`liveGoalProgress`). */
  progressAt?: number
  /** Account timezone and week start, for live / locally computed goal progress. */
  tz?: string
  weekStart?: number
  pomodoro?: PomodoroSession | null
  /** Accent of the last server snapshot, else the preset's dark tone. */
  accentDarkHex?: string | null
  /** Ops still waiting in the phone outbox (shown as `pending_phone_actions`). */
  pendingOps: number
  /** `tmp-*` → server id map of the outbox. */
  idMap: Record<string, string>
  /** `tmp-*` creates still waiting in the outbox (queued or in flight). */
  pendingRefs: string[]
}

/**
 * What the phone knows about entries it created offline, for the bridge: watch taps on a
 * `tmp-*` timer are held until its server id is known, then sent rewritten (see
 * `PhoneEntryAliases` in the bridge). Attach to every snapshot pushed to the watch.
 */
export function phoneIdHints(idMap: Record<string, string>, pendingRefs: Iterable<string>): {
  phone_id_aliases: Record<string, string>
  phone_pending_refs: string[]
} {
  const aliases: Record<string, string> = {}
  for (const [tmp, real] of Object.entries(idMap)) if (tmp.startsWith('tmp-') && real && !real.startsWith('tmp-')) aliases[tmp] = real
  const pending = [...new Set(pendingRefs)].filter((id) => id.startsWith('tmp-') && !(id in aliases))
  return { phone_id_aliases: aliases, phone_pending_refs: pending }
}

function segmentMs(e: TimeEntry, now: number, from = -Infinity, to = Infinity): { total: number; closed: number; openSince: number | null } {
  let total = 0
  let closed = 0
  let openSince: number | null = null
  for (const seg of e.segments ?? []) {
    const a = Date.parse(seg.started_at)
    if (!Number.isFinite(a)) continue
    const endRaw = seg.ended_at ? Date.parse(seg.ended_at) : NaN
    const open = !seg.ended_at || !Number.isFinite(endRaw)
    const b = open ? now : endRaw
    if (open) openSince = a
    else closed += Math.max(0, b - a)
    total += Math.max(0, Math.min(b, to) - Math.max(a, from))
  }
  return { total, closed, openSince }
}

function localDayBounds(now: number): [number, number] {
  const d = new Date(now)
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
  return [start, end]
}

const PERIOD: Record<string, string> = { daily: 'day', weekly: 'week', monthly: 'month', custom: 'custom' }
const PERIOD_RANK: Record<string, number> = { daily: 0, weekly: 1, monthly: 2, custom: 3 }

function dedupeEntries(list: TimeEntry[]): TimeEntry[] {
  const seen = new Set<string>()
  return list.filter((e) => !seen.has(e.id) && !!seen.add(e.id))
}

/**
 * Optimistic `WearSnapshot` from the phone's local state, in the shape of
 * `GET /api/v1/wear/snapshot`, marked `stale: true` (not confirmed by the server).
 * Pure: unit-tested without a bridge.
 */
export function buildOfflineWearSnapshot(i: OfflineWearInput): Record<string, unknown> {
  const projects = new Map(i.catalog.projects.map((p) => [p.id, p]))
  const tags = new Map(i.catalog.tags.map((t) => [t.id, t]))
  const quick = new Map(i.catalog.quick_activities.map((q) => [q.id, q]))

  const active_timers = i.timers
    .filter((t) => t.state === 'running' || t.state === 'paused')
    .map((t) => {
      const p = t.project_id ? projects.get(t.project_id) : undefined
      const q = t.quick_activity_id ? quick.get(t.quick_activity_id) : undefined
      const tag = t.tag_ids?.length ? tags.get(t.tag_ids[0]) : undefined
      const name = t.description?.trim() ? t.description : p ? p.name : q ? q.name : tag ? `#${tag.name}` : ''
      const color = p?.color || q?.color || (tag?.color?.trim() ? tag.color : null) || DEFAULT_TIMER_COLOR
      const icon = q?.icon || p?.icon || tag?.icon || null
      const { total, closed, openSince } = segmentMs(t, i.now)
      const running = t.state === 'running' && openSince !== null
      return {
        entry_id: t.id,
        id: t.id,
        name,
        title: name,
        state: running ? 'running' : 'paused',
        elapsed_ms: total,
        accumulated_ms: running ? closed : total,
        ...(running ? { running_since_ms: openSince } : {}),
        color,
        ...(t.quick_activity_id ? { quick_activity_id: t.quick_activity_id } : {}),
        ...(icon ? { icon } : {}),
      }
    })

  const [dayStart, dayEnd] = localDayBounds(i.now)
  const seen = new Set<string>()
  let today_total_ms = 0
  for (const e of [...i.timers, ...i.entries]) {
    if (seen.has(e.id) || e.deleted_at || (e.kind && e.kind !== 'logged')) continue
    seen.add(e.id)
    today_total_ms += segmentMs(e, i.now, dayStart, dayEnd).total
  }

  const live = <T extends { archived?: boolean; deleted_at?: string | null }>(x: T) => !x.archived && !x.deleted_at
  const byName = (a: { name: string }, b: { name: string }) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  // Same order as the server: period (day → custom), all-time goals first, then by name.
  const goals = i.goals
    .filter(live)
    .map((g) => normalizeGoal(g))
    .sort(
      (a, b) =>
        (PERIOD_RANK[a.period] ?? 9) - (PERIOD_RANK[b.period] ?? 9) ||
        Number(a.scope.type !== 'all') - Number(b.scope.type !== 'all') ||
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    )
  // Only an all-time daily goal describes «today's total».
  const daily = goals.find((g) => g.period === 'daily' && g.scope.type === 'all' && !g.filter)
  const tz = i.tz
  const allEntries = dedupeEntries([...i.timers, ...i.entries])
  const goals_summary = goals.slice(0, MAX_WEAR_GOALS).flatMap((g) => {
    const base = i.progress[g.id]
    let p: GoalProgress | undefined = base
    if (tz) {
      // Ticks with running timers; a goal created offline (no server progress yet) is computed locally.
      p = base
        ? liveGoalProgress(g, base, i.timers, tz, i.weekStart ?? 1, i.now, i.progressAt ?? i.now)
        : computeGoalProgress(g, allEntries, tz, i.weekStart ?? 1, i.now)
    }
    if (!p) return []
    const f = effectiveGoalFilter(g)
    const combined = isCombinedScope(g)
    return [{
      id: g.id,
      name: g.name,
      actual_ms: Math.max(0, p.actual_seconds) * 1000,
      target_ms: Math.max(0, p.target_seconds) * 1000,
      pacing: p.pacing_status,
      ...(PERIOD[g.period] ? { period: PERIOD[g.period] } : {}),
      scope: g.scope,
      // Combined scope (additive, like the server): only when `scope` alone cannot say it.
      ...(combined && f.project_id ? { project_id: f.project_id } : {}),
      ...(combined && f.task_id ? { task_id: f.task_id } : {}),
      ...(combined && f.tag_ids.length ? { tag_ids: f.tag_ids } : {}),
      ...(combined && f.tag_match === 'all' ? { tag_match: 'all' } : {}),
    }]
  })
  // Quick Start offers what the goals measure first (the lists stay alphabetical).
  const goalProjects = new Set<string>()
  const goalTags = new Set<string>()
  for (const g of goals) {
    const f = effectiveGoalFilter(g)
    const pid = f.project_id ?? (f.task_id ? i.catalog.tasks.find((t) => t.id === f.task_id)?.project_id : undefined)
    if (pid) goalProjects.add(pid)
    for (const t of f.tag_ids) goalTags.add(t)
  }
  const pick = <T extends { id: string; name: string }>(list: T[], prio: Set<string>, max: number) =>
    list
      .filter(live as (x: T) => boolean)
      .sort((a, b) => Number(!prio.has(a.id)) - Number(!prio.has(b.id)) || byName(a, b))
      .slice(0, max)
      .sort(byName)

  const pomodoro = i.pomodoro && i.pomodoro.focus_seconds > 0
    ? {
        phase: i.pomodoro.phase,
        cycle_index: i.pomodoro.cycle_index,
        cycles_per_long_break: i.pomodoro.cycles_per_long_break,
        focus_seconds: i.pomodoro.focus_seconds,
        short_seconds: i.pomodoro.short_seconds,
        long_seconds: i.pomodoro.long_seconds,
        ...(i.pomodoro.entry_id ? { entry_id: i.pomodoro.entry_id } : {}),
        block_id: i.pomodoro.block_id,
        ...(i.pomodoro.due_at && Number.isFinite(Date.parse(i.pomodoro.due_at)) ? { due_at_ms: Date.parse(i.pomodoro.due_at) } : {}),
        paused: i.pomodoro.paused,
        remaining_seconds: Math.max(0, i.pomodoro.remaining_seconds),
      }
    : null

  const accent = typeof i.accentDarkHex === 'string' && /^#[0-9a-f]{6}$/i.test(i.accentDarkHex) ? i.accentDarkHex.toUpperCase() : null
  return {
    v: 1,
    server_time_ms: i.now,
    today_total_ms,
    ...(daily ? { daily_goal_target_ms: Math.max(0, daily.target_seconds) * 1000 } : {}),
    active_timers,
    quick_activities: i.catalog.quick_activities
      .filter((q) => q.pinned_to_wear && live(q))
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((q) => ({ id: q.id, name: q.name, color: q.color, ...(q.icon ? { icon: q.icon } : {}) })),
    goals_summary,
    projects: pick(i.catalog.projects, goalProjects, MAX_WEAR_PROJECTS)
      .map((p) => ({ id: p.id, name: p.name, color: p.color, ...(p.icon ? { icon: p.icon } : {}) })),
    tags: pick(i.catalog.tags, goalTags, MAX_WEAR_TAGS)
      .map((t) => ({ id: t.id, name: t.name, ...(t.color ? { color: t.color } : {}), ...(t.icon ? { icon: t.icon } : {}) })),
    ...(accent ? { accent_dark_hex: accent } : {}),
    ...(pomodoro ? { pomodoro } : {}),
    stale: true,
    pending_phone_actions: Math.max(0, i.pendingOps),
    ...phoneIdHints(i.idMap, i.pendingRefs),
  }
}

// ---------------------------------------------------------------------------
// Zero-tap watch pairing: signing in on the phone puts the watch on the same account.
// ---------------------------------------------------------------------------

export const AUTOPAIR_KEY = 'cw.watch.autopaired.v1'
export const AUTOPAIR_RETRY_MS = 60_000

export interface AutoPairRecord {
  user_id: string
  server_url: string
  /** Watches (Data Layer node ids) that got a code for this account. */
  watch_ids: string[]
  at: number
}

export interface AutoPairAccount {
  userId: string
  serverUrl: string
}

export type AutoPairResult = 'paired' | 'already' | 'no-watch' | 'skipped' | 'backoff' | 'failed'

export interface AutoPairDeps {
  /** The signed-in server account, or null (local mode, signed out, no bridge). */
  account: () => AutoPairAccount | null
  listWatches: () => Promise<ConnectedWatch[]>
  createPairCode: () => Promise<{ code: string; expires_at: string }>
  pushPairConfig: (serverUrl: string, code: string, ttlMs?: number) => Promise<{ reached: number } | null>
  /** Fresh snapshot for the watch right after pairing (best effort). */
  pushSnapshot: () => Promise<unknown> | void
  notify: (message: string) => void
  /** `false` while the phone knows it is offline: skip without starting the retry backoff. */
  online?: () => boolean
  read: () => AutoPairRecord | null
  write: (record: AutoPairRecord | null) => void
  now?: () => number
}

export function readAutoPairRecord(): AutoPairRecord | null {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(AUTOPAIR_KEY)
    const r = raw ? (JSON.parse(raw) as Partial<AutoPairRecord>) : null
    if (!r || typeof r.user_id !== 'string' || typeof r.server_url !== 'string' || !Array.isArray(r.watch_ids)) return null
    return { user_id: r.user_id, server_url: r.server_url, watch_ids: r.watch_ids.filter((x) => typeof x === 'string'), at: Number(r.at) || 0 }
  } catch {
    return null
  }
}

export function writeAutoPairRecord(record: AutoPairRecord | null): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (record) localStorage.setItem(AUTOPAIR_KEY, JSON.stringify(record))
    else localStorage.removeItem(AUTOPAIR_KEY)
  } catch {
    /* blocked storage: the next sign-in pairs again, which is harmless */
  }
}

const sameServer = (a: string, b: string) => a.trim().replace(/\/+$/, '').toLowerCase() === b.trim().replace(/\/+$/, '').toLowerCase()

/**
 * Builds the auto-pairer. `run()` pairs every connected watch that runs ChronoWeave with the
 * signed-in account when the `(user, server, watch)` it last paired differs: first sign-in,
 * another account, another server or a new watch. One run at a time; a failure waits
 * `AUTOPAIR_RETRY_MS` before the next try. Never throws: sign-in must not depend on the watch.
 */
export function createWatchAutoPairer(deps: AutoPairDeps) {
  const now = deps.now ?? Date.now
  let inflight: Promise<AutoPairResult> | null = null
  let retryAt = 0
  let retryFor = ''

  async function attempt(): Promise<AutoPairResult> {
    const who = deps.account()
    if (!who || !who.userId || !who.serverUrl) return 'skipped'
    const key = `${who.userId}\n${who.serverUrl}`
    if (deps.online && !deps.online()) return 'skipped'
    if (retryFor === key && now() < retryAt) return 'backoff'
    try {
      const watches = (await deps.listWatches()).filter((w) => w.has_app)
      if (!watches.length) return 'no-watch'
      const rec = deps.read()
      const covered = !!rec && rec.user_id === who.userId && sameServer(rec.server_url, who.serverUrl) && watches.every((w) => rec.watch_ids.includes(w.id))
      if (covered) return 'already'

      const pair = await deps.createPairCode()
      if (!pair || typeof pair.code !== 'string' || !pair.code) throw new Error('no pairing code')
      // Signed out or switched account while the code was minted: drop it.
      const still = deps.account()
      if (!still || still.userId !== who.userId || still.serverUrl !== who.serverUrl) return 'skipped'
      const ttl = Date.parse(pair.expires_at) - now()
      const res = await deps.pushPairConfig(who.serverUrl, pair.code, Number.isFinite(ttl) && ttl > 0 ? ttl : undefined)
      if (!res || res.reached <= 0) throw new Error('no watch reached')
      const after = deps.account()
      if (!after || after.userId !== who.userId || after.serverUrl !== who.serverUrl) return 'skipped'

      const keep = rec && rec.user_id === who.userId && sameServer(rec.server_url, who.serverUrl) ? rec.watch_ids : []
      deps.write({ user_id: who.userId, server_url: who.serverUrl, watch_ids: [...new Set([...keep, ...watches.map((w) => w.id)])], at: now() })
      retryFor = ''
      try {
        await deps.pushSnapshot()
      } catch {
        /* the watch syncs on its own after pairing */
      }
      deps.notify('Reloj vinculado automáticamente a tu cuenta')
      return 'paired'
    } catch {
      retryFor = key
      retryAt = now() + AUTOPAIR_RETRY_MS
      return 'failed'
    }
  }

  return {
    run(): Promise<AutoPairResult> {
      if (!inflight) inflight = attempt().finally(() => (inflight = null))
      return inflight
    },
    /** Sign-out: forget what was paired and any pending backoff. */
    reset(): void {
      retryAt = 0
      retryFor = ''
      deps.write(null)
    },
  }
}

/** Test hook: forget the cached state (e.g. between unit tests). */
export function resetWearBridgeForTests(): void {
  unsupported = false
  lastCreds = null
}
