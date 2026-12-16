// Typed client for the ChronoWeave Rust Axum server (`/api/v1/*`).
//
// Two transports share one surface:
//  * remote — REST + SSE against `serverUrl` (same-origin "" in a browser, a
//    self-hosted sync server such as http://10.0.0.88:4311, the URL the Tauri
//    shell reports through its IPC bridge, or `DEFAULT_SERVER_URL`
//    https://chrono.ishiroart.com inside the shell);
//  * local  — a device-only backend persisted in localStorage/IndexedDB.
import { localBackend } from './localBackend'
import {
  normalizeAttachment,
  normalizeAttachments,
  normalizeEntries,
  normalizeEntry,
  normalizePomodoroState,
  normalizeStartPomodoro,
  normalizeStartResponse,
} from './normalize'
import { DEFAULT_SERVER_URL, storage, type BackendMode, type StoredSession } from './storage'
import { clearWearCredentials, syncWearCredentials } from './wearBridge'
import type {
  AccountSession,
  AdminOverview,
  AdminResetResult,
  AdminUserPatch,
  AdminUserSummary,
  AttachmentMeta,
  AuthProviders,
  SupabaseAuthConfig,
  DeviceInfo,
  DeviceKind,
  PasswordChangeInput,
  PasswordChangeResult,
  AuthSession,
  BackupDocument,
  Catalog,
  Client,
  CreateEntryInput,
  Goal,
  GoalInput,
  GoalProgress,
  PatchEntryInput,
  PomodoroSession,
  Project,
  QuickActivity,
  ReportAttachmentItem,
  ReportAttachmentsPage,
  ReportAttachmentsQuery,
  SplitEntryResult,
  StartPomodoroResponse,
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
  /** Cancels the request (e.g. stale results after a filter change); rejects with an `AbortError`. */
  signal?: AbortSignal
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

/**
 * Server the app talks to: the address the user chose, else the one the app
 * shell reports, else (inside the shell) `DEFAULT_SERVER_URL`. A browser served
 * by the server itself uses its own origin.
 */
export function serverBase(): string {
  const stored = storage.getServerUrl()
  if (stored) return stored
  if (tauriBase) return tauriBase
  if (isTauri()) return DEFAULT_SERVER_URL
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

/** Why the session ended on the server's say-so: tokens expired/revoked, or the account was disabled. */
export type AuthLostReason = 'expired' | 'disabled'

/** Error codes the server uses on 403 for the signed-in account itself. */
export const ACCOUNT_DISABLED = 'account_disabled'
export const PASSWORD_CHANGE_REQUIRED = 'password_change_required'

let onAuthLostCb: ((reason: AuthLostReason) => void) | null = null
let onPasswordChangeCb: (() => void) | null = null

/**
 * End the session locally once. Only a live remote session can be lost: answers that
 * arrive after a sign-out (or a second failure from the same burst) are ignored, so a
 * disabled account is never reported again as an expired one.
 */
function onAuthLost(reason: AuthLostReason = 'expired') {
  if (mode !== 'remote' || !session) return
  onAuthLostCb?.(reason)
}

/** React to 403s that describe the signed-in account rather than the request. */
function accountGate(e: unknown, authed: boolean) {
  if (!authed || !(e instanceof ApiError) || e.status !== 403) return
  if (e.code === ACCOUNT_DISABLED) onAuthLost('disabled')
  else if (e.code === PASSWORD_CHANGE_REQUIRED) onPasswordChangeCb?.()
}

/** A 401/422 about the password the user typed, not about the access token. */
const isPasswordRejection = (e: ApiError) => e.field === 'current_password' || e.code === 'invalid_password'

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
    const had = session !== null
    session = s
    storage.setSession(s)
    // Login, register, Google return and every token refresh land here: hand the
    // token to the phone's Wear bridge so watch taps reach the server over
    // Bluetooth. Sign-out (and a disabled account) clears it.
    if (s?.access_token && mode === 'remote') syncWearCredentials(serverBase(), s.access_token)
    else if (!s && had) clearWearCredentials()
  },
  onLost(cb: (reason: AuthLostReason) => void) {
    onAuthLostCb = cb
  },
  /** The server refuses the request until the temporary password is replaced. */
  onPasswordChangeRequired(cb: () => void) {
    onPasswordChangeCb = cb
  },
}

