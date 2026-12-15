// Global app store + sync engine.
//  * optimistic mutations with rollback-by-refetch on rejection;
//  * offline outbox (localStorage) with temp-id remapping and retry;
//  * SSE live invalidation for cross-device sync;
//  * cached snapshot so local work stays visible after any failure.
import { useEffect, useState, useSyncExternalStore } from 'react'
import { api, auth, detectTauriServer, errorMessage, isApiError, isNetworkError, openEvents, request, type LiveStatus, type Method } from './api'
import {
  normalizeAttachment,
  normalizeCatalog,
  normalizeEntries,
  normalizeEntry,
  normalizeGoals,
  normalizeProgress,
  normalizeSettings,
  normalizeStartResponse,
  normalizeUser,
} from './normalize'
import { storage, uid, type OutboxOp, type StoredSession } from './storage'
import { entryEnd, isActive, localPause, localResume, localStop } from './timer'
import { fmtDuration } from './time'
import { elapsedMs } from './timer'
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
  type StartTimerInput,
  type ThemeMode,
  type TimeEntry,
  type User,
  type UserSettings,
} from './types'
import { localBackend } from './localBackend'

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
  sync: SyncState
  dataVersion: number
  snack: Snack | null
  busy: Record<string, boolean>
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
  sync: { status: 'syncing', pending: storage.getOutbox().length, lastSyncAt: storage.getLastSync(), live: 'closed' },
  dataVersion: 0,
  snack: null,
  busy: {},
}

const listeners = new Set<() => void>()
let persistTimer: ReturnType<typeof setTimeout> | undefined

function set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
  const p = typeof patch === 'function' ? patch(state) : patch
  state = { ...state, ...p }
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
let themeMode: ThemeMode = storage.getTheme()

function paintTheme() {
  const dark = themeMode === 'dark' || (themeMode === 'system' && !!mql?.matches)
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light')
  const meta = document.querySelectorAll('meta[name="theme-color"]')
  meta.forEach((m) => m.setAttribute('content', dark ? '#171411' : '#FFF8F2'))
}

export function initTheme() {
  try {
    mql = window.matchMedia('(prefers-color-scheme: dark)')
    mql.addEventListener('change', paintTheme)
  } catch {
    mql = null
  }
  paintTheme()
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
    return { entries, timers }
  })
  return e
}

function removeEntryLocal(id: string) {
  set((s) => {
    const entries = { ...s.entries }
    delete entries[id]
    return { entries, timers: s.timers.filter((t) => t.id !== id) }
  })
}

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
      let progress: GoalProgress[] = []
      try {
        progress = await api.goalProgress(settingsMerged.timezone)
      } catch (e) {
        if (isNetworkError(e)) throw e
      }
      // Keep optimistic, not-yet-acknowledged timers visible.
      const pendingTimers = state.timers.filter((t) => t._pending)
      set((s) => {
        const entries = { ...s.entries }
        for (const t of timers) entries[t.id] = t
        return {
          catalog: { ...EMPTY_CATALOG, ...catalog },
          timers: [...timers, ...pendingTimers.filter((p) => !timers.some((t) => t.id === p.id))],
          entries,
          settings: settingsMerged,
          goals,
          progress: Object.fromEntries(progress.map((p) => [p.goal_id, p])),
          dataVersion: s.dataVersion + 1,
        }
      })
      if (settingsMerged.theme_mode !== themeMode && !local) setThemeMode(settingsMerged.theme_mode, false)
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
    const progress = await api.goalProgress(state.settings.timezone)
    set({ progress: Object.fromEntries(progress.map((p) => [p.goal_id, p])) })
  } catch {
    /* keep last known progress */
  }
}

/** Fetches entries overlapping [from, to) and reconciles the cache for that window. */
export async function loadEntries(from: number, to: number): Promise<void> {
  try {
    const list = await api.entries(new Date(from).toISOString(), new Date(to).toISOString())
    set((s) => {
      const entries = { ...s.entries }
      for (const e of Object.values(entries)) {
        if (!e._pending && !isActive(e) && Date.parse(e.start_time) < to && entryEnd(e) > from) delete entries[e.id]
      }
      for (const e of list) if (!e.deleted_at) entries[e.id] = e
      return { entries }
    })
  } catch (e) {
    if (isNetworkError(e)) setSync({ status: 'offline', message: errorMessage(e) })
    else setSync({ status: 'error', message: errorMessage(e) })
  }
}

