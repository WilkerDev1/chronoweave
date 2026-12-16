// Safe persistence. Every read/write is wrapped: private windows, blocked site
// data and quota errors must never break the app (local work stays visible).
import type { AuthSession, Catalog, Goal, GoalProgress, PomodoroSession, ThemeMode, TimeEntry, User, UserSettings } from './types'

const KEYS = {
  serverUrl: 'cw.serverUrl',
  session: 'cw.session',
  mode: 'cw.mode',
  cache: 'cw.cache.v1',
  outbox: 'cw.outbox.v1',
  idMap: 'cw.outbox.idmap.v1',
  theme: 'cw.theme',
  lastSync: 'cw.lastSync',
  drafts: 'cw.drafts.v1',
  ui: 'cw.ui.v1',
} as const

export type BackendMode = 'remote' | 'local'

/**
 * Sync server used when nothing else is known (the app shells before sign-in).
 * A URL the user typed (stored in `cw.serverUrl`) always wins, so existing
 * setups such as a Tailscale `*.ts.net` address keep working untouched.
 */
export const DEFAULT_SERVER_URL = 'https://chrono.ishiroart.com'

export interface StoredSession extends AuthSession {
  user?: User
}

export interface CachedState {
  user: User | null
  catalog: Catalog
  timers: TimeEntry[]
  entries: TimeEntry[]
  settings: UserSettings | null
  goals: Goal[]
  progress: GoalProgress[]
  /** When `progress` was computed (epoch ms; absent in older caches). */
  progressAt?: number
  /** Last known Pomodoro session (absent in caches written by older builds). */
  pomodoro?: PomodoroSession | null
  /** `false` once the server answered that it has no Pomodoro routes. */
  pomodoroSupported?: boolean
}

export interface OutboxOp {
  id: string
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  path: string
  body?: unknown
  /** Temporary client id whose real server id this op will produce. */
  tempId?: string
  label: string
  createdAt: string
  attempts: number
}

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw == null ? fallback : (JSON.parse(raw) as T)
  } catch {
    return fallback
  }
}

function write(key: string, value: unknown) {
  try {
    if (value === undefined || value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* quota or blocked storage: keep running in memory */
  }
}

export const storage = {
  getServerUrl(): string {
    return read<string>(KEYS.serverUrl, '')
  },
  setServerUrl(url: string) {
    write(KEYS.serverUrl, url.trim().replace(/\/+$/, ''))
  },
  getSession(): StoredSession | null {
    return read<StoredSession | null>(KEYS.session, null)
  },
  setSession(session: StoredSession | null) {
    write(KEYS.session, session)
  },
  getMode(): BackendMode | null {
    return read<BackendMode | null>(KEYS.mode, null)
  },
  setMode(mode: BackendMode | null) {
    write(KEYS.mode, mode)
  },
  getCache(): CachedState | null {
    return read<CachedState | null>(KEYS.cache, null)
  },
  setCache(cache: CachedState | null) {
    write(KEYS.cache, cache)
  },
  getOutbox(): OutboxOp[] {
    return read<OutboxOp[]>(KEYS.outbox, [])
  },
  setOutbox(ops: OutboxOp[]) {
    write(KEYS.outbox, ops.length ? ops : null)
  },
  /** `tmp-*` → server id of every queued create that already reached the server. */
  getIdMap(): Record<string, string> {
    const m = read<Record<string, string> | null>(KEYS.idMap, null)
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {}
  },
  setIdMap(map: Record<string, string>) {
    write(KEYS.idMap, Object.keys(map).length ? map : null)
  },
  getTheme(): ThemeMode {
    const t = read<string>(KEYS.theme, 'system')
    return t === 'light' || t === 'dark' ? t : 'system'
  },
  setTheme(mode: ThemeMode) {
    try {
      localStorage.setItem(KEYS.theme, mode)
    } catch {
      /* ignore */
    }
  },
  getLastSync(): string | null {
    return read<string | null>(KEYS.lastSync, null)
  },
  setLastSync(iso: string | null) {
    write(KEYS.lastSync, iso)
  },
  getDraft(id: string): string | null {
    return read<Record<string, string>>(KEYS.drafts, {})[id] ?? null
  },
  setDraft(id: string, text: string | null) {
    const all = read<Record<string, string>>(KEYS.drafts, {})
    if (text == null) delete all[id]
    else all[id] = text
    write(KEYS.drafts, Object.keys(all).length ? all : null)
  },
  /** A missing, null or unreadable preference yields `fallback` (never a stored null). */
  getUi<T>(key: string, fallback: T): T {
    const all = read<Record<string, unknown> | null>(KEYS.ui, {})
    const v = all && typeof all === 'object' ? all[key] : undefined
    return v == null ? fallback : (v as T)
  },
  /** null / undefined removes the preference. */
  setUi(key: string, value: unknown) {
    const raw = read<Record<string, unknown> | null>(KEYS.ui, {})
    const all = raw && typeof raw === 'object' ? raw : {}
    if (value == null) delete all[key]
    else all[key] = value
    write(KEYS.ui, Object.keys(all).length ? all : null)
  },
  /** Drops the cached snapshot and UI prefs; keeps session, outbox and note drafts. */
  clearLocalCache() {
    write(KEYS.cache, null)
    write(KEYS.ui, null)
    write(KEYS.lastSync, null)
  },
  clearAccount() {
    write(KEYS.session, null)
    write(KEYS.cache, null)
    write(KEYS.outbox, null)
    write(KEYS.idMap, null)
    write(KEYS.lastSync, null)
    write(KEYS.mode, null)
  },
}

// Minimal IndexedDB blob store used for attachments in local (device-only) mode.
const DB_NAME = 'chronoweave-files'
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB no disponible'))
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore('blobs')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export const blobStore = {
  async put(id: string, blob: Blob): Promise<void> {
    const db = await openDb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite')
      tx.objectStore('blobs').put(blob, id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  },
  async get(id: string): Promise<Blob | null> {
    const db = await openDb()
    return new Promise((resolve, reject) => {
      const req = db.transaction('blobs').objectStore('blobs').get(id)
      req.onsuccess = () => resolve((req.result as Blob | undefined) ?? null)
      req.onerror = () => reject(req.error)
    })
  },
  async remove(id: string): Promise<void> {
    const db = await openDb()
    await new Promise<void>((resolve) => {
      const tx = db.transaction('blobs', 'readwrite')
      tx.objectStore('blobs').delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    })
  },
}

export function uid(prefix = ''): string {
  try {
    return prefix + crypto.randomUUID()
  } catch {
    return prefix + Math.random().toString(36).slice(2) + Date.now().toString(36)
  }
}