/** Re-sends the restored session to the Wear bridge (startup, after the server URL is known). */
export function resyncWearCredentials(): void {
  if (mode === 'remote' && session?.access_token) syncWearCredentials(serverBase(), session.access_token)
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
        if (!res.ok) {
          // A disabled account answers the refresh with 403 account_disabled: end the
          // session now (only if it is still the one this refresh spent).
          if (res.status === 403 && session?.refresh_token === used) {
            const err = await parseError(res)
            if (err.code === ACCOUNT_DISABLED) onAuthLost('disabled')
          }
          return false
        }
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
        const err = (data as { error?: { message?: string; code?: unknown; field?: unknown } | string } | null)?.error
        const msg = safeServerMessage(typeof err === 'string' ? err : err?.message)
        const code = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : undefined
        const field = err && typeof err === 'object' && typeof err.field === 'string' ? err.field : undefined
        reject(new ApiError(xhr.status, msg ?? genericStatusMessage(xhr.status), code, field))
      }
    }
    xhr.send(form)
  })
}

async function remoteRequest<T>(method: Method, path: string, opts: RequestOptions = {}, retried = false): Promise<T> {
  const url = buildUrl(path, opts.query)
  const authed = opts.auth !== false
  const token = authed ? session?.access_token : undefined
  if (opts.form && opts.onProgress) {
    try {
      return await xhrUpload<T>(url, opts.form, token, opts.onProgress)
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && authed && !retried && !isPasswordRejection(e)) {
        if (await refreshTokens()) return remoteRequest<T>(method, path, opts, true)
        onAuthLost('expired')
      }
      accountGate(e, authed)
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
    res = await fetch(url, { method, headers, body, signal: opts.signal })
  } catch (e) {
    // A cancelled request is not a connectivity problem: let callers ignore it.
    if (opts.signal?.aborted) throw e
    throw new NetworkError()
  }
  if (res.status === 401 && authed && !retried) {
    // A wrong current password is the user's typo, not an expired token: never spend a
    // refresh (or end the session) on it.
    const peek = await parseError(res.clone())
    if (isPasswordRejection(peek)) throw peek
    if (await refreshTokens()) return remoteRequest<T>(method, path, opts, true)
    onAuthLost('expired')
  }
  if (!res.ok) {
    const err = await parseError(res)
    accountGate(err, authed)
    throw err
  }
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
  if (mode === 'local') {
    const res = await localBackend.request<T>(method, path, opts)
    if (opts.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError')
    return res
  }
  return remoteRequest<T>(method, path, opts)
}

/** `true` for the rejection of a request cancelled through `RequestOptions.signal`. */
export const isAbortError = (e: unknown): boolean => e instanceof DOMException && e.name === 'AbortError'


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
  const out: AuthProviders = { google_enabled: google, email_enabled: email }
  if (typeof d.registration_open === 'boolean') out.registration_open = d.registration_open
  out.supabase = parseSupabase(d.supabase)
  return out
}

/** `supabase: { url, anon_key, google }`; anything malformed means "not configured". */
function parseSupabase(raw: unknown): SupabaseAuthConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const s = raw as Record<string, unknown>
  if (typeof s.url !== 'string' || typeof s.anon_key !== 'string' || !s.anon_key) return null
  let url: URL
  try {
    url = new URL(s.url)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(url.hostname)) return null
  return { url: s.url.replace(/\/+$/, ''), anon_key: s.anon_key, google: s.google === true }
}

/** Inside the native Android app (Tauri on Android), not an Android browser. */
export const isNativeAndroid = () => isTauri() && typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)

/** Inside the native Desktop app (Tauri on Linux/macOS/Windows, not Android). */
export const isNativeDesktop = () => isTauri() && !isNativeAndroid()

/**
 * Starts the ephemeral localhost OAuth callback server on desktop Tauri and
 * returns its `http://127.0.0.1:<port>/auth/callback` redirect URI.
 */
export async function startDesktopOAuthLoopback(): Promise<string | null> {
  const t = tauri()
  if (!t || !isNativeDesktop()) return null
  try {
    const uri = await t.invoke('start_oauth_loopback')
    return typeof uri === 'string' && uri.startsWith('http://127.0.0.1:') ? uri : null
  } catch {
    return null
  }
}

