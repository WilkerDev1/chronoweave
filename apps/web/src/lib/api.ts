// Typed client for the ChronoWeave Rust Axum server (`/api/v1/*`).
//
// Two transports share one surface:
//  * remote — REST + SSE against `serverUrl` (same-origin "" by default, a
//    self-hosted sync server such as http://10.0.0.88:4311, or the URL the
//    Tauri shell reports through its IPC bridge);
//  * local  — a device-only backend persisted in localStorage/IndexedDB.
import { localBackend } from './localBackend'
import { normalizeAttachment, normalizeAttachments, normalizeEntries, normalizeEntry, normalizeStartResponse } from './normalize'
import { storage, type BackendMode, type StoredSession } from './storage'
import type {
  AttachmentMeta,
  AuthProviders,
  AuthSession,
  BackupDocument,
  Catalog,
  Client,
  CreateEntryInput,
  Goal,
  GoalInput,
  GoalProgress,
  PatchEntryInput,
  Project,
  QuickActivity,
  StartTimerInput,
  Tag,
  Task,
  TimeEntry,
  User,
  UserSettings,
  WearPairCode,
} from './types'
import { browserTimeZone } from './types'

export { ApiError, NetworkError, isNetworkError, isApiError, errorMessage } from './errors'
import { ApiError, NetworkError } from './errors'

export interface RequestOptions {
  body?: unknown
  query?: Record<string, string | number | boolean | undefined | null>
  form?: FormData
  raw?: boolean
  auth?: boolean
  onProgress?: (fraction: number) => void
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

// ---------------------------------------------------------------------------
// Tauri IPC bridge detection
// ---------------------------------------------------------------------------

interface TauriInternals {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

function tauri(): TauriInternals | null {
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals }
  return w.__TAURI_INTERNALS__ && typeof w.__TAURI_INTERNALS__.invoke === 'function' ? w.__TAURI_INTERNALS__ : null
}

export const isTauri = () => tauri() !== null

let tauriBase: string | null = null
/** Ask the desktop/Android shell for its embedded or configured server URL. */
export async function detectTauriServer(): Promise<string | null> {
  const t = tauri()
  if (!t) return null
  for (const cmd of ['get_server_url', 'server_url']) {
    try {
      const v = await t.invoke(cmd)
      if (typeof v === 'string' && v) {
        tauriBase = v.replace(/\/+$/, '')
        return tauriBase
      }
    } catch {
      /* command not exposed by this shell build */
    }
  }
  return null
}

export function serverBase(): string {
  const stored = storage.getServerUrl()
  if (stored) return stored
  if (tauriBase) return tauriBase
  if (isTauri()) return 'http://127.0.0.1:4311'
  return ''
}

export function serverHost(): string {
  const base = serverBase()
  if (!base) return typeof location !== 'undefined' ? location.host : 'este origen'
  try {
    return new URL(base).host
  } catch {
    return base
  }
}

// ---------------------------------------------------------------------------
// Session handling
// ---------------------------------------------------------------------------

let session: StoredSession | null = storage.getSession()
let mode: BackendMode | null = storage.getMode()
let onAuthLost: (() => void) | null = null

export const auth = {
  get session() {
    return session
  },
  get mode() {
    return mode
  },
  setMode(m: BackendMode | null) {
    mode = m
    storage.setMode(m)
  },
  setSession(s: StoredSession | null) {
    session = s
    storage.setSession(s)
  },
  onLost(cb: () => void) {
    onAuthLost = cb
  },
}

let refreshing: Promise<boolean> | null = null

async function refreshTokens(): Promise<boolean> {
  if (!session?.refresh_token) return false
  if (!refreshing) {
    // The token this refresh spends. If the session changes meanwhile (logout, or a new
    // login), the answer belongs to a dead session and must not be written back.
    const used = session.refresh_token
    refreshing = (async () => {
      try {
        let res: Response
        try {
          res = await fetch(`${serverBase()}/api/v1/auth/refresh`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ refresh_token: used }),
          })
        } catch {
          throw new NetworkError()
        }
        if (!res.ok) return false
        let data: AuthSession
        try {
          data = parseJsonBody<AuthSession>(res.headers.get('content-type'), await res.text())
        } catch {
          // An HTML page or malformed body is not a session: treat as a failed refresh.
          return false
        }
        if (!data || typeof data !== 'object' || typeof data.access_token !== 'string') return false
        if (!session || session.refresh_token !== used) return false
        auth.setSession({ ...session, ...data, user: data.user ?? session.user })
        return true
      } finally {
        setTimeout(() => (refreshing = null), 0)
      }
    })()
  }
  return refreshing
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const qs = new URLSearchParams()
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
  const q = qs.toString()
  return `${serverBase()}/api/v1${path}${q ? `?${q}` : ''}`
}

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

