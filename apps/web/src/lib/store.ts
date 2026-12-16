// Global app store + sync engine.
//  * optimistic mutations with rollback-by-refetch on rejection;
//  * offline outbox (localStorage) with temp-id remapping and retry;
//  * SSE live invalidation for cross-device sync;
//  * cached snapshot so local work stays visible after any failure.
import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  ApiError,
  api,
  auth,
  detectTauriServer,
  errorMessage,
  isApiError,
  isNetworkError,
  isUnexpectedResponse,
  openEvents,
  request,
  resyncWearCredentials,
  serverBase,
  type LiveStatus,
  type Method,
} from './api'
import {
  normalizeAttachment,
  normalizeCatalog,
  normalizeEntries,
  normalizeEntry,
  normalizeGoals,
  normalizePomodoro,
  normalizePomodoroState,
  normalizeProgress,
  normalizeSettings,
  normalizeStartPomodoro,
  normalizeStartResponse,
  normalizeUser,
} from './normalize'
import { storage, uid, type StoredSession } from './storage'
import {
  WAITING_ON_CREATE,
  createdId,
  enqueueOp,
  flushQueue,
  isQueuedCreate,
  isRetryableError,
  opTmpRefs,
  opTouches,
  pathIds,
  readIdMap,
  readOutbox,
  recordIdMapping,
  remapString,
  remapValue,
  resolveId,
  type DropReason,
  type NewOutboxOp,
  type OutboxOp,
} from './outbox'
import { clearAttachmentCache } from './attachmentCache'
import { reconcileActiveEntries, reconcileRange } from './reconcile'
import {
  ONGOING_EVENT,
  buildTimerNotificationState,
  drainTimerNotificationActions,
  hasNativeNotifications,
  isOngoingNotificationEnabled,
  listenTimerNotificationActions,
  requestNotificationPermission,
  syncTimerNotification,
  type TimerNotificationAction,
} from './notifications'
import {
  DEFAULT_POMODORO_CYCLES,
  applyTimePatch,
  elapsedMs,
  entryEnd,
  isActive,
  localPause,
  localResume,
  localStop,
  pomodoroReset,
  pomodoroSettleIdle,
  pomodoroSkipBreak,
  pomodoroStartBreak,
  pomodoroSyncEntry,
  splitAtError,
  stopAtError,
} from './timer'
import { fmtDuration } from './time'
import {
  DEFAULT_SETTINGS,
  EMPTY_CATALOG,
  type AttachmentMeta,
  type Catalog,
  type CreateEntryInput,
  type Goal,
  type GoalInput,
  type GoalProgress,
  type PatchEntryInput,
  type PomodoroSession,
  type SplitEntryResult,
  type StartPomodoroInput,
  type StartTimerInput,
  type ThemeMode,
  type TimeEntry,
  type User,
  type UserSettings,
} from './types'
import { localBackend } from './localBackend'
import { optimisticGoal, patchedGoal, remapGoalIds, remapProgressIds, upsertGoal, withoutGoal } from './goalState'
import { ACCENT_PRESETS, applyAppearance, loadCachedAppearance, saveCachedAppearance, type AppearanceInput, type CachedAppearance } from './theme'
import {
  buildOfflineWearSnapshot,
  createWatchAutoPairer,
  isWearBridgeAvailable,
  listConnectedWatches,
  phoneIdHints,
  pushWearPairConfig,
  pushWearSnapshot,
  readAutoPairRecord,
  writeAutoPairRecord,
  type AutoPairResult,
} from './wearBridge'

export type SyncStatus = 'synced' | 'syncing' | 'offline' | 'error' | 'conflict' | 'local'

export interface SyncState {
  status: SyncStatus
  pending: number
  lastSyncAt: string | null
  message?: string
  live: LiveStatus
}

export interface Snack {
  id: number
  message: string
  actionLabel?: string
  action?: () => void
  tone?: 'error'
}

export interface AppState {
  phase: 'boot' | 'auth' | 'ready'
  user: User | null
  catalog: Catalog
  timers: TimeEntry[]
  entries: Record<string, TimeEntry>
  settings: UserSettings
  goals: Goal[]
  progress: Record<string, GoalProgress>
  /**
   * When `progress` was computed (epoch ms; 0 = unknown). `liveGoalProgress`
   * adds only what running timers did after it, so nothing is counted twice.
   */
  progressAt: number
  sync: SyncState
  dataVersion: number
  snack: Snack | null
  busy: Record<string, boolean>
  /** Current guided Pomodoro session of the account (server-authoritative; see types.ts). */
  pomodoro: PomodoroSession | null
  /** `false` when the server has no `/pomodoro` routes (older build): show the limit before starting. */
  pomodoroSupported: boolean
}

/**
 * Hydrates `cw.cache.v1` defensively: every record is shape-checked and invalid
 * ones are discarded, so a corrupted snapshot (e.g. a `{started, stopped}`
 * object written by an older build) can never crash the first render.
 */
function hydrateCache() {
  let raw: unknown = null
  try {
    raw = storage.getCache()
  } catch {
    raw = null
  }
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const timers = normalizeEntries(c.timers).filter(isActive)
  const entries = normalizeEntries(c.entries).filter((e) => !e.deleted_at)
  const dropped =
    (Array.isArray(c.timers) ? c.timers.length - timers.length : 0) + (Array.isArray(c.entries) ? c.entries.length - entries.length : 0)
  if (dropped > 0) console.warn(`[cw] Se descartaron ${dropped} registros dañados de la caché local.`)
  return {
    user: normalizeUser(c.user),
    catalog: normalizeCatalog(c.catalog),
    timers,
    entries,
    settings: normalizeSettings<UserSettings>(c.settings),
    goals: normalizeGoals(c.goals),
    progress: normalizeProgress(c.progress),
    progressAt: typeof c.progressAt === 'number' && Number.isFinite(c.progressAt) ? c.progressAt : 0,
    pomodoro: normalizePomodoro(c.pomodoro),
    pomodoroSupported: c.pomodoroSupported !== false,
  }
}

const cached = hydrateCache()

let state: AppState = {
  phase: 'boot',
  user: cached.user,
  catalog: cached.catalog,
  timers: cached.timers,
  entries: Object.fromEntries(cached.entries.map((e) => [e.id, e])),
  settings: { ...DEFAULT_SETTINGS, ...cached.settings },
  goals: cached.goals,
  progress: Object.fromEntries(cached.progress.map((p) => [p.goal_id, p])),
  progressAt: cached.progressAt,
  sync: { status: 'syncing', pending: readOutbox().length, lastSyncAt: storage.getLastSync(), live: 'closed' },
  dataVersion: 0,
  snack: null,
  busy: {},
  pomodoro: cached.pomodoro,
  pomodoroSupported: cached.pomodoroSupported,
}

const listeners = new Set<() => void>()
let persistTimer: ReturnType<typeof setTimeout> | undefined
/** Fires when the running focus block or break is due (see `schedulePomodoroWake`). */
let pomodoroWake: ReturnType<typeof setTimeout> | undefined

function set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
  const p = typeof patch === 'function' ? patch(state) : patch
  const prev = state
  state = { ...state, ...p }
  if (state.pomodoro !== prev.pomodoro) schedulePomodoroWake(state.pomodoro)
  if (state.settings !== prev.settings) onSettingsChanged()
  if (state.timers !== prev.timers || state.phase !== prev.phase || state.catalog !== prev.catalog) scheduleTimerNotificationSync()
  listeners.forEach((l) => l())
  clearTimeout(persistTimer)
  persistTimer = setTimeout(persist, 400)
}

function persist() {
  if (state.phase !== 'ready') return
  // Keep a bounded snapshot: the most recent 1500 entries are plenty offline.
  const entries = Object.values(state.entries)
    .sort((a, b) => b.start_time.localeCompare(a.start_time))
    .slice(0, 1500)
  storage.setCache({
    user: state.user,
    catalog: state.catalog,
    timers: state.timers,
    entries,
    settings: state.settings,
    goals: state.goals,
    progress: Object.values(state.progress),
    progressAt: state.progressAt,
    pomodoro: state.pomodoro,
    pomodoroSupported: state.pomodoroSupported,
  })
}

export function getState() {
  return state
}

export function useApp(): AppState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => state,
  )
}

/** Re-renders on an interval; elapsed values are derived from timestamps. */
export function useNow(intervalMs = 1000, enabled = true): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return
    const tick = () => setNow(Date.now())
    const id = setInterval(tick, intervalMs)
    const vis = () => document.visibilityState === 'visible' && tick()
    document.addEventListener('visibilitychange', vis)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', vis)
    }
  }, [intervalMs, enabled])
  return now
}

// ---------------------------------------------------------------------------
// Snackbar
// ---------------------------------------------------------------------------