/**
 * Opens a URL outside the app: the real system browser on Android (via MainActivity's
 * `__cwAndroid.openBrowser` Intent.ACTION_VIEW, never inside the embedded WebView),
 * the system browser on desktop Tauri, or a new tab in a browser. Resolves false if nothing opened.
 */
export async function openExternalUrl(url: string): Promise<boolean> {
  if (typeof window !== 'undefined') {
    const android = (window as unknown as { __cwAndroid?: { openBrowser?: (u: string) => boolean } }).__cwAndroid
    if (android && typeof android.openBrowser === 'function') {
      try {
        if (android.openBrowser(url)) return true
      } catch {
        /* fall through to shell plugin */
      }
    }
  }
  const t = tauri()
  if (t) {
    try {
      await t.invoke('plugin:shell|open', { path: url })
      return true
    } catch {
      /* shell plugin unavailable on Android: never trap OAuth in embedded WebView */
      if (isNativeAndroid()) return false
    }
  }
  try {
    // `noopener` makes window.open return null even when the tab opened.
    window.open(url, '_blank', 'noopener')
    return true
  } catch {
    return false
  }
}

/**
 * Public web address of the sync server, where e-mail links (recovery, confirmation)
 * land: this origin in a browser; inside the shell, the server's https address.
 */
export function webAppUrl(): string {
  if (!isTauri() && typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) return `${location.origin}/`
  const base = serverBase() || DEFAULT_SERVER_URL
  return /^https?:\/\//i.test(base) ? `${base.replace(/\/+$/, '')}/` : `${DEFAULT_SERVER_URL.replace(/\/+$/, '')}/`
}

// ---------------------------------------------------------------------------
// Device identity (sent on login/register; names the session in Mi cuenta)
// ---------------------------------------------------------------------------

function uaPlatform(ua: string): string {
  if (/Android/i.test(ua)) return 'Android'
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS'
  if (/CrOS/i.test(ua)) return 'ChromeOS'
  if (/Windows/i.test(ua)) return 'Windows'
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS'
  if (/Linux/i.test(ua)) return 'Linux'
  return ''
}