/** Error code for bodies that are not the JSON the API promises (HTML, junk). */
export const UNEXPECTED_RESPONSE = 'unexpected_response'
const UNEXPECTED_MESSAGE = 'El servidor no respondió como esperábamos. Revisa la dirección y vuelve a intentarlo.'

export function unexpectedResponse(status = 502): ApiError {
  return new ApiError(status, UNEXPECTED_MESSAGE, UNEXPECTED_RESPONSE)
}

export const isUnexpectedResponse = (e: unknown): boolean => e instanceof ApiError && e.code === UNEXPECTED_RESPONSE

const looksLikeHtml = (text: string) => /^\s*</.test(text)

/**
 * Parse a non-empty body as JSON. HTML (an SPA fallback page, a proxy error,
 * a captive portal) is rejected even on HTTP 200, and parse failures never
 * leak `Unexpected token '<'` or the raw body to the interface.
 */
function parseJsonBody<T>(contentType: string | null, text: string): T {
  const ct = (contentType ?? '').toLowerCase()
  if (ct.includes('text/html') || ct.includes('application/xhtml') || looksLikeHtml(text)) throw unexpectedResponse()
  try {
    return JSON.parse(text) as T
  } catch {
    throw unexpectedResponse()
  }
}

/** Server text that is safe to show: short, plain, without markup or env keys. */
function safeServerMessage(msg: unknown): string | null {
  if (typeof msg !== 'string') return null
  const m = msg.trim()
  if (!m || m.length > 240) return null
  if (/[<>{}]/.test(m)) return null
  if (/\b[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\b/.test(m)) return null // GOOGLE_CLIENT_ID, DATABASE_URL…
  if (/\b(?:Unexpected token|SyntaxError|TypeError|stack|panicked|thread '|at \w+ \()/i.test(m)) return null
  return m
}

function genericStatusMessage(status: number): string {
  if (status === 404 || status === 405) return UNEXPECTED_MESSAGE
  if (status === 429) return 'Demasiados intentos. Espera un momento y vuelve a intentarlo.'
  if (status >= 500) return 'El servidor tuvo un problema. Vuelve a intentarlo en unos minutos.'
  return `El servidor rechazó la solicitud (${status}).`
}

async function parseError(res: Response): Promise<ApiError> {
  let message: string | null = null
  let code: string | undefined
  let field: string | undefined
  let text = ''
  try {
    text = await res.text()
  } catch {
    /* body unreadable */
  }
  let parsed = false
  if (text && !looksLikeHtml(text) && !(res.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) {
    try {
      const data = JSON.parse(text)
      parsed = true
      const err = data?.error ?? data
      if (typeof err === 'string') message = safeServerMessage(err)
      else if (err && typeof err === 'object') {
        message = safeServerMessage(err.message)
        code = typeof err.code === 'string' ? err.code : undefined
        field = typeof err.field === 'string' ? err.field : undefined
      }
    } catch {
      /* non-JSON body */
    }
  }
  if (!parsed && text && (res.status === 404 || res.status === 405 || looksLikeHtml(text))) code = UNEXPECTED_RESPONSE
  return new ApiError(res.status, message ?? genericStatusMessage(res.status), code, field)
}

function xhrUpload<T>(url: string, form: FormData, token: string | undefined, onProgress?: (f: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (ev) => ev.lengthComputable && onProgress?.(ev.loaded / ev.total)
    xhr.onerror = () => reject(new NetworkError())
    xhr.onload = () => {
      const text = xhr.responseText ?? ''
      const ok = xhr.status >= 200 && xhr.status < 300
      let data: unknown = null
      if (text.trim()) {
        try {
          data = parseJsonBody<unknown>(xhr.getResponseHeader('content-type'), text)
        } catch (e) {
          if (ok) return reject(e)
        }
      }
      if (ok) resolve(data as T)
      else {
        const err = (data as { error?: { message?: string } | string } | null)?.error
        const msg = safeServerMessage(typeof err === 'string' ? err : err?.message)
        reject(new ApiError(xhr.status, msg ?? genericStatusMessage(xhr.status)))
      }
    }
    xhr.send(form)
  })
}

async function remoteRequest<T>(method: Method, path: string, opts: RequestOptions = {}, retried = false): Promise<T> {
  const url = buildUrl(path, opts.query)
  const token = opts.auth === false ? undefined : session?.access_token
  if (opts.form && opts.onProgress) {
    try {
      return await xhrUpload<T>(url, opts.form, token, opts.onProgress)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && opts.auth !== false && !retried) {
        if (await refreshTokens()) return remoteRequest<T>(method, path, opts, true)
        onAuthLost?.()
      }
      throw e
    }
  }
  const headers: Record<string, string> = { Accept: opts.raw ? '*/*' : 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  let body: BodyInit | undefined
  if (opts.form) body = opts.form
  else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  let res: Response
  try {
    res = await fetch(url, { method, headers, body })
  } catch {
    throw new NetworkError()
  }
  if (res.status === 401 && opts.auth !== false && !retried) {
    if (await refreshTokens()) return remoteRequest<T>(method, path, opts, true)
    onAuthLost?.()
  }
  if (!res.ok) throw await parseError(res)
  if (opts.raw) {
    // A raw download answered with an HTML page (SPA fallback, proxy or captive portal)
    // is not the file: reject it so callers can fall back (e.g. the client-side CSV).
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('text/html') || ct.includes('application/xhtml')) throw unexpectedResponse()
    return (await res.blob()) as T
  }
  if (res.status === 204) return undefined as T
  let text: string
  try {
    text = await res.text()
  } catch {
    throw new NetworkError()
  }
  if (!text.trim()) return undefined as T
  return parseJsonBody<T>(res.headers.get('content-type'), text)
}

export async function request<T>(method: Method, path: string, opts: RequestOptions = {}): Promise<T> {
  if (mode === 'local') return localBackend.request<T>(method, path, opts)
  return remoteRequest<T>(method, path, opts)
}

// Tolerant list unwrapping: endpoints may return `[...]` or `{ items|entries|... }`.
export function asList<T>(data: unknown, ...keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[]
  if (data && typeof data === 'object') {
    for (const k of [...keys, 'items', 'data', 'results']) {
      const v = (data as Record<string, unknown>)[k]
      if (Array.isArray(v)) return v as T[]
    }
  }
  return []
}

function unwrap<T>(data: unknown, key: string): T {
  if (data && typeof data === 'object' && key in (data as object)) return (data as Record<string, T>)[key]
  return data as T
}

const enc = encodeURIComponent

// ---------------------------------------------------------------------------
// Endpoint surface
// ---------------------------------------------------------------------------

export interface ProjectJournal {
  entries: TimeEntry[]
  attachments: AttachmentMeta[]
}

/** Throws a typed error instead of letting a malformed body reach the UI. */
function entryOrThrow(raw: unknown): TimeEntry {
  const e = normalizeEntry(raw)
  if (!e) throw new ApiError(502, 'Respuesta del servidor con formato inesperado')
  return e
}

/**
 * Project Bitácora. The Rust server answers `ProjectJournal { days: [{ date,
 * total_seconds, entries }] , ... }`; the local backend and older builds answer
 * a flat `{ entries, attachments }` or a bare array. Flatten all of them.
 */
export function flattenJournal(data: unknown): ProjectJournal {
  let rawEntries: unknown[] = []
  const days = data && typeof data === 'object' && !Array.isArray(data) ? (data as { days?: unknown }).days : undefined
  if (Array.isArray(days)) {
    for (const d of days) {
      const list = d && typeof d === 'object' ? (d as { entries?: unknown }).entries : undefined
      if (Array.isArray(list)) rawEntries.push(...list)
    }
  }
  if (!rawEntries.length) rawEntries = asList<unknown>(data, 'entries')
  const seen = new Set<string>()
  const entries = normalizeEntries(rawEntries)
    .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
    .sort((a, b) => b.start_time.localeCompare(a.start_time))
  const explicit = normalizeAttachments(asList<unknown>(data, 'attachments'))
  const attachments = (explicit.length ? explicit : entries.flatMap((e) => e.attachments)).filter((a) => !a.deleted_at)
  return { entries, attachments }
}

/** Local calendar date `YYYY-MM-DD` of an instant in an IANA zone (server `NaiveDate`). */
export function localDateParam(ms: number, tz?: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || browserTimeZone(),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms))
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
    return `${get('year')}-${get('month')}-${get('day')}`
  } catch {
    const d = new Date(ms)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  }
}