let snackSeq = 0
export function showSnack(message: string, opts: Omit<Snack, 'id' | 'message'> = {}) {
  set({ snack: { id: ++snackSeq, message, ...opts } })
}
export function dismissSnack(id?: number) {
  if (!id || state.snack?.id === id) set({ snack: null })
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

let mql: MediaQueryList | null = null
// The light/dark mode stays a per-device choice (`storage.getTheme`); accent and
// density follow the account (server settings, cached per account).
let themeMode: ThemeMode = storage.getTheme()
/** Per-account cached look, used until the account's settings arrive. */
let pendingLook: CachedAppearance | null = null

/** Cache key of the signed-in account (`local` for device-only mode). */
function appearanceKey(): string {
  if (auth.mode === 'local') return 'local'
  return auth.session?.user?.id ?? state.user?.id ?? ''
}

function currentLook(): AppearanceInput {
  if (pendingLook) return { ...pendingLook, themeMode }
  const s = state.settings
  return { themeMode, accentPreset: s.accent_preset, customAccentHex: s.custom_accent_hex, density: s.density }
}

function paintTheme() {
  try {
    applyAppearance(currentLook())
  } catch {
    /* never block rendering on the theme */
  }
}

/** Loads the cached look of the current account (before the first render or right after sign-in). */
function adoptCachedLook() {
  pendingLook = loadCachedAppearance(appearanceKey())
  paintTheme()
}

/** Settings changed (server copy, optimistic save): repaint and remember the look for this account. */
function onSettingsChanged() {
  pendingLook = null
  paintTheme()
  const key = appearanceKey()
  if (!key || state.phase !== 'ready') return
  const s = state.settings
  saveCachedAppearance(key, {
    themeMode,
    accentPreset: s.accent_preset ?? undefined,
    customAccentHex: s.custom_accent_hex ?? null,
    density: s.density ?? undefined,
  })
}

export function initTheme() {
  try {
    mql = window.matchMedia('(prefers-color-scheme: dark)')
    mql.addEventListener('change', paintTheme)
  } catch {
    mql = null
  }
  adoptCachedLook()
}

export function getThemeMode() {
  return themeMode
}

export function setThemeMode(mode: ThemeMode, persistRemote = true) {
  themeMode = mode
  storage.setTheme(mode)
  paintTheme()
  listeners.forEach((l) => l())
  if (persistRemote && state.phase === 'ready' && state.settings.theme_mode !== mode) void saveSettings({ theme_mode: mode }, true)
}

// ---------------------------------------------------------------------------
// Entry & catalog bookkeeping
// ---------------------------------------------------------------------------

/** Inserts or replaces an entry. Malformed payloads are ignored (returns null). */
function upsertEntry(raw: unknown, replaceId?: string): TimeEntry | null {
  const e = normalizeEntry(raw)
  if (!e) {
    console.warn('[cw] Registro con formato inesperado ignorado', raw)
    return null
  }
  set((s) => {
    const entries = { ...s.entries }
    if (replaceId && replaceId !== e.id) delete entries[replaceId]
    if (e.deleted_at) delete entries[e.id]
    else entries[e.id] = e
    let timers = s.timers.filter((t) => t.id !== e.id && t.id !== replaceId)
    if (isActive(e)) {
      const idx = s.timers.findIndex((t) => t.id === e.id || t.id === replaceId)
      timers = [...timers]
      timers.splice(idx < 0 ? timers.length : idx, 0, e)
    }
    // The linked focus block follows its entry (pause, resume, early stop, discard).
    let pomodoro = s.pomodoro
    if (pomodoro && replaceId && pomodoro.entry_id === replaceId) pomodoro = { ...pomodoro, entry_id: e.id }
    if (pomodoro && pomodoro.entry_id === e.id) pomodoro = pomodoroSyncEntry(pomodoro, e)
    return { entries, timers, pomodoro }
  })
  return e
}

function removeEntryLocal(id: string) {
  set((s) => {
    const entries = { ...s.entries }
    delete entries[id]
    // Discarding the focus entry cancels the block (no cycle counted).
    const pomodoro = s.pomodoro?.phase === 'focus' && s.pomodoro.entry_id === id ? pomodoroSettleIdle(s.pomodoro) : s.pomodoro
    return { entries, timers: s.timers.filter((t) => t.id !== id), pomodoro }
  })
}

const linkedToPomodoro = (id: string) => state.pomodoro?.entry_id === id

export function findEntry(id: string): TimeEntry | undefined {
  return state.entries[id] ?? state.timers.find((t) => t.id === id)
}

/**
 * Makes an entry fetched outside the loaded ranges (e.g. an old or upcoming
 * block from a project Bitácora) known to the store so the shared editor can
 * open it. A fresher local copy is never overwritten.
 */
export function rememberEntry(e: TimeEntry) {
  if (!findEntry(e.id)) upsertEntry(e)
}

export function entriesBetween(s: AppState, from: number, to: number): TimeEntry[] {
  const map = new Map<string, TimeEntry>()
  for (const e of Object.values(s.entries)) map.set(e.id, e)
  for (const t of s.timers) map.set(t.id, t)
  const now = Date.now()
  return [...map.values()].filter((e) => !e.deleted_at && Date.parse(e.start_time) < to && entryEnd(e, now) > from)
}

// ---------------------------------------------------------------------------
// Sync engine
// ---------------------------------------------------------------------------

function setSync(patch: Partial<SyncState>) {
  set((s) => ({ sync: { ...s.sync, ...patch } }))
}

let refreshInFlight: Promise<void> | null = null

export function refreshAll(): Promise<void> {
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = (async () => {
    const local = auth.mode === 'local'
    if (!local) setSync({ status: 'syncing' })
    try {
      const [catalog, timers, settings, goals] = await Promise.all([api.catalog(), api.timers(), api.settings(), api.goals()])
      const settingsMerged = { ...DEFAULT_SETTINGS, ...settings }
      let progress: GoalProgress[] | null = null
      let progressAt = 0
      try {
        const asked = Date.now()
        progress = await api.goalProgress(settingsMerged.timezone)
        progressAt = asked
      } catch (e) {
        if (isNetworkError(e)) throw e
      }
      // Keep optimistic, not-yet-acknowledged timers visible, but only while something
      // still backs them: a queued (or in-flight) start for a `tmp-*` timer, or a queued
      // op on a server timer. A timer the server already stopped or removed is not
      // brought back as a ghost.
      const queued = readOutbox()
      const pendingTimers = state.timers.filter((t) => {
        if (!t._pending) return false
        if (t.id.startsWith('tmp-')) return inFlightCreates.has(t.id) || isQueuedCreate(t.id, queued)
        return queued.some((op) => opTouches(op, t.id))
      })
      set((s) => {
        // Active entries the server no longer lists (stopped or deleted elsewhere) are
        // pruned unless local work still backs them; completed copies come back with
        // the next range load.
        const keep = backedIds(Object.values(s.entries), queued)
        for (const p of pendingTimers) keep.add(p.id)
        const entries = reconcileActiveEntries(s.entries, timers, keep)
        // Goals created offline stay visible while their create is queued or in flight.
        const pendingGoals = s.goals.filter(
          (g) => g.id.startsWith('tmp-') && (inFlightCreates.has(g.id) || isQueuedCreate(g.id, queued)) && !goals.some((x) => x.id === g.id),
        )
        return {
          catalog: { ...EMPTY_CATALOG, ...catalog },
          timers: [...timers, ...pendingTimers.filter((p) => !timers.some((t) => t.id === p.id))],
          entries,
          settings: settingsMerged,
          goals: [...goals, ...pendingGoals],
          ...(progress
            ? { progress: Object.fromEntries(progress.map((p) => [p.goal_id, p])), progressAt }
            : { progress: {}, progressAt: 0 }),
          dataVersion: s.dataVersion + 1,
        }
      })
      if (settingsMerged.theme_mode !== themeMode && !local) setThemeMode(settingsMerged.theme_mode, false)
      await refreshPomodoro()
      scheduleWearPush()
      const at = new Date().toISOString()
      storage.setLastSync(at)
      setSync(
        local
          ? { status: 'local', lastSyncAt: at, message: undefined }
          : { status: state.sync.pending ? 'offline' : 'synced', lastSyncAt: at, message: undefined },
      )
    } catch (e) {
      setSync({ status: isNetworkError(e) ? 'offline' : 'error', message: errorMessage(e) })
    } finally {
      refreshInFlight = null
    }
  })()
  return refreshInFlight
}

export async function refreshProgress() {
  try {
    const asked = Date.now()
    const progress = await api.goalProgress(state.settings.timezone)
    set({ progress: Object.fromEntries(progress.map((p) => [p.goal_id, p])), progressAt: asked })
  } catch {
    /* keep last known progress */
  }
}

/** Fetches entries overlapping [from, to) and reconciles the cache for that window. */
export async function loadEntries(from: number, to: number): Promise<void> {
  try {
    const list = await api.entries(new Date(from).toISOString(), new Date(to).toISOString())
    const queued = readOutbox()
    set((s) => ({ entries: reconcileRange(s.entries, list, from, to, s.timers, backedIds(Object.values(s.entries), queued)) }))
  } catch (e) {
    if (isNetworkError(e)) setSync({ status: 'offline', message: errorMessage(e) })
    else setSync({ status: 'error', message: errorMessage(e) })
  }
}

// Outbox ----------------------------------------------------------------------
//
// The queue itself lives in ./outbox (durable, re-read on every change, ids kept
// remapped on disk). Here: what the app shows while it drains.

/** `tmp-*` ids whose create request is on its way right now (outside the queue). */
const inFlightCreates = new Set<string>()

/** Ids of optimistic records local work still backs: an in-flight or queued create, or a queued op. */
function backedIds(list: TimeEntry[], queued: OutboxOp[]): Set<string> {
  const ids = new Set<string>()
  for (const e of list) {
    if (!e._pending) continue
    const backed = e.id.startsWith('tmp-')
      ? inFlightCreates.has(e.id) || isQueuedCreate(e.id, queued)
      : queued.some((op) => opTouches(op, e.id))
    if (backed) ids.add(e.id)
  }
  return ids
}

function enqueue(op: NewOutboxOp, why: 'offline' | 'waiting') {
  enqueueOp(op)
  const pending = readOutbox().length
  setSync(why === 'offline' ? { pending, status: 'offline' } : { pending, status: state.sync.status === 'offline' ? 'offline' : 'syncing' })
  // A change kept for later still reaches a Bluetooth-connected watch right away (optimistic snapshot).
  scheduleWearPush()
}

/** The local copy of a record created offline takes its server id (queued ops were remapped on disk). */
function adoptServerId(tmpId: string, realId: string) {
  const e = findEntry(tmpId)
  if (e) upsertEntry({ ...e, id: realId }, tmpId)
  set((s) => {
    let changed = false
    const catalog = { ...s.catalog }
    for (const kind of Object.keys(PATHS) as CatalogKind[]) {
      const list = s.catalog[kind] as Array<{ id: string }>
      if (!list.some((x) => x.id === tmpId)) continue
      changed = true
      ;(catalog as Record<string, unknown>)[kind] = list.map((x) => (x.id === tmpId ? { ...x, id: realId } : x))
    }
    // Goals: their own temp id, and any project / task / tag they reference.
    const goals = remapGoalIds(s.goals, tmpId, realId)
    const progress = remapProgressIds(s.progress, tmpId, realId)
    return {
      ...(changed ? { catalog } : {}),
      ...(goals !== s.goals ? { goals } : {}),
      ...(progress !== s.progress ? { progress } : {}),
    }
  })
}

function reportDrop(op: OutboxOp, reason: DropReason, e?: unknown) {
  console.warn(`[cw] Outbox: se descartó «${op.label}» (${reason})`, op.method, op.path, e ?? '')
  if (reason === 'stale') return
  const msg =
    reason === 'orphan'
      ? `No se pudo sincronizar «${op.label}»: el registro que modificaba no llegó a crearse en el servidor.`
      : `No se pudo sincronizar «${op.label}»: ${errorMessage(e)}`
  showSnack(msg, { tone: 'error' })
  setSync({ status: 'conflict', message: msg })
}

const POMODORO_TRANSITION = /^\/pomodoro\/(?:break|skip|reset)$/

let flushing: Promise<void> | null = null
let flushAgain = false

/**
 * Sends the queued changes in order. Concurrent callers share the run in flight
 * (and a call made during it schedules one more pass), so awaiting it means the
 * queue was tried at least once after the call.
 */
export function flushOutbox(): Promise<void> {
  if (auth.mode !== 'remote') return Promise.resolve()
  if (flushing) {
    flushAgain = true
    return flushing
  }
  flushing = (async () => {
    try {
      do {
        flushAgain = false
        await flushPass()
      } while (flushAgain && auth.mode === 'remote' && readOutbox().length > 0)
    } finally {
      flushing = null
    }
  })()
  return flushing
}

async function flushPass(): Promise<void> {
  if (!readOutbox().length) {
    if (state.sync.status === 'offline') await refreshAll()
    return
  }
  setSync({ status: 'syncing' })
  // Med 5: a Pomodoro break/skip/reset replayed late must not act on a newer block.
  let pomodoroReplayed = false
  const res = await flushQueue({
    send: (op) => request<unknown>(op.method as Method, op.path, { body: op.body }),
    inFlight: (t) => inFlightCreates.has(t),
    guard: async (op) => {
      if (!POMODORO_TRANSITION.test(op.path)) return true
      const b = (op.body ?? {}) as { at?: unknown; block_id?: unknown }
      if (typeof b.block_id !== 'string' || pomodoroReplayed) return true
      const session = await api.pomodoro()
      return !!session && session.block_id === b.block_id
    },
    onDone: (op, _res, realId) => {
      if (op.tempId && realId) adoptServerId(op.tempId, realId)
      if (op.path.startsWith('/pomodoro/')) pomodoroReplayed = true
    },
    onDrop: reportDrop,
    onProgress: (pending) => setSync({ pending }),
  })
  if (!res.done) {
    const e = res.blockedBy
    if (isApiError(e) && e.code === WAITING_ON_CREATE) setSync({ status: 'syncing', pending: readOutbox().length })
    else if (isNetworkError(e)) setSync({ status: 'offline', message: errorMessage(e), pending: readOutbox().length })
    else setSync({ status: 'error', message: `${errorMessage(e)} Se reintentará.`, pending: readOutbox().length })
    return
  }
  // Optimistic temp records no queued or in-flight create still owns: the refetch brings the real ones.
  const ops = readOutbox()
  const owned = (id: string) => inFlightCreates.has(id) || isQueuedCreate(id, ops)
  set((s) => {
    const entries = Object.fromEntries(Object.entries(s.entries).filter(([id]) => !id.startsWith('tmp-') || owned(id)))
    return { entries, timers: s.timers.filter((t) => !t.id.startsWith('tmp-') || owned(t.id)) }
  })
  await refreshAll()
  set((s) => ({ dataVersion: s.dataVersion + 1 }))
}

/** Changes still waiting for the server (remote mode). */
export function pendingChanges(): number {
  return auth.mode === 'remote' ? readOutbox().length : 0
}

/**
 * Before a sign-out: try to send what is queued. Resolves with how many changes
 * would still be lost (0 when everything reached the server, or in local mode).
 */
export async function flushBeforeSignOut(): Promise<number> {
  if (auth.mode !== 'remote' || !readOutbox().length) return 0
  try {
    await flushOutbox()
  } catch {
    /* reported by the sync state */
  }
  return readOutbox().length
}

interface MutateOptions<T> {
  label: string
  method: Exclude<Method, 'GET'>
  path: string
  body?: unknown
  /**
   * Body stored in the offline outbox instead of `body`: carries the instant the
   * user acted (`at`, `started_at`) so a later replay keeps the real time.
   */
  queueBody?: unknown
  tempId?: string
  optimistic?: () => void
  commit?: (res: T) => void
  queueable?: boolean
  quiet?: boolean
}

async function mutate<T>(o: MutateOptions<T>): Promise<T | undefined> {
  o.optimistic?.()
  const remote = auth.mode === 'remote'
  let path = o.path
  let body = o.body
  let queueBody = o.queueBody ?? o.body
  if (remote) {
    // Records created offline that already reached the server go by their real id.
    const map = readIdMap()
    path = remapString(path, map)
    body = remapValue(body, map)
    queueBody = remapValue(queueBody, map)
    // A raw `tmp-*` id never goes to the server, and a change never overtakes queued
    // changes to the same record: both wait in the outbox, in order.
    const waiting = opTmpRefs({ path, body, tempId: o.tempId }).length > 0
    const queued = readOutbox()
    const behind = waiting || (queued.length > 0 && pathIds(path).some((id) => queued.some((op) => opTouches(op, id))))
    if (behind) {
      if (o.queueable === false) {
        const err = new ApiError(409, 'Espera a que el registro se sincronice.', 'pending')
        showSnack(`${o.label}: ${err.message}`, { tone: 'error' })
        throw err
      }
      enqueue({ method: o.method, path, body: queueBody, tempId: o.tempId, label: o.label }, 'waiting')
      void flushOutbox()
      return undefined
    }
  }
  if (o.tempId) inFlightCreates.add(o.tempId)
  try {
    const res = await request<T>(o.method, path, { body })
    if (remote && o.tempId) {
      const realId = createdId(res)
      if (realId) recordIdMapping(o.tempId, realId)
    }
    o.commit?.(res)
    // Timers, favorites, goals, Pomodoro and appearance all mutate through here.
    scheduleWearPush()
    // Changes made meanwhile to this record waited in the outbox: send them now.
    if (remote && o.tempId && readOutbox().length) void flushOutbox()
    return res
  } catch (e) {
    if (remote && o.queueable !== false && isRetryableError(e)) {
      enqueue({ method: o.method, path, body: queueBody, tempId: o.tempId, label: o.label }, 'offline')
      if (!o.quiet)
        showSnack(
          isNetworkError(e)
            ? 'Sin conexión: el cambio queda pendiente y se sincronizará solo.'
            : 'El servidor no está disponible: el cambio queda pendiente y se reintentará.',
        )
      return undefined
    }
    showSnack(`${o.label}: ${errorMessage(e)}`, { tone: 'error' })
    void refreshAll()
    throw e
  } finally {
    if (o.tempId) inFlightCreates.delete(o.tempId)
  }
}

const withBusy = async <T>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
  if (state.busy[key]) return undefined
  set((s) => ({ busy: { ...s.busy, [key]: true } }))
  try {
    return await fn()
  } finally {
    set((s) => {
      const busy = { ...s.busy }
      delete busy[key]
      return { busy }
    })
  }
}