// Outbox ----------------------------------------------------------------------

function enqueue(op: Omit<OutboxOp, 'id' | 'createdAt' | 'attempts'>) {
  const ops = [...storage.getOutbox(), { ...op, id: uid(), createdAt: new Date().toISOString(), attempts: 0 }]
  storage.setOutbox(ops)
  setSync({ pending: ops.length, status: 'offline' })
}

let flushing = false
export async function flushOutbox(): Promise<void> {
  if (flushing || auth.mode !== 'remote') return
  let ops = storage.getOutbox()
  if (!ops.length) {
    if (state.sync.status === 'offline') await refreshAll()
    return
  }
  flushing = true
  setSync({ status: 'syncing' })
  const idMap: Record<string, string> = {}
  const remap = (s: string) => Object.entries(idMap).reduce((acc, [tmp, real]) => acc.split(tmp).join(real), s)
  try {
    while (ops.length) {
      const op = ops[0]
      try {
        const path = remap(op.path)
        const body = op.body === undefined ? undefined : JSON.parse(remap(JSON.stringify(op.body)))
        const res = await request<{ id?: string; started?: { id?: string } } | undefined>(op.method as Method, path, { body })
        // `POST /timers/start` answers `{ started, stopped }`; everything else the record itself.
        const realId = res?.started?.id ?? res?.id
        if (op.tempId && realId) idMap[op.tempId] = realId
      } catch (e) {
        if (isNetworkError(e)) {
          setSync({ status: 'offline', message: errorMessage(e) })
          return
        }
        // Rejected by the server: drop it so the queue can't wedge, tell the user.
        showSnack(`No se pudo sincronizar «${op.label}»: ${errorMessage(e)}`, { tone: 'error' })
        setSync({ status: 'conflict', message: errorMessage(e) })
      }
      ops = ops.slice(1)
      storage.setOutbox(ops)
      setSync({ pending: ops.length })
    }
    // Drop optimistic temp records; the refetch below brings the real ones.
    set((s) => {
      const entries = Object.fromEntries(Object.entries(s.entries).filter(([id]) => !id.startsWith('tmp-')))
      return { entries, timers: s.timers.filter((t) => !t.id.startsWith('tmp-')) }
    })
  } finally {
    flushing = false
  }
  await refreshAll()
  set((s) => ({ dataVersion: s.dataVersion + 1 }))
}

interface MutateOptions<T> {
  label: string
  method: Exclude<Method, 'GET'>
  path: string
  body?: unknown
  tempId?: string
  optimistic?: () => void
  commit?: (res: T) => void
  queueable?: boolean
  quiet?: boolean
}