/**
 * Query for `/reports/analytics` and `/reports/export.csv`, matching
 * `tracker_core::api::ReportQuery { from, to: NaiveDate, deep_work_threshold_seconds }`.
 * `from`/`to` are inclusive local dates; the server resolves the timezone from
 * the user's settings.
 */
export interface ReportRange {
  from: string
  to: string
  deepWorkMins?: number
}

/**
 * `/auth/providers` must be a JSON object carrying both booleans. The Rust
 * server answers `{ email, google }`; older builds `{ email_enabled,
 * google_enabled }`. Anything else is an unexpected response, never "Google off".
 */
function parseProviders(data: unknown): AuthProviders {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw unexpectedResponse()
  const d = data as Record<string, unknown>
  const google = typeof d.google_enabled === 'boolean' ? d.google_enabled : d.google
  const email = typeof d.email_enabled === 'boolean' ? d.email_enabled : d.email
  if (typeof google !== 'boolean' || typeof email !== 'boolean') throw unexpectedResponse()
  return { google_enabled: google, email_enabled: email }
}

export const api = {
  // Auth -------------------------------------------------------------------
  providers: async (): Promise<AuthProviders> => parseProviders(await remoteRequest<unknown>('GET', '/auth/providers', { auth: false })),
  register: (email: string, password: string, display_name: string) =>
    remoteRequest<AuthSession>('POST', '/auth/register', {
      body: { email, password, display_name, timezone: browserTimeZone() },
      auth: false,
    }),
  login: (email: string, password: string) =>
    remoteRequest<AuthSession>('POST', '/auth/login', { body: { email, password }, auth: false }),
  logout: () => remoteRequest<void>('POST', '/auth/logout', { body: { refresh_token: session?.refresh_token } }),
  me: async () => unwrap<User>(await request<unknown>('GET', '/auth/me'), 'user'),
  googleStartUrl: () => {
    const redirect = typeof location !== 'undefined' ? location.href.split('#')[0] : ''
    return `${serverBase()}/api/v1/auth/google/start?redirect_uri=${enc(redirect)}`
  },
  wearPairCreate: () => request<WearPairCode>('POST', '/auth/wear-pair/create'),

  // Catalog ----------------------------------------------------------------
  catalog: () => request<Catalog>('GET', '/catalog'),
  clients: {
    create: (b: Partial<Client>) => request<Client>('POST', '/clients', { body: b }),
    update: (id: string, b: Partial<Client>) => request<Client>('PATCH', `/clients/${id}`, { body: b }),
    remove: (id: string) => request<void>('DELETE', `/clients/${id}`),
  },
  projects: {
    create: (b: Partial<Project>) => request<Project>('POST', '/projects', { body: b }),
    update: (id: string, b: Partial<Project>) => request<Project>('PATCH', `/projects/${id}`, { body: b }),
    remove: (id: string) => request<void>('DELETE', `/projects/${id}`),
    /**
     * `include_planned` is sent explicitly: the server (and the local backend)
     * default to logged-only so older clients see the journal they expect.
     */
    journal: async (id: string, opts: { includePlanned?: boolean } = {}): Promise<ProjectJournal> =>
      flattenJournal(
        await request<unknown>('GET', `/projects/${id}/journal`, opts.includePlanned ? { query: { include_planned: true } } : {}),
      ),
  },
  tasks: {
    create: (b: Partial<Task>) => request<Task>('POST', '/tasks', { body: b }),
    update: (id: string, b: Partial<Task>) => request<Task>('PATCH', `/tasks/${id}`, { body: b }),
    remove: (id: string) => request<void>('DELETE', `/tasks/${id}`),
  },
  tags: {
    create: (b: Partial<Tag>) => request<Tag>('POST', '/tags', { body: b }),
    update: (id: string, b: Partial<Tag>) => request<Tag>('PATCH', `/tags/${id}`, { body: b }),
    remove: (id: string) => request<void>('DELETE', `/tags/${id}`),
  },
  quickActivities: {
    create: (b: Partial<QuickActivity>) => request<QuickActivity>('POST', '/quick-activities', { body: b }),
    update: (id: string, b: Partial<QuickActivity>) => request<QuickActivity>('PATCH', `/quick-activities/${id}`, { body: b }),
    remove: (id: string) => request<void>('DELETE', `/quick-activities/${id}`),
  },

  // Timers -----------------------------------------------------------------
  timers: async () => normalizeEntries(asList<unknown>(await request<unknown>('GET', '/timers'), 'timers', 'entries')),
  /** Remote: `{ started, stopped[] }`; local-only: a bare entry. Always unwrapped. */
  startTimer: async (b: StartTimerInput) => {
    const res = normalizeStartResponse(await request<unknown>('POST', '/timers/start', { body: { exclusive: false, ...b } }))
    if (!res.started) throw new ApiError(502, 'Respuesta del servidor con formato inesperado')
    return { started: res.started, stopped: res.stopped }
  },
  pauseTimer: async (id: string) => entryOrThrow(await request<unknown>('POST', `/timers/${id}/pause`)),
  resumeTimer: async (id: string) => entryOrThrow(await request<unknown>('POST', `/timers/${id}/resume`)),
  stopTimer: async (id: string) => entryOrThrow(await request<unknown>('POST', `/timers/${id}/stop`)),

  // Entries ----------------------------------------------------------------
  entries: async (from: string, to: string) =>
    normalizeEntries(asList<unknown>(await request<unknown>('GET', '/entries', { query: { from, to } }), 'entries')),
  entry: async (id: string) => entryOrThrow(await request<unknown>('GET', `/entries/${id}`)),
  createEntry: async (b: CreateEntryInput) => entryOrThrow(await request<unknown>('POST', '/entries', { body: b })),
  patchEntry: async (id: string, b: PatchEntryInput) => entryOrThrow(await request<unknown>('PATCH', `/entries/${id}`, { body: b })),
  deleteEntry: (id: string) => request<void>('DELETE', `/entries/${id}`),
  restoreEntry: async (id: string) => entryOrThrow(await request<unknown>('POST', `/entries/${id}/restore`)),
  trash: async () => normalizeEntries(asList<unknown>(await request<unknown>('GET', '/trash'), 'entries')),
  descriptions: async (q: string) => {
    const data = await request<unknown>('GET', '/descriptions', { query: { q } })
    return asList<string | { description: string }>(data, 'descriptions').map((d) => (typeof d === 'string' ? d : d.description))
  },

  // Attachments --------------------------------------------------------------
  uploadAttachment: (entryId: string, file: File, onProgress?: (f: number) => void) => {
    const form = new FormData()
    form.append('file', file, file.name)
    return request<unknown>('POST', `/entries/${entryId}/attachments`, { form, onProgress, query: undefined }).then((d) => {
      const meta = normalizeAttachment(unwrap<unknown>(d, 'attachment'))
      if (!meta) throw new ApiError(502, 'Respuesta del servidor con formato inesperado')
      // The server may omit the name it sanitised; never leave it blank.
      return meta.name ? meta : { ...meta, name: file.name, filename: file.name }
    })
  },
  attachmentBlob: (id: string) => request<Blob>('GET', `/attachments/${id}/content`, { raw: true }),
  deleteAttachment: (id: string) => request<void>('DELETE', `/attachments/${id}`),

  // Goals --------------------------------------------------------------------
  goals: async () => asList<Goal>(await request<unknown>('GET', '/goals'), 'goals'),
  createGoal: (b: GoalInput) => request<Goal>('POST', '/goals', { body: b }),
  updateGoal: (id: string, b: Partial<GoalInput>) => request<Goal>('PATCH', `/goals/${id}`, { body: b }),
  deleteGoal: (id: string) => request<void>('DELETE', `/goals/${id}`),
  goalProgress: async (tz?: string) =>
    asList<GoalProgress>(await request<unknown>('GET', '/goals/progress', { query: { tz } }), 'progress', 'goals'),

  // Reports --------------------------------------------------------------------
  analytics: (r: ReportRange) =>
    request<unknown>('GET', '/reports/analytics', {
      query: { from: r.from, to: r.to, deep_work_threshold_seconds: r.deepWorkMins ? r.deepWorkMins * 60 : undefined },
    }),
  exportCsv: (r: ReportRange) => request<Blob>('GET', '/reports/export.csv', { query: { from: r.from, to: r.to }, raw: true }),

  // Settings & backup ------------------------------------------------------------
  settings: async () => unwrap<UserSettings>(await request<unknown>('GET', '/settings'), 'settings'),
  saveSettings: (s: UserSettings) => request<UserSettings>('PUT', '/settings', { body: s }),
  backup: () => request<BackupDocument>('GET', '/backup'),
  restoreBackup: (doc: BackupDocument) => request<unknown>('POST', '/backup/restore', { body: doc }),
}