// ---------------------------------------------------------------------------
// Native live timer notification (Android; see lib/notifications.ts)
// ---------------------------------------------------------------------------

let notifSyncTimer: ReturnType<typeof setTimeout> | undefined
/** Active timers in the last state sent: 0 → n asks for the permission (once per device). */
let notifActiveCount = 0
let notifReady = false
const earlyNotifActions: TimerNotificationAction[] = []

function notificationTitle(t: TimeEntry): string | null {
  const text = t.description?.trim()
  if (text) return text
  const qa = t.quick_activity_id ? state.catalog.quick_activities.find((q) => q.id === t.quick_activity_id) : undefined
  if (qa?.name) return qa.name
  const project = t.project_id ? state.catalog.projects.find((p) => p.id === t.project_id) : undefined
  return project?.name ?? null
}

function scheduleTimerNotificationSync() {
  if (!notifReady) return
  clearTimeout(notifSyncTimer)
  notifSyncTimer = setTimeout(() => syncTimerNotificationNow(), 60)
}

/** Sends the active timers to the Android notification now (`force` resends an identical state). */
export function syncTimerNotificationNow(force = false) {
  if (!hasNativeNotifications()) return
  clearTimeout(notifSyncTimer)
  const timers = state.phase === 'ready' ? state.timers : []
  const enabled = isOngoingNotificationEnabled()
  const next = buildTimerNotificationState(timers, enabled, Date.now(), elapsedMs, notificationTitle)
  // The first timer started with the notification on asks for the permission, once per device.
  if (enabled && next.running_count > 0 && notifActiveCount === 0) void requestNotificationPermission(true)
  notifActiveCount = next.running_count
  void syncTimerNotification(next, force)
}