async function mutate<T>(o: MutateOptions<T>): Promise<T | undefined> {
  o.optimistic?.()
  try {
    const res = await request<T>(o.method, o.path, { body: o.body })
    o.commit?.(res)
    return res
  } catch (e) {
    if (isNetworkError(e) && auth.mode === 'remote' && o.queueable !== false) {
      enqueue({ method: o.method, path: o.path, body: o.body, tempId: o.tempId, label: o.label })
      if (!o.quiet) showSnack('Sin conexión: el cambio queda pendiente y se sincronizará solo.')
      return undefined
    }
    showSnack(`${o.label}: ${errorMessage(e)}`, { tone: 'error' })
    void refreshAll()
    throw e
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
// Session lifecycle
// ---------------------------------------------------------------------------

let stopEvents: (() => void) | null = null
let invalidateTimer: ReturnType<typeof setTimeout> | undefined
let intervals: Array<ReturnType<typeof setInterval>> = []

function startBackground() {
  stopBackground()
  if (auth.mode === 'remote') {
    stopEvents = openEvents(
      () => {
        clearTimeout(invalidateTimer)
        invalidateTimer = setTimeout(() => {
          if (!flushing) void refreshAll()
        }, 250)
      },
      (live) => setSync({ live }),
    )
    intervals.push(setInterval(() => storage.getOutbox().length && void flushOutbox(), 15_000))
  }
  intervals.push(setInterval(checkLongTimers, 60_000))
}

function stopBackground() {
  stopEvents?.()
  stopEvents = null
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
  window.addEventListener('online', () => void flushOutbox())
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
  await detectTauriServer()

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
      if (storage.getOutbox().length) void flushOutbox()
    }
  } else {
    set({ phase: 'auth' })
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
  set({ phase: 'ready', user, entries: {}, timers: [], catalog: EMPTY_CATALOG, goals: [], progress: {} })
  startBackground()
  await refreshAll()
}

export async function enterLocalMode() {
  storage.setCache(null)
  auth.setMode('local')
  auth.setSession(null)
  const user = await api.me()
  set({ phase: 'ready', user, entries: {}, timers: [], catalog: EMPTY_CATALOG, goals: [], progress: {} })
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
  for (const hook of signOutHooks) {
    try {
      hook()
    } catch {
      /* never block sign-out */
    }
  }
  auth.setSession(null)
  auth.setMode(null)
  set({ phase: 'auth', user: null, entries: {}, timers: [], catalog: EMPTY_CATALOG, goals: [], progress: {}, snack: null })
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

function timerAction(id: string, action: 'pause' | 'resume' | 'stop', label: string, local: (e: TimeEntry, iso: string) => TimeEntry) {
  return withBusy(`${action}:${id}`, async () => {
    let done: TimeEntry | null = null
    await mutate<unknown>({
      label,
      method: 'POST',
      path: `/timers/${id}/${action}`,
      optimistic: () => {
        const e = findEntry(id)
        if (e) upsertEntry({ ...local(e, new Date().toISOString()), _pending: true })
      },
      commit: (raw) => {
        done = upsertEntry(raw)
      },
    })
    return done ?? undefined
  })
}

export const pauseTimer = (id: string) => timerAction(id, 'pause', 'Pausar', localPause)
export const resumeTimer = (id: string) => timerAction(id, 'resume', 'Reanudar', localResume)

export async function stopTimer(id: string) {
  const before = findEntry(id)
  const res = await timerAction(id, 'stop', 'Detener', localStop)
  const done = res ?? findEntry(id)
  if (done) {
    showSnack(`Detenido «${done.description || 'Sin descripción'}» · ${fmtDuration(elapsedMs(done), state.settings.duration_format)}`, {
      actionLabel: 'Deshacer',
      action: () => {
        if (before) void undoStop(id)
      },
    })
    void refreshProgress()
  }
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
      const next: TimeEntry = { ...prev, ...patch, _pending: true } as TimeEntry
      if ((patch.start_time || patch.end_time) && prev.state === 'completed') {
        const s = patch.start_time ?? prev.start_time
        const e = patch.end_time ?? prev.end_time ?? s
        next.segments = [{ started_at: s, ended_at: e }]
        next.start_time = s
        next.end_time = e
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
  await mutate<void>({
    label: 'Eliminar registro',
    method: 'DELETE',
    path: `/entries/${id}`,
    optimistic: () => removeEntryLocal(id),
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

// Attachments -------------------------------------------------------------------

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

export async function uploadAttachment(entryId: string, file: File, onProgress?: (f: number) => void): Promise<AttachmentMeta> {
  if (file.size > MAX_ATTACHMENT_BYTES) throw new Error('El archivo supera 25 MiB')
  if (entryId.startsWith('tmp-')) throw new Error('Espera a que el registro se sincronice para adjuntar archivos')
  const meta = normalizeAttachment(await api.uploadAttachment(entryId, file, onProgress))
  if (!meta) throw new Error('El servidor devolvió un adjunto con formato inesperado')
  const e = findEntry(entryId)
  // Only the attachment list changes: description/notes being edited in the
  // open editor live in its local state and are never overwritten here.
  if (e) upsertEntry({ ...e, attachments: [...(e.attachments ?? []).filter((a) => a.id !== meta.id), meta] })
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

export async function saveGoal(id: string | null, body: GoalInput) {
  const res = await mutate<Goal>({
    label: id ? 'Guardar objetivo' : 'Crear objetivo',
    method: id ? 'PATCH' : 'POST',
    path: id ? `/goals/${id}` : '/goals',
    body,
    optimistic: () => {
      if (id) set((s) => ({ goals: s.goals.map((g) => (g.id === id ? { ...g, ...body } : g)) }))
    },
    commit: (g) => set((s) => ({ goals: [...s.goals.filter((x) => x.id !== g.id), g] })),
  })
  await refreshProgress()
  return res
}

export async function deleteGoal(id: string) {
  await mutate<void>({
    label: 'Eliminar objetivo',
    method: 'DELETE',
    path: `/goals/${id}`,
    optimistic: () => set((s) => ({ goals: s.goals.filter((g) => g.id !== id) })),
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