// ---------------------------------------------------------------------------
// Server-sent events: live invalidation & cross-device sync
// ---------------------------------------------------------------------------

export type LiveStatus = 'connecting' | 'open' | 'closed'

export function openEvents(onEvent: (type: string) => void, onStatus: (s: LiveStatus) => void): () => void {
  if (mode !== 'remote' || typeof EventSource === 'undefined') return () => {}
  let es: EventSource | null = null
  let closed = false
  let retry = 1000
  let timer: ReturnType<typeof setTimeout> | undefined

  const connect = () => {
    if (closed || !session?.access_token) return
    onStatus('connecting')
    es = new EventSource(`${serverBase()}/api/v1/events?token=${enc(session.access_token)}`)
    es.onopen = () => {
      retry = 1000
      onStatus('open')
    }
    es.onmessage = (ev) => onEvent(parseType(ev.data) ?? 'message')
    for (const t of ['invalidate', 'entries', 'timers', 'catalog', 'goals', 'settings', 'sync']) {
      es.addEventListener(t, () => onEvent(t))
    }
    es.onerror = () => {
      es?.close()
      es = null
      onStatus('closed')
      if (closed) return
      timer = setTimeout(async () => {
        try {
          await refreshTokens()
        } catch {
          /* still offline; reconnect attempt will tell */
        }
        connect()
      }, retry)
      retry = Math.min(retry * 2, 30_000)
    }
  }
  connect()
  return () => {
    closed = true
    clearTimeout(timer)
    es?.close()
  }
}

function parseType(data: string): string | null {
  try {
    const v = JSON.parse(data)
    return typeof v?.type === 'string' ? v.type : typeof v?.kind === 'string' ? v.kind : null
  } catch {
    return null
  }
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}