/** «Pausar / Reanudar / Detener» tapped on the notification. */
async function onTimerNotificationAction(a: TimerNotificationAction) {
  if (state.phase === 'boot') {
    earlyNotifActions.push(a)
    return
  }
  if (state.phase !== 'ready') return
  // The notification may still carry the tmp-* id of a start that has since synced.
  let id = findEntry(a.entry_id) ? a.entry_id : resolveId(a.entry_id)
  let e = findEntry(id)
  if (!e) {
    await refreshAll()
    id = findEntry(id) ? id : resolveId(id)
    e = findEntry(id)
  }
  try {
    if (e && isActive(e)) {
      if (a.action === 'pause' && e.state === 'running') await pauseTimer(id)
      else if (a.action === 'resume' && e.state === 'paused') await resumeTimer(id)
      else if (a.action === 'stop') await stopTimer(id)
    }
  } catch {
    /* the store already reported it */
  }
  // The native side changed its own buttons: always resend the real state.
  syncTimerNotificationNow(true)
}

async function drainEarlyNotificationActions() {
  for (const a of earlyNotifActions.splice(0)) await onTimerNotificationAction(a)
}

/** Listener, early taps and the «cw.notif.ongoing» switch. Called once from boot(). */
async function initTimerNotifications() {
  if (notifReady || !hasNativeNotifications()) return
  notifReady = true
  window.addEventListener(ONGOING_EVENT, (ev) => {
    const enabled = (ev as CustomEvent<{ enabled?: boolean }>).detail?.enabled === true
    syncTimerNotificationNow(true)
    if (!enabled) return
    // An explicit switch in Ajustes asks again (Android itself stops prompting after two refusals).
    void requestNotificationPermission(false).then((granted) => {
      if (granted === false) showSnack('Android tiene bloqueadas las notificaciones de ChronoWeave. Actívalas en los ajustes del sistema para ver el temporizador.')
      syncTimerNotificationNow(true)
    })
  })
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && syncTimerNotificationNow(true))
  await listenTimerNotificationActions((a) => void onTimerNotificationAction(a))
  // Taps made before this WebView listened (held until boot has loaded the timers).
  for (const a of await drainTimerNotificationActions()) await onTimerNotificationAction(a)
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

let stopEvents: (() => void) | null = null
let invalidateTimer: ReturnType<typeof setTimeout> | undefined
let wearPushTimer: ReturnType<typeof setTimeout> | undefined
let wearPushSeq = 0

/** Accent of the last server wear snapshot (the offline snapshot reuses it). */
let lastWearAccent: string | null = null

/** `tmp-*` creates the server has not answered yet: queued, in flight, or still shown as a timer. */
function wearPendingRefs(): string[] {
  const refs = new Set<string>(inFlightCreates)
  for (const op of readOutbox()) if (op.tempId) refs.add(op.tempId)
  for (const t of state.timers) if (t.id.startsWith('tmp-')) refs.add(t.id)
  return [...refs]
}

/** Optimistic snapshot of the phone's own state, for a watch reached over Bluetooth while offline. */
export function offlineWearSnapshotJson(now = Date.now()): string {
  const preset = state.settings.accent_preset ?? 'copper_ember'
  const accent = lastWearAccent ?? (preset === 'custom' ? null : (ACCENT_PRESETS.find((p) => p.id === preset)?.dark ?? null))
  return JSON.stringify(
    buildOfflineWearSnapshot({
      now,
      timers: state.timers,
      entries: Object.values(state.entries),
      catalog: state.catalog,
      goals: state.goals,
      progress: state.progress,
      progressAt: state.progressAt || undefined,
      tz: state.settings.timezone,
      weekStart: state.settings.week_start,
      pomodoro: state.pomodoro,
      accentDarkHex: accent,
      pendingOps: readOutbox().length,
      idMap: readIdMap(),
      pendingRefs: wearPendingRefs(),
    }),
  )
}

/**
 * Hands the watch a fresh snapshot over Bluetooth (phone Wear bridge). Online: the server's
 * `GET /wear/snapshot` plus the `tmp-*` → id hints the bridge needs for watch taps on timers
 * the phone created offline. Offline (or server unreachable): an optimistic snapshot built from
 * the phone's own state, marked stale, so phone-side starts/pauses/stops still show on the wrist.
 * Resolves whether the bridge took it.
 */
export async function pushWearNow(): Promise<boolean> {
  if (!isWearBridgeAvailable() || auth.mode !== 'remote' || !auth.session || state.phase !== 'ready') return false
  clearTimeout(wearPushTimer)
  const seq = ++wearPushSeq
  // A newer push superseded this one, or the session ended meanwhile.
  const current = () => seq === wearPushSeq && auth.mode === 'remote' && !!auth.session && state.phase === 'ready'
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return pushWearSnapshot(offlineWearSnapshotJson())
  try {
    const snap = await api.wearSnapshot()
    if (!current()) return false
    if (!snap || typeof snap !== 'object') return false
    const accent = (snap as { accent_dark_hex?: unknown }).accent_dark_hex
    if (typeof accent === 'string' && accent) lastWearAccent = accent
    return await pushWearSnapshot(JSON.stringify({ ...(snap as Record<string, unknown>), ...phoneIdHints(readIdMap(), wearPendingRefs()) }))
  } catch (e) {
    if (!current()) return false
    // No internet (BT-only) or the server is down: the watch still mirrors the phone.
    if (isRetryableError(e)) return pushWearSnapshot(offlineWearSnapshotJson())
    /* an older server without /wear/snapshot: the watch keeps its last snapshot */
    return false
  }
}

/**
 * Debounced (250 ms) `GET /wear/snapshot` → `wear_push_snapshot`, so the watch
 * reflects phone changes over Bluetooth in under a second. Tauri Android with a
 * remote session only; a no-op everywhere else.
 */
export function scheduleWearPush() {
  if (!isWearBridgeAvailable() || auth.mode !== 'remote') return
  clearTimeout(wearPushTimer)
  wearPushTimer = setTimeout(() => void pushWearNow(), 250)
}

/**
 * «Vincular reloj» over Bluetooth: sends this server and `code` straight to nearby
 * watches. Resolves `{ reached }`, or `null` outside the Android app.
 */
export function pushWearPairCode(code: string, ttlMs?: number): Promise<{ reached: number } | null> {
  return pushWearPairConfig(serverBase(), code, ttlMs)
}

/**
 * Zero-tap watch pairing: signing in (or restoring a session) on the Android app puts every
 * connected watch running ChronoWeave on the same account. Runs again only when the account,
 * the server or the watch changed (`cw.watch.autopaired.v1`); never blocks or fails sign-in.
 */