function uaBrowser(ua: string): string {
  if (/Edg\//.test(ua)) return 'Edge'
  if (/Firefox\//.test(ua)) return 'Firefox'
  if (/OPR\//.test(ua)) return 'Opera'
  if (/Chrome\//.test(ua)) return 'Chrome'
  if (/Safari\//.test(ua)) return 'Safari'
  return 'Navegador'
}

/**
 * `android` only inside the native Tauri Android app, `desktop` inside the Tauri desktop
 * shell, `web` for every browser (an Android phone's browser included). The server
 * classifies the Google sign-in callback as `web` too, so both paths agree.
 */
export function deviceKind(): DeviceKind {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  if (isTauri()) return /Android/i.test(ua) ? 'android' : 'desktop'
  return 'web'
}

export function deviceInfo(): DeviceInfo {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''
  const kind = deviceKind()
  const os = uaPlatform(ua)
  let name: string
  if (kind === 'desktop') name = `ChronoWeave para escritorio${os ? ` · ${os}` : ''}`
  else if (kind === 'android') name = 'ChronoWeave para Android'
  else if (os === 'Android') {
    const browser = uaBrowser(ua)
    name = browser === 'Navegador' ? 'Navegador Android' : `Navegador Android · ${browser}`
  } else name = `${uaBrowser(ua)}${os ? ` · ${os}` : ''}`
  return { device_name: name.slice(0, 80), device_kind: kind }
}

/**
 * Account and admin endpoints exist only on a sync server. They never fall back to
 * the local backend: in "Solo este dispositivo" the UI does not call them at all,
 * and a stray call fails fast instead of reaching the network.
 */
function accountRequest<T>(method: Method, path: string, opts: RequestOptions = {}): Promise<T> {
  if (mode !== 'remote') return Promise.reject(new ApiError(409, 'Conecta un servidor de sincronización para gestionar tu cuenta.', 'local_mode'))
  return remoteRequest<T>(method, path, opts)
}

const SESSION_KINDS: readonly DeviceKind[] = ['web', 'desktop', 'android', 'wear', 'unknown']

function normalizeSessions(data: unknown): AccountSession[] {
  return asList<Record<string, unknown>>(data, 'sessions')
    .filter((s) => s && typeof s === 'object' && typeof s.id === 'string')
    .map((s) => ({
      id: s.id as string,
      device_name: typeof s.device_name === 'string' && s.device_name.trim() ? s.device_name.trim() : null,
      device_kind: SESSION_KINDS.includes(s.device_kind as DeviceKind) ? (s.device_kind as DeviceKind) : 'unknown',
      created_at: typeof s.created_at === 'string' ? s.created_at : '',
      last_used_at: typeof s.last_used_at === 'string' ? s.last_used_at : null,
      expires_at: typeof s.expires_at === 'string' ? s.expires_at : '',
      is_current: s.is_current === true,
    }))
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function normalizeOverview(data: unknown): AdminOverview {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw unexpectedResponse()
  const d = data as Record<string, unknown>
  if (typeof d.registration_open !== 'boolean') throw unexpectedResponse()
  return {
    registration_open: d.registration_open,
    total_users: num(d.total_users),
    active_users: num(d.active_users),
    disabled_users: num(d.disabled_users),
    total_storage_bytes: num(d.total_storage_bytes),
  }
}

function normalizeAdminUser(raw: unknown): AdminUserSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const u = raw as Record<string, unknown>
  if (typeof u.id !== 'string' || typeof u.email !== 'string') return null
  return {
    id: u.id,
    email: u.email,
    display_name: typeof u.display_name === 'string' ? u.display_name : '',
    auth_provider: u.auth_provider as AdminUserSummary['auth_provider'],
    is_admin: u.is_admin === true,
    has_password: u.has_password === true,
    must_change_password: u.must_change_password === true,
    disabled_at: typeof u.disabled_at === 'string' ? u.disabled_at : null,
    created_at: typeof u.created_at === 'string' ? u.created_at : '',
    last_active_at: typeof u.last_active_at === 'string' ? u.last_active_at : null,
    entry_count: num(u.entry_count) ?? 0,
    attachment_count: num(u.attachment_count) ?? 0,
    storage_bytes: num(u.storage_bytes) ?? 0,
    active_session_count: num(u.active_session_count) ?? 0,
  }
}

function normalizeReportAttachments(raw: unknown): ReportAttachmentsPage {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { items?: unknown }).items)) throw unexpectedResponse()
  const r = raw as { items: unknown[]; next_cursor?: unknown }
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  const items = r.items
    .filter((i): i is Record<string, unknown> => !!i && typeof i === 'object' && typeof (i as { id?: unknown }).id === 'string')
    .map(
      (i): ReportAttachmentItem => ({
        id: i.id as string,
        entry_id: str(i.entry_id),
        entry_description: str(i.entry_description),
        entry_start_at: str(i.entry_start_at),
        entry_type: i.entry_type === 'planned' ? 'planned' : 'logged',
        project_id: typeof i.project_id === 'string' ? i.project_id : null,
        filename: str(i.filename) || 'archivo',
        mime_type: str(i.mime_type) || 'application/octet-stream',
        size_bytes: num(i.size_bytes) ?? 0,
        created_at: str(i.created_at),
      }),
    )
  return { items, next_cursor: typeof r.next_cursor === 'string' && r.next_cursor ? r.next_cursor : null }
}

function userOrThrow(raw: unknown): User {
  const u = unwrap<unknown>(raw, 'user')
  if (!u || typeof u !== 'object' || typeof (u as User).id !== 'string') throw unexpectedResponse()
  return u as User
}

export const api = {
  // Auth -------------------------------------------------------------------
  providers: async (): Promise<AuthProviders> => parseProviders(await remoteRequest<unknown>('GET', '/auth/providers', { auth: false })),
  register: (email: string, password: string, display_name: string) =>
    remoteRequest<AuthSession>('POST', '/auth/register', {
      body: { email, password, display_name, timezone: browserTimeZone(), ...deviceInfo() },
      auth: false,
    }),
  login: (email: string, password: string) =>
    remoteRequest<AuthSession>('POST', '/auth/login', { body: { email, password, ...deviceInfo() }, auth: false }),
  /** Trades a Supabase (GoTrue) access token for a ChronoWeave session. */
  supabaseExchange: (access_token: string) =>
    remoteRequest<AuthSession>('POST', '/auth/supabase/exchange', {
      body: { access_token, timezone: browserTimeZone(), ...deviceInfo() },
      auth: false,
    }),
  logout: () => remoteRequest<void>('POST', '/auth/logout', { body: { refresh_token: session?.refresh_token } }),
  me: async () => unwrap<User>(await request<unknown>('GET', '/auth/me'), 'user'),
  /** Google sign-in (signed out). The server only accepts same-origin relative paths as `redirect_to`. */
  googleStartUrl: () => `${serverBase()}/api/v1/auth/google/start?redirect_to=${enc('/')}`,
  wearPairCreate: () => request<WearPairCode>('POST', '/auth/wear-pair/create'),

  // Account (sync server only) ----------------------------------------------------
  account: {
    updateProfile: async (display_name: string) => userOrThrow(await accountRequest<unknown>('PATCH', '/account/profile', { body: { display_name } })),
    changePassword: async (input: PasswordChangeInput): Promise<PasswordChangeResult> => {
      const data = await accountRequest<unknown>('POST', '/account/password', { body: input })
      const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
      return { user: userOrThrow(d.user), revoked_sessions: num(d.revoked_sessions) ?? 0 }
    },
    unlinkGoogle: async () => userOrThrow(await accountRequest<unknown>('POST', '/account/google/unlink')),
    /**
     * Link Google to the signed-in account. The authenticated call returns Google's
     * authorize URL; the server comes back with `?google_linked=1` or `?google_error=…`
     * and never replaces the current session.
     */
    startGoogleLink: async (): Promise<string> => {
      const d = await accountRequest<{ authorize_url?: unknown } | undefined>('POST', '/account/google/link/start', { body: {} })
      const url = typeof d?.authorize_url === 'string' ? d.authorize_url : ''
      if (!/^https?:\/\//i.test(url)) throw unexpectedResponse()
      location.assign(url)
      return url
    },
    sessions: async () => normalizeSessions(await accountRequest<unknown>('GET', '/account/sessions')),
    revokeSession: (id: string) => accountRequest<void>('DELETE', `/account/sessions/${enc(id)}`),
    revokeOtherSessions: async () => {
      const d = await accountRequest<{ revoked?: unknown } | undefined>('POST', '/account/sessions/revoke-others')
      return num(d?.revoked) ?? 0
    },
    remove: (confirm_email: string, current_password?: string) =>
      accountRequest<void>('DELETE', '/account', { body: current_password ? { confirm_email, current_password } : { confirm_email } }),
  },

  // Administration (server metadata only, never user content) ------------------
  admin: {
    overview: async () => normalizeOverview(await accountRequest<unknown>('GET', '/admin/overview')),
    setRegistrationOpen: async (registration_open: boolean) => {
      const d = await accountRequest<{ registration_open?: unknown } | undefined>('PATCH', '/admin/config', { body: { registration_open } })
      if (typeof d?.registration_open !== 'boolean') throw unexpectedResponse()
      return d.registration_open
    },
    users: async () =>
      asList<unknown>(await accountRequest<unknown>('GET', '/admin/users'), 'users')
        .map(normalizeAdminUser)
        .filter((u): u is AdminUserSummary => u !== null),
    updateUser: async (id: string, patch: AdminUserPatch) => {
      const u = normalizeAdminUser(unwrap<unknown>(await accountRequest<unknown>('PATCH', `/admin/users/${enc(id)}`, { body: patch }), 'user'))
      if (!u) throw unexpectedResponse()
      return u
    },
    resetPassword: async (id: string): Promise<AdminResetResult> => {
      const d = await accountRequest<Record<string, unknown> | undefined>('POST', `/admin/users/${enc(id)}/reset-password`, { body: {} })
      if (!d || typeof d.temporary_password !== 'string' || !d.temporary_password) throw unexpectedResponse()
      return { user_id: typeof d.user_id === 'string' ? d.user_id : id, temporary_password: d.temporary_password, revoked_sessions: num(d.revoked_sessions) ?? 0 }
    },
    removeUser: (id: string) => accountRequest<void>('DELETE', `/admin/users/${enc(id)}`),
  },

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
  /** `at` (ISO UTC) stops at that instant; the server clamps it to [open segment start, now]. */
  stopTimer: async (id: string, at?: string) =>
    entryOrThrow(await request<unknown>('POST', `/timers/${id}/stop`, at ? { body: { at } } : {})),

  // Pomodoro ----------------------------------------------------------------
  /** Current session (due work resolved first). Older servers answer 404. */
  pomodoro: async (): Promise<PomodoroSession | null> => normalizePomodoroState(await request<unknown>('GET', '/pomodoro')),
  /** Body: `{ block_id, focus_seconds, short_seconds, long_seconds, entry }`. 409 = another block runs. */
  startPomodoro: async (body: unknown): Promise<StartPomodoroResponse> => {
    const res = normalizeStartPomodoro(await request<unknown>('POST', '/pomodoro/start', { body }))
    if (!res) throw new ApiError(502, 'Respuesta del servidor con formato inesperado')
    return res
  },
  pomodoroBreak: async () => normalizePomodoroState(await request<unknown>('POST', '/pomodoro/break')),
  pomodoroSkip: async () => normalizePomodoroState(await request<unknown>('POST', '/pomodoro/skip')),
  pomodoroReset: async () => normalizePomodoroState(await request<unknown>('POST', '/pomodoro/reset')),

  // Entries ----------------------------------------------------------------
  entries: async (from: string, to: string) =>
    normalizeEntries(asList<unknown>(await request<unknown>('GET', '/entries', { query: { from, to } }), 'entries')),
  entry: async (id: string) => entryOrThrow(await request<unknown>('GET', `/entries/${id}`)),
  createEntry: async (b: CreateEntryInput) => entryOrThrow(await request<unknown>('POST', '/entries', { body: b })),
  patchEntry: async (id: string, b: PatchEntryInput) => entryOrThrow(await request<unknown>('PATCH', `/entries/${id}`, { body: b })),
  deleteEntry: (id: string) => request<void>('DELETE', `/entries/${id}`),
  restoreEntry: async (id: string) => entryOrThrow(await request<unknown>('POST', `/entries/${id}/restore`)),
  /** «Dividir aquí»: `split_at` strictly inside a completed entry. Resolves both halves. */
  splitEntry: async (id: string, splitAt: string): Promise<SplitEntryResult> => {
    const d = await request<unknown>('POST', `/entries/${id}/split`, { body: { split_at: splitAt } })
    const r = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>
    const first = normalizeEntry(r.first)
    const second = normalizeEntry(r.second)
    if (!first || !second) throw unexpectedResponse()
    return { first, second }
  },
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
  /**
   * «Evidencias»: one page (12 by default, max 50) of files of the entries
   * the filtered report shows. Pass `next_cursor` back as `cursor` for «Ver más».
   */
  reportAttachments: async (q: ReportAttachmentsQuery, opts: { signal?: AbortSignal } = {}): Promise<ReportAttachmentsPage> => {
    const d = await request<unknown>('GET', '/reports/attachments', {
      signal: opts.signal,
      query: {
        from: q.from,
        to: q.to,
        project_ids: q.project_ids?.length ? q.project_ids.join(',') : undefined,
        tag_ids: q.tag_ids?.length ? q.tag_ids.join(',') : undefined,
        include_unassigned: q.include_unassigned || undefined,
        cursor: q.cursor || undefined,
        limit: q.limit,
      },
    })
    return normalizeReportAttachments(d)
  },

  // Wear OS --------------------------------------------------------------------
  /** Raw `GET /wear/snapshot` (the JSON the phone bridge forwards to the watch). */
  wearSnapshot: () => request<unknown>('GET', '/wear/snapshot'),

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

/**
 * Live invalidation. The Rust server emits named `change` events whose data is a
 * `ChangeNotice` (`{ entity_type, entity_id, revision, client_id, … }`), plus
 * `ready` / `resync`; `onEvent` receives the event name and the parsed data.
 */
export function openEvents(onEvent: (type: string, data?: unknown) => void, onStatus: (s: LiveStatus) => void): () => void {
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
    for (const t of ['invalidate', 'entries', 'timers', 'catalog', 'goals', 'settings', 'sync', 'change', 'resync']) {
      es.addEventListener(t, (ev) => onEvent(t, parseData((ev as MessageEvent).data)))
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

function parseData(data: unknown): unknown {
  if (typeof data !== 'string' || !data) return undefined
  try {
    return JSON.parse(data)
  } catch {
    return undefined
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