const watchAutoPair = createWatchAutoPairer({
  account: () => {
    if (!isWearBridgeAvailable() || auth.mode !== 'remote' || !auth.session || state.phase !== 'ready') return null
    const userId = auth.session.user?.id ?? state.user?.id
    const serverUrl = serverBase()
    return userId && serverUrl ? { userId, serverUrl } : null
  },
  listWatches: listConnectedWatches,
  createPairCode: () => api.wearPairCreate(),
  pushPairConfig: pushWearPairConfig,
  pushSnapshot: () => pushWearNow(),
  notify: (message) => showSnack(message),
  online: () => typeof navigator === 'undefined' || navigator.onLine !== false,
  read: readAutoPairRecord,
  write: writeAutoPairRecord,
})

export function autoPairWatch(): Promise<AutoPairResult> {
  return watchAutoPair.run()
}

/** Watch bridge helpers for screens that need them (pair modal, settings). */
export const wearBridge = {
  available: isWearBridgeAvailable,
  pushPairCode: pushWearPairCode,
  refresh: scheduleWearPush,
}
let pomodoroEventTimer: ReturnType<typeof setTimeout> | undefined
let intervals: Array<ReturnType<typeof setInterval>> = []

function startBackground() {
  stopBackground()
  if (auth.mode === 'remote') {
    stopEvents = openEvents(
      (_type, data) => {
        // Any change on another device (or a watch tap) refreshes the watch too.
        scheduleWearPush()
        // Pomodoro transitions only need the session; everything else refetches.
        if ((data as { entity_type?: unknown } | undefined)?.entity_type === 'pomodoro_session') {
          clearTimeout(pomodoroEventTimer)
          pomodoroEventTimer = setTimeout(() => void refreshPomodoro(), 150)
          return
        }
        clearTimeout(invalidateTimer)
        invalidateTimer = setTimeout(() => {
          if (!flushing) void refreshAll()
        }, 250)
      },
      (live) => setSync({ live }),
    )
    intervals.push(setInterval(() => readOutbox().length && void flushOutbox(), 15_000))
  }
  intervals.push(setInterval(checkLongTimers, 60_000))
}

function stopBackground() {
  stopEvents?.()
  stopEvents = null
  clearTimeout(wearPushTimer)
  wearPushSeq++
  clearTimeout(pomodoroWake)
  clearTimeout(pomodoroEventTimer)
  intervals.forEach(clearInterval)
  intervals = []
}

const remindedLong = new Set<string>()
function checkLongTimers() {
  const hours = state.settings.long_timer_hours
  if (!hours) return
  for (const t of state.timers) {
    if (t.state === 'running' && !remindedLong.has(t.id) && elapsedMs(t) > hours * 3_600_000) {
      remindedLong.add(t.id)
      showSnack(`«${t.description || 'Sin descripción'}» lleva más de ${hours} h en marcha.`, {
        actionLabel: 'Detener',
        action: () => void stopTimer(t.id),
      })
    }
  }
}

export async function boot() {
  initTheme()
  window.addEventListener('online', () => {
    void flushOutbox()
    if (auth.mode === 'remote') void autoPairWatch()
  })
  window.addEventListener('offline', () => auth.mode === 'remote' && setSync({ status: 'offline' }))
  auth.onLost((reason) => {
    // logout() clears the snackbar, so the explanation is shown once it has finished.
    void logout(false).then(() =>
      reason === 'disabled'
        ? showSnack('Tu cuenta fue desactivada por un administrador.')
        : showSnack('La sesión caducó. Inicia sesión de nuevo.', { tone: 'error' }),
    )
  })
  auth.onPasswordChangeRequired(onPasswordChangeRequired)
  captureGoogleReturn()
  void initTimerNotifications().catch(() => undefined)
  await detectTauriServer()
  // A restored session never passed through setSession: hand its token to the Wear bridge.
  resyncWearCredentials()

  // Google OAuth callback: the server redirects back with tokens in the fragment.
  const hash = new URLSearchParams(location.hash.replace(/^#\/?/, ''))
  const at = hash.get('access_token')
  const rt = hash.get('refresh_token')
  if (at && rt) {
    history.replaceState(null, '', location.pathname + location.search)
    await completeLogin({ access_token: at, refresh_token: rt })
    return
  }
  const oauthError = hash.get('error')
  if (oauthError) {
    history.replaceState(null, '', location.pathname + location.search)
    showSnack(`Google: ${oauthError}`, { tone: 'error' })
  }

  if (auth.mode === 'local' || (auth.mode === 'remote' && auth.session)) {
    set({ phase: 'ready', sync: { ...state.sync, status: auth.mode === 'local' ? 'local' : 'syncing' } })
    startBackground()
    void api.me().then((user) => set({ user }), () => undefined)
    await refreshAll()
    if (auth.mode === 'remote') {
      if (readOutbox().length) void flushOutbox()
      void autoPairWatch()
    }
    syncTimerNotificationNow(true)
    void drainEarlyNotificationActions()
  } else {
    set({ phase: 'auth' })
    earlyNotifActions.length = 0
    syncTimerNotificationNow(true)
  }
}

/** Hash of Mi cuenta (Perfil y seguridad opens first). */
export const ACCOUNT_HASH = '#/cuenta'

let passwordGateAt = 0
/**
 * 403 password_change_required: the server refuses work until the temporary password
 * an administrator set is replaced. Re-read the profile (so Perfil shows the notice) and
 * take the user to Mi cuenta. A burst of refused requests acts once.
 */
function onPasswordChangeRequired() {
  const now = Date.now()
  if (now - passwordGateAt < 4000) return
  passwordGateAt = now
  void refreshMe().catch(() => undefined)
  if (location.hash !== ACCOUNT_HASH) location.hash = ACCOUNT_HASH
  showSnack('Elige una contraseña nueva para seguir usando ChronoWeave.')
}

export type GoogleReturn = { linked: true } | { linked: false; error: string }
let googleReturn: GoogleReturn | null = null

/**
 * Back from linking Google (`?google_linked=1` or `?google_error=…`). The query is
 * removed right away so a reload never repeats the result; the active session is kept.
 */
function captureGoogleReturn() {
  let params: URLSearchParams
  try {
    params = new URLSearchParams(location.search)
  } catch {
    return
  }
  const linked = params.get('google_linked')
  const error = params.get('google_error')
  if (linked === null && error === null) return
  googleReturn = linked === '1' && error === null ? { linked: true } : { linked: false, error: error || 'unknown' }
  params.delete('google_linked')
  params.delete('google_error')
  const q = params.toString()
  try {
    history.replaceState(history.state, '', `${location.pathname}${q ? `?${q}` : ''}${location.hash}`)
  } catch {
    /* history locked down: the result is still shown once */
  }
}

/** The pending Google link result, handed out once. */
export function takeGoogleReturn(): GoogleReturn | null {
  const r = googleReturn
  googleReturn = null
  return r
}

export async function completeLogin(session: StoredSession) {
  storage.setCache(null)
  auth.setMode('remote')
  auth.setSession(session)
  let user = session.user ?? null
  if (!user) {
    try {
      user = await api.me()
      auth.setSession({ ...session, user })
    } catch {
      /* keep going; header shows the server host instead */
    }
  }
  adoptCachedLook()
  set({ phase: 'ready', user, entries: {}, timers: [], catalog: EMPTY_CATALOG, goals: [], progress: {}, progressAt: 0, pomodoro: null, pomodoroSupported: true })
  startBackground()
  await refreshAll()
  void autoPairWatch()
}

export async function enterLocalMode() {
  storage.setCache(null)
  auth.setMode('local')
  auth.setSession(null)
  adoptCachedLook()
  const user = await api.me()
  set({ phase: 'ready', user, entries: {}, timers: [], catalog: EMPTY_CATALOG, goals: [], progress: {}, progressAt: 0, pomodoro: null, pomodoroSupported: true })
  startBackground()
  await refreshAll()
}

const signOutHooks = new Set<() => void>()

/**
 * Per-session device state (e.g. focus intentions) registers here to be dropped
 * synchronously inside logout(), before the auth screen shows. A quick sign-in
 * again must not bring it back.
 */
export function onSignOut(fn: () => void): () => void {
  signOutHooks.add(fn)
  return () => signOutHooks.delete(fn)
}

export async function logout(callServer = true) {
  if (callServer && auth.mode === 'remote') {
    try {
      await api.logout()
    } catch {
      /* token is dropped locally regardless */
    }
  }
  stopBackground()
  storage.clearAccount()
  clearAttachmentCache()
  // The next account (or server) pairs the watch again; the bridge forgets the token below.
  watchAutoPair.reset()
  lastWearAccent = null
  for (const hook of signOutHooks) {
    try {
      hook()
    } catch {
      /* never block sign-out */
    }
  }
  auth.setSession(null)
  auth.setMode(null)
  // The auth screen shows the default look; the next account brings its own.
  pendingLook = { themeMode, accentPreset: 'copper_ember', customAccentHex: null, density: 'comfortable' }
  paintTheme()
  set({ phase: 'auth', user: null, entries: {}, timers: [], catalog: EMPTY_CATALOG, goals: [], progress: {}, progressAt: 0, snack: null, pomodoro: null, pomodoroSupported: true })
}

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

/**
 * Adopt a user the server just confirmed (profile, password, Google unlink, /auth/me).
 * An answer for a different account than the one signed in is dropped.
 */
export function adoptUser(user: User | null | undefined): boolean {
  if (!user || typeof user.id !== 'string') return false
  if (state.user && state.user.id !== user.id) return false
  set({ user })
  const s = auth.session
  if (s) auth.setSession({ ...s, user })
  return true
}

/** Re-read the signed-in user from the server. Network failures keep the known profile. */
export async function refreshMe(): Promise<User | null> {
  if (auth.mode !== 'remote') return state.user
  const user = await api.me()
  // A response for a session that ended meanwhile must not resurrect it.
  if (auth.mode !== 'remote' || !auth.session || state.phase !== 'ready') return state.user
  return adoptUser(user) ? user : state.user
}

/**
 * The server already ended this session (account deleted, current session revoked):
 * drop local state without calling /auth/logout again.
 */
export function endSessionLocally(message?: string) {
  void logout(false).then(() => {
    if (message) showSnack(message)
  })
}

export function resetLocalData() {
  localBackend.reset()
}

// ---------------------------------------------------------------------------
// Timers
// ---------------------------------------------------------------------------

export async function startTimer(input: StartTimerInput): Promise<string | undefined> {
  if (input.quick_activity_id) {
    const running = state.timers.find((t) => t.quick_activity_id === input.quick_activity_id)
    if (running) return running.id
  }
  const key = `start:${input.quick_activity_id ?? input.description ?? ''}:${input.project_id ?? ''}`
  return withBusy(key, async () => {
    const now = new Date().toISOString()
    const tempId = `tmp-${uid()}`
    const exclusive = input.exclusive || !state.settings.allow_multiple_timers
    const temp: TimeEntry = {
      id: tempId,
      description: input.description ?? '',
      notes: '',
      project_id: input.project_id ?? null,
      task_id: input.task_id ?? null,
      tag_ids: input.tag_ids ?? [],
      quick_activity_id: input.quick_activity_id ?? null,
      kind: 'logged',
      state: 'running',
      segments: [{ started_at: now, ended_at: null }],
      start_time: now,
      end_time: null,
      created_at: now,
      updated_at: now,
      attachments: [],
      _pending: true,
    }
    let startedId: string | undefined
    const res = await mutate<unknown>({
      label: 'Iniciar temporizador',
      method: 'POST',
      path: '/timers/start',
      body: { ...input, exclusive },
      // Replayed later from the outbox: keep the real start.
      queueBody: { ...input, exclusive, started_at: now },
      tempId,
      optimistic: () => {
        if (exclusive) for (const t of state.timers) upsertEntry(localStop(t, now))
        upsertEntry(temp)
      },
      // Remote: `{ started, stopped[] }`; local-only: a bare entry.
      commit: (raw) => {
        const { started, stopped } = normalizeStartResponse(raw)
        for (const e of stopped) upsertEntry(e)
        if (started) startedId = upsertEntry(started, tempId)?.id
        else {
          removeEntryLocal(tempId)
          void refreshAll()
        }
      },
    })
    if (res === undefined) return tempId
    return startedId
  })
}

/**
 * Pause / resume / stop with an optimistic local transition. `at` (stop only)
 * is sent as `{ at }`. Offline, the outbox keeps the instant the user acted so
 * the replay applies the same time (the server clamps it to a valid range).
 */
function timerAction(
  id: string,
  action: 'pause' | 'resume' | 'stop',
  label: string,
  local: (e: TimeEntry, iso: string) => TimeEntry,
  at?: string,
) {
  return withBusy(`${action}:${id}`, async () => {
    let done: TimeEntry | null = null
    const actedAt = at ?? new Date().toISOString()
    await mutate<unknown>({
      label,
      method: 'POST',
      path: `/timers/${id}/${action}`,
      body: at ? { at } : undefined,
      queueBody: { at: actedAt },
      optimistic: () => {
        const e = findEntry(id)
        if (e) upsertEntry({ ...local(e, new Date().toISOString()), _pending: true })
      },
      commit: (raw) => {
        done = upsertEntry(raw)
        if (done && linkedToPomodoro(done.id)) void refreshPomodoro()
      },
    })
    return done ?? undefined
  })
}

export const pauseTimer = (id: string) => timerAction(id, 'pause', 'Pausar', localPause)
export const resumeTimer = (id: string) => timerAction(id, 'resume', 'Reanudar', localResume)

/**
 * Stops a timer now, or at `at` (ISO instant; e.g. «Detener a las 17:35»).
 * `at` must not be in the future nor at/before the start of the open segment
 * (a paused timer always ends at its last pause): otherwise this rejects with a
 * 422 `ApiError` (field `at`) and nothing changes. Resolves with the stopped
 * entry, or `null` when it was queued offline or could not be found.
 */
export async function stopTimer(id: string, at?: string): Promise<TimeEntry | null> {
  const before = findEntry(id)
  let stopAt: string | undefined
  if (at !== undefined) {
    const err = before ? stopAtError(before, at) : Number.isNaN(Date.parse(at)) ? 'La hora de fin no es válida.' : null
    if (err) throw new ApiError(422, err, 'validation_failed', 'at')
    stopAt = new Date(Date.parse(at)).toISOString()
  }
  const res = await timerAction(id, 'stop', 'Detener', (e, iso) => localStop(e, iso, stopAt), stopAt)
  const done = res ?? findEntry(id) ?? null
  if (done) {
    showSnack(`Detenido «${done.description || 'Sin descripción'}» · ${fmtDuration(elapsedMs(done), state.settings.duration_format)}`, {
      actionLabel: 'Deshacer',
      action: () => {
        if (before) void undoStop(id)
      },
    })
    void refreshProgress()
  }
  return res ?? null
}

/**
 * Undo for Stop: reopens the entry through `POST /timers/:id/resume` (the
 * server reopens a recently completed timer, the gap becoming a pause).
 * Never leaks an unhandled rejection: a refusal becomes an honest error toast.
 */
async function undoStop(id: string) {
  await withBusy(`resume:${id}`, async () => {
    try {
      const e = await api.resumeTimer(id)
      upsertEntry(e)
      showSnack(`Reanudado «${e.description || 'Sin descripción'}»`)
      void refreshProgress()
    } catch (err) {
      const msg = isNetworkError(err)
        ? 'No se pudo deshacer: sin conexión con el servidor. El registro sigue detenido.'
        : isApiError(err) && err.status === 409
          ? 'No se pudo deshacer: el servidor ya cerró este registro. Puedes usar «Continuar» para iniciar uno nuevo.'
          : `No se pudo deshacer: ${errorMessage(err)}`
      showSnack(msg, { tone: 'error' })
      void refreshAll()
    }
  })
}

// ---------------------------------------------------------------------------
// Pomodoro (guided cycle; one per account, server-authoritative)
// ---------------------------------------------------------------------------

/** Older servers have no `/pomodoro` routes: 404/405/501 or the SPA's HTML fallback. */
const isPomodoroUnsupported = (e: unknown) =>
  isUnexpectedResponse(e) || (isApiError(e) && (e.status === 404 || e.status === 405 || e.status === 501))

function pomodoroUnsupportedError() {
  return new ApiError(501, 'Este servidor aún no admite Pomodoro. Actualízalo para usar ciclos guiados.', 'pomodoro_unsupported')
}

/**
 * At the due instant of the running focus block or break, re-read the session:
 * the server (or the local backend) has closed it by then, and the focus entry
 * is stopped exactly at its due time. Remote waits a little for the sweep.
 */
function schedulePomodoroWake(s: PomodoroSession | null) {
  clearTimeout(pomodoroWake)
  pomodoroWake = undefined
  if (!s || s.phase === 'idle' || s.paused || !s.due_at || state.phase !== 'ready') return
  const delay = Math.max(0, Date.parse(s.due_at) - Date.now()) + (auth.mode === 'remote' ? 1200 : 50)
  pomodoroWake = setTimeout(() => void refreshPomodoro(), Math.min(delay, 2_147_000_000))
}

/** Brings a single entry up to date (e.g. the focus entry the server just closed). */
async function refreshEntry(id: string) {
  if (id.startsWith('tmp-')) return
  try {
    upsertEntry(await api.entry(id))
    set((s) => ({ dataVersion: s.dataVersion + 1 }))
    void refreshProgress()
  } catch {
    /* the next full refresh reconciles it */
  }
}

let pomodoroInFlight: Promise<PomodoroSession | null> | null = null

/**
 * Re-reads the account's session (`GET /pomodoro`; due work is resolved first).
 * A focus block that closed meanwhile (sweep, another device) also refreshes its
 * entry. Offline keeps the last known session; an older server sets
 * `pomodoroSupported = false`.
 */
export function refreshPomodoro(): Promise<PomodoroSession | null> {
  if (pomodoroInFlight) return pomodoroInFlight
  pomodoroInFlight = (async () => {
    if (state.phase !== 'ready' || !auth.mode) return state.pomodoro
    const before = state.pomodoro
    try {
      const session = await api.pomodoro()
      set({ pomodoro: session, pomodoroSupported: true })
      const closed = before?.phase === 'focus' && before.entry_id && (session?.phase !== 'focus' || session.entry_id !== before.entry_id)
      if (closed && before.entry_id) await refreshEntry(before.entry_id)
      return session
    } catch (e) {
      if (isPomodoroUnsupported(e)) {
        set({ pomodoro: null, pomodoroSupported: false })
        return null
      }
      return state.pomodoro
    } finally {
      pomodoroInFlight = null
    }
  })()
  return pomodoroInFlight
}

/**
 * Starts a guided focus block: a normal timer linked to a server session, created
 * atomically. `block_id` (generated when absent) makes retries and offline replay
 * idempotent. Another running block rejects with 409 after `pomodoro` is
 * refreshed to it, so the UI can open the existing one. Offline (remote), the
 * start is queued with its real start time and the optimistic session is returned.
 */
let pomodoroStarting: Promise<{ session: PomodoroSession; started: TimeEntry }> | null = null

export function startPomodoro(input: StartPomodoroInput): Promise<{ session: PomodoroSession; started: TimeEntry }> {
  // A double tap shares the start in flight: one block, one entry.
  if (pomodoroStarting) return pomodoroStarting
  const run = doStartPomodoro(input).finally(() => {
    pomodoroStarting = null
  })
  pomodoroStarting = run
  return run
}

async function doStartPomodoro(input: StartPomodoroInput): Promise<{ session: PomodoroSession; started: TimeEntry }> {
  if (!state.pomodoroSupported) throw pomodoroUnsupportedError()
  const cur = state.pomodoro
  const blockId = input.block_id || uid()
  if (cur && cur.block_id === blockId) {
    const existing = cur.entry_id ? findEntry(cur.entry_id) : undefined
    if (existing) return { session: cur, started: existing }
  }
  const out = await withBusy('pomodoro:start', async () => {
    const now = new Date().toISOString()
    const nowMs = Date.parse(now)
    const tempId = `tmp-${uid()}`
    const exclusive = input.exclusive || !state.settings.allow_multiple_timers
    const temp: TimeEntry = {
      id: tempId,
      description: input.description ?? '',
      notes: '',
      project_id: input.project_id ?? null,
      task_id: input.task_id ?? null,
      tag_ids: input.tag_ids ?? [],
      quick_activity_id: null,
      kind: 'logged',
      state: 'running',
      segments: [{ started_at: now, ended_at: null }],
      start_time: now,
      end_time: null,
      created_at: now,
      updated_at: now,
      attachments: [],
      _pending: true,
    }
    const cycles = input.cycles_per_long_break ?? cur?.cycles_per_long_break ?? DEFAULT_POMODORO_CYCLES
    const tempSession: PomodoroSession = {
      id: `tmp-${uid()}`,
      block_id: blockId,
      cycle_index: Math.min(cycles, Math.max(1, cur?.cycle_index ?? 1)),
      cycles_per_long_break: cycles,
      phase: 'focus',
      entry_id: tempId,
      focus_seconds: input.focus_seconds,
      short_seconds: input.short_seconds,
      long_seconds: input.long_seconds,
      due_at: new Date(nowMs + input.focus_seconds * 1000).toISOString(),
      paused: false,
      remaining_seconds: input.focus_seconds,
      version: 0,
      updated_at: now,
    }
    const entry = {
      description: input.description ?? '',
      project_id: input.project_id ?? null,
      task_id: input.task_id ?? null,
      tag_ids: input.tag_ids ?? [],
      exclusive,
    }
    const body = {
      block_id: blockId,
      focus_seconds: input.focus_seconds,
      short_seconds: input.short_seconds,
      long_seconds: input.long_seconds,
      ...(input.cycles_per_long_break ? { cycles_per_long_break: input.cycles_per_long_break } : {}),
      entry,
    }
    let result: { session: PomodoroSession; started: TimeEntry } | null = null
    try {
      const res = await mutate<unknown>({
        label: 'Iniciar enfoque',
        method: 'POST',
        path: '/pomodoro/start',
        body,
        queueBody: { ...body, entry: { ...entry, started_at: now } },
        tempId,
        optimistic: () => {
          if (exclusive) for (const t of state.timers) upsertEntry(localStop(t, now))
          upsertEntry(temp)
          set({ pomodoro: tempSession })
        },
        commit: (raw) => {
          const r = normalizeStartPomodoro(raw)
          if (!r) throw new ApiError(502, 'Respuesta del servidor con formato inesperado')
          for (const e of r.stopped) upsertEntry(e)
          const started = upsertEntry(r.started, tempId) ?? r.started
          set({ pomodoro: r.session })
          result = { session: r.session, started }
        },
      })
      if (res === undefined) return { session: state.pomodoro ?? tempSession, started: findEntry(tempId) ?? temp }
    } catch (e) {
      // Nothing was started: drop the optimistic block, then show what exists.
      removeEntryLocal(tempId)
      set({ pomodoro: cur })
      if (isPomodoroUnsupported(e)) set({ pomodoroSupported: false })
      else if (isApiError(e) && e.status === 409) await refreshPomodoro()
      throw e
    }
    void refreshProgress()
    return result ?? { session: tempSession, started: temp }
  })
  if (!out) throw new ApiError(409, 'Ya se está iniciando un bloque de enfoque.', 'busy')
  return out
}

async function pomodoroTransition(
  action: 'break' | 'skip' | 'reset',
  label: string,
  local: (s: PomodoroSession, nowMs: number) => PomodoroSession | null,
): Promise<PomodoroSession | null> {
  if (!state.pomodoroSupported) throw pomodoroUnsupportedError()
  const out = await withBusy(`pomodoro:${action}`, async () => {
    const cur = state.pomodoro
    const focusEntry = action === 'reset' && cur?.phase === 'focus' ? cur.entry_id : null
    let next: PomodoroSession | null = cur
    await mutate<unknown>({
      label,
      method: 'POST',
      path: `/pomodoro/${action}`,
      // Replayed from the outbox only while this block is still the server's (see flushPass).
      queueBody: { at: new Date().toISOString(), block_id: cur?.block_id ?? null },
      optimistic: () => {
        if (!cur) return
        const projected = local(cur, Date.now())
        if (projected) set({ pomodoro: projected })
        // Reset keeps the real time of a running focus entry: it is stopped now.
        const e = focusEntry ? findEntry(focusEntry) : undefined
        if (e && isActive(e)) upsertEntry({ ...localStop(e, new Date().toISOString()), _pending: true })
      },
      commit: (raw) => {
        next = normalizePomodoroState(raw)
        set({ pomodoro: next })
      },
    })
    if (focusEntry) void refreshEntry(focusEntry)
    return state.pomodoro ?? next
  })
  return out === undefined ? state.pomodoro : out
}

/** Starts the short (blocks 1..n-1) or long (last block) break after a completed focus block. Never logged. */
export const startPomodoroBreak = () => pomodoroTransition('break', 'Iniciar descanso', pomodoroStartBreak)
/** Skips the pending or running break; the next focus needs an explicit start. */
export const skipPomodoroBreak = () => pomodoroTransition('skip', 'Omitir descanso', pomodoroSkipBreak)
/** Back to block 1 of the set; logged entries are kept (a running focus entry stops now). */
export const resetPomodoro = () => pomodoroTransition('reset', 'Reiniciar ciclo', (s, now) => pomodoroReset(s, now))

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

export async function createEntry(input: CreateEntryInput): Promise<TimeEntry | undefined> {
  const tempId = `tmp-${uid()}`
  const now = new Date().toISOString()
  const temp: TimeEntry = {
    id: tempId,
    description: input.description ?? '',
    notes: input.notes ?? '',
    project_id: input.project_id ?? null,
    task_id: input.task_id ?? null,
    tag_ids: input.tag_ids ?? [],
    quick_activity_id: null,
    kind: input.kind,
    state: 'completed',
    segments: [{ started_at: input.start_time, ended_at: input.end_time }],
    start_time: input.start_time,
    end_time: input.end_time,
    created_at: now,
    updated_at: now,
    attachments: [],
    _pending: true,
  }
  let created: TimeEntry | null = null
  await mutate<unknown>({
    label: 'Crear registro',
    method: 'POST',
    path: '/entries',
    body: input,
    tempId,
    optimistic: () => upsertEntry(temp),
    commit: (raw) => {
      created = upsertEntry(raw, tempId)
    },
  })
  void refreshProgress()
  return created ?? temp
}

export async function updateEntry(id: string, patch: PatchEntryInput): Promise<TimeEntry | undefined> {
  const prev = findEntry(id)
  let saved: TimeEntry | null = null
  await mutate<unknown>({
    label: 'Guardar registro',
    method: 'PATCH',
    path: `/entries/${id}`,
    body: patch,
    optimistic: () => {
      if (!prev) return
      const { start_time, end_time, ...fields } = patch
      let next: TimeEntry = { ...prev, ...fields, _pending: true } as TimeEntry
      if (start_time || end_time) {
        // Only the first segment's start / last segment's end move: pauses are kept.
        // An edit the server would reject keeps the current times (the 422 refetches).
        const timed = applyTimePatch(next, { start_time, end_time })
        if (timed) next = timed
      }
      upsertEntry(next)
    },
    commit: (raw) => {
      saved = upsertEntry(raw)
    },
  })
  void refreshProgress()
  return saved ?? undefined
}

export async function deleteEntry(id: string) {
  const prev = findEntry(id)
  const linked = linkedToPomodoro(id)
  await mutate<void>({
    label: 'Eliminar registro',
    method: 'DELETE',
    path: `/entries/${id}`,
    optimistic: () => removeEntryLocal(id),
    commit: () => {
      if (linked) void refreshPomodoro()
    },
  })
  showSnack(`Eliminado «${prev?.description || 'registro'}»`, {
    actionLabel: 'Deshacer',
    action: () => void restoreEntry(id),
  })
  void refreshProgress()
}

export async function restoreEntry(id: string) {
  await mutate<unknown>({
    label: 'Restaurar registro',
    method: 'POST',
    path: `/entries/${id}/restore`,
    commit: (raw) => {
      if (raw && typeof raw === 'object') upsertEntry({ ...(raw as object), deleted_at: null })
    },
  })
  set((s) => ({ dataVersion: s.dataVersion + 1 }))
  void refreshProgress()
}

/**
 * «Dividir aquí»: splits a completed entry at `splitAt` (ISO instant strictly
 * inside it). The original keeps notes and files; the new entry gets the rest.
 * Needs the server (or the local backend): never queued offline. Rejects with a
 * 422 `ApiError` (field `split_at`) for an invalid instant.
 */
export async function splitEntry(id: string, splitAt: string): Promise<SplitEntryResult | undefined> {
  const e = findEntry(id)
  if (e) {
    const err = splitAtError(e, splitAt)
    if (err) throw new ApiError(422, err, 'validation_failed', 'split_at')
  }
  id = resolveId(id)
  if (id.startsWith('tmp-')) throw new ApiError(409, 'Espera a que el registro se sincronice para dividirlo.', 'pending')
  return withBusy(`split:${id}`, async () => {
    try {
      const res = await api.splitEntry(id, new Date(Date.parse(splitAt)).toISOString())
      upsertEntry(res.first)
      upsertEntry(res.second)
      set((s) => ({ dataVersion: s.dataVersion + 1 }))
      scheduleWearPush()
      void refreshProgress()
      return res
    } catch (err) {
      if (isNetworkError(err)) showSnack('Dividir requiere conexión con el servidor. Inténtalo de nuevo al reconectar.', { tone: 'error' })
      throw err
    }
  })
}

// Attachments -------------------------------------------------------------------

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

export async function uploadAttachment(entryId: string, file: File, onProgress?: (f: number) => void): Promise<AttachmentMeta> {
  if (file.size > MAX_ATTACHMENT_BYTES) throw new Error('El archivo supera 25 MiB')
  entryId = resolveId(entryId)
  if (entryId.startsWith('tmp-')) throw new Error('Espera a que el registro se sincronice para adjuntar archivos')
  const meta = normalizeAttachment(await api.uploadAttachment(entryId, file, onProgress))
  if (!meta) throw new Error('El servidor devolvió un adjunto con formato inesperado')
  const e = findEntry(entryId)
  // Only the attachment list changes: description/notes being edited in the
  // open editor live in its local state and are never overwritten here.
  if (e) upsertEntry({ ...e, attachments: [...(e.attachments ?? []).filter((a) => a.id !== meta.id), meta] })
  // «Evidencias» and other derived lists refetch.
  set((s) => ({ dataVersion: s.dataVersion + 1 }))
  return meta
}

export async function deleteAttachment(entryId: string | null | undefined, attachmentId: string) {
  await api.deleteAttachment(attachmentId)
  const e = entryId ? findEntry(entryId) : undefined
  if (e) upsertEntry({ ...e, attachments: e.attachments.filter((a) => a.id !== attachmentId) })
  set((s) => ({ dataVersion: s.dataVersion + 1 }))
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export type CatalogKind = 'clients' | 'projects' | 'tasks' | 'tags' | 'quick_activities'
const PATHS: Record<CatalogKind, string> = {
  clients: '/clients',
  projects: '/projects',
  tasks: '/tasks',
  tags: '/tags',
  quick_activities: '/quick-activities',
}
const LABELS: Record<CatalogKind, string> = {
  clients: 'cliente',
  projects: 'proyecto',
  tasks: 'tarea',
  tags: 'etiqueta',
  quick_activities: 'actividad rápida',
}

function upsertCatalog(kind: CatalogKind, item: { id: string }, replaceId?: string) {
  set((s) => {
    const list = (s.catalog[kind] as Array<{ id: string }>).filter((x) => x.id !== item.id && x.id !== replaceId)
    return { catalog: { ...s.catalog, [kind]: [...list, item] } }
  })
}

export async function saveCatalogItem<T extends { id: string }>(kind: CatalogKind, id: string | null, body: Partial<T>): Promise<T | undefined> {
  const now = new Date().toISOString()
  if (!id) {
    const tempId = `tmp-${uid()}`
    return mutate<T>({
      label: `Crear ${LABELS[kind]}`,
      method: 'POST',
      path: PATHS[kind],
      body,
      tempId,
      optimistic: () => upsertCatalog(kind, { archived: false, tag_ids: [], ...body, id: tempId, updated_at: now } as unknown as { id: string }),
      commit: (res) => upsertCatalog(kind, res, tempId),
    })
  }
  const prev = (state.catalog[kind] as Array<{ id: string }>).find((x) => x.id === id)
  return mutate<T>({
    label: `Guardar ${LABELS[kind]}`,
    method: 'PATCH',
    path: `${PATHS[kind]}/${id}`,
    body,
    optimistic: () => prev && upsertCatalog(kind, { ...prev, ...body, id }),
    commit: (res) => upsertCatalog(kind, res),
  })
}

export async function deleteCatalogItem(kind: CatalogKind, id: string) {
  await mutate<void>({
    label: `Eliminar ${LABELS[kind]}`,
    method: 'DELETE',
    path: `${PATHS[kind]}/${id}`,
    optimistic: () =>
      set((s) => ({ catalog: { ...s.catalog, [kind]: (s.catalog[kind] as Array<{ id: string }>).filter((x) => x.id !== id) } })),
  })
}

// ---------------------------------------------------------------------------
// Goals & settings
// ---------------------------------------------------------------------------

/**
 * Creates (`id: null`) or updates a goal. A create gets a `tmp-*` id and shows
 * at once, also offline; the queued request adopts the server id later
 * (`adoptServerId`). Updates apply the server's scope/filter rules optimistically.
 */
export async function saveGoal(id: string | null, body: GoalInput | Partial<GoalInput>) {
  const tempId = id ? undefined : `tmp-${uid()}`
  const res = await mutate<Goal>({
    label: id ? 'Guardar objetivo' : 'Crear objetivo',
    method: id ? 'PATCH' : 'POST',
    path: id ? `/goals/${id}` : '/goals',
    body,
    tempId,
    optimistic: () => {
      if (id) set((s) => ({ goals: s.goals.map((g) => (g.id === id ? patchedGoal(g, body) : g)) }))
      else if (tempId) set((s) => ({ goals: upsertGoal(s.goals, optimisticGoal(tempId, body as GoalInput, new Date().toISOString())) }))
    },
    commit: (g) => {
      if (!g || typeof g !== 'object' || typeof g.id !== 'string') return
      set((s) => ({
        goals: upsertGoal(s.goals, g, tempId),
        ...(tempId ? { progress: remapProgressIds(s.progress, tempId, g.id) } : {}),
      }))
    },
  })
  await refreshProgress()
  return res
}

export async function deleteGoal(id: string) {
  await mutate<void>({
    label: 'Eliminar objetivo',
    method: 'DELETE',
    path: `/goals/${id}`,
    optimistic: () => set((s) => withoutGoal(s.goals, s.progress, id)),
  })
}

export async function saveSettings(patch: Partial<UserSettings>, quiet = false) {
  const next = { ...state.settings, ...patch }
  await mutate<UserSettings>({
    label: 'Guardar ajustes',
    method: 'PUT',
    path: '/settings',
    body: next,
    quiet,
    optimistic: () => set({ settings: next }),
    commit: (s) => s && set({ settings: { ...DEFAULT_SETTINGS, ...s } }),
  })
  if ('timezone' in patch || 'week_start' in patch) void refreshProgress()
}

export function bumpData() {
  set((s) => ({ dataVersion: s.dataVersion + 1 }))
}
