/**
 * Minimal Supabase GoTrue client: PKCE (Google), email + password, sign-up, recovery
 * and new password. Pure `fetch` + WebCrypto, no packages. Supabase only proves who
 * the person is; the sync server turns that proof into a ChronoWeave session through
 * `POST /api/v1/auth/supabase/exchange`.
 *
 * Every error that reaches the UI is a `SupabaseAuthError` with Spanish copy: raw
 * GoTrue messages, URLs and tokens are never shown.
 */

/** Public project settings the sync server announces in `/auth/providers`. */
export interface SupabasePublicConfig {
  url: string
  anon_key: string
}

export interface PkcePair {
  verifier: string
  challenge: string
}

/** What a sign-in started here needs when the browser (or the deep link) comes back. */
export interface PendingSupabaseAuth {
  verifier: string
  /** Server chosen on the sign-in screen ('' = same origin). */
  serverUrl: string
  supabase: SupabasePublicConfig
  createdAt: number
}

export type OAuthCallback =
  | { kind: 'code'; code: string }
  | { kind: 'token'; accessToken: string; type: string | null }
  | { kind: 'error'; message: string }

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export const PENDING_KEY = 'cw.supabase.pending'
export const PENDING_TTL_MS = 10 * 60 * 1000
/** Deep link the Android app registers (whitelisted in Supabase as `chronoweave://**`). */
export const NATIVE_REDIRECT = 'chronoweave://auth/callback'

export const MSG = {
  network: 'No pudimos conectar con el servicio de acceso. Revisa tu conexión y vuelve a intentarlo.',
  invalidCredentials: 'Correo o contraseña incorrectos.',
  emailNotConfirmed: 'Confirma tu correo antes de iniciar sesión. Revisa tu bandeja de entrada.',
  userExists: 'Ya existe una cuenta con este correo. Inicia sesión.',
  weakPassword: 'Esa contraseña es demasiado débil. Usa al menos 8 caracteres y mezcla letras y números.',
  rateLimited: 'Demasiados intentos seguidos. Espera un momento y vuelve a intentarlo.',
  signupDisabled: 'El registro de nuevas cuentas está cerrado en este servidor.',
  linkExpired: 'El enlace caducó o ya se usó. Pide uno nuevo.',
  cancelled: 'Se canceló el acceso con Google.',
  generic: 'No pudimos completar el acceso. Vuelve a intentarlo.',
  checkEmail: 'Revisa tu correo para confirmar tu cuenta y luego inicia sesión.',
} as const

export class SupabaseAuthError extends Error {
  /** HTTP status; 0 when the request never reached Supabase. */
  status: number
  /** GoTrue `error_code` / `error` when known (e.g. `invalid_credentials`). */
  code: string
  constructor(message: string, status: number, code = '') {
    super(message)
    this.name = 'SupabaseAuthError'
    this.status = status
    this.code = code
  }
}

export const isSupabaseAuthError = (e: unknown): e is SupabaseAuthError => e instanceof SupabaseAuthError

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

export function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 32 random bytes as the verifier (43 chars) and its SHA-256 as the S256 challenge. */
export async function generatePkce(): Promise<PkcePair> {
  const raw = new Uint8Array(32)
  crypto.getRandomValues(raw)
  const verifier = base64url(raw)
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return { verifier, challenge: base64url(new Uint8Array(digest)) }
}

// ---------------------------------------------------------------------------
// Pending sign-in (localStorage: it survives the Custom Tab / browser round trip)
// ---------------------------------------------------------------------------

function store(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function savePending(p: Omit<PendingSupabaseAuth, 'createdAt'>, now = Date.now()): void {
  try {
    store()?.setItem(PENDING_KEY, JSON.stringify({ ...p, createdAt: now }))
  } catch {
    /* private mode / quota: the callback will report an expired link */
  }
}

export function clearPending(): void {
  try {
    store()?.removeItem(PENDING_KEY)
  } catch {
    /* ignore */
  }
}

function readPending(now: number): PendingSupabaseAuth | null {
  let raw: string | null = null
  try {
    raw = store()?.getItem(PENDING_KEY) ?? null
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const p = JSON.parse(raw) as Partial<PendingSupabaseAuth>
    const ok =
      typeof p.verifier === 'string' &&
      p.verifier.length >= 43 &&
      typeof p.serverUrl === 'string' &&
      typeof p.createdAt === 'number' &&
      !!p.supabase &&
      typeof p.supabase.url === 'string' &&
      typeof p.supabase.anon_key === 'string'
    if (!ok || now - (p.createdAt as number) > PENDING_TTL_MS || (p.createdAt as number) > now + 60_000) return null
    return p as PendingSupabaseAuth
  } catch {
    return null
  }
}

/** True while a sign-in started on this device is still waiting for its callback. */
export function hasPending(now = Date.now()): boolean {
  const p = readPending(now)
  if (!p) clearPending()
  return p !== null
}

/** Reads and removes the pending sign-in: a verifier is used at most once. */
export function takePending(now = Date.now()): PendingSupabaseAuth | null {
  const p = readPending(now)
  clearPending()
  return p
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

const trimSlash = (u: string) => u.replace(/\/+$/, '')

export function buildGoogleAuthorizeUrl(cfg: SupabasePublicConfig, redirectTo: string, challenge: string): string {
  return (
    `${trimSlash(cfg.url)}/auth/v1/authorize?provider=google` +
    `&redirect_to=${encodeURIComponent(redirectTo)}` +
    `&code_challenge=${encodeURIComponent(challenge)}` +
    `&code_challenge_method=S256` +
    `&prompt=select_account`
  )
}

/** Spanish copy for a GoTrue redirect error; never echoes its raw description. */
export function callbackErrorMessage(error: string | null, code: string | null, description: string | null): string {
  const c = `${code ?? ''} ${error ?? ''}`.toLowerCase()
  const d = (description ?? '').toLowerCase()
  if (c.includes('otp_expired') || d.includes('expired') || d.includes('invalid or has expired')) return MSG.linkExpired
  if (c.includes('access_denied') || d.includes('denied') || d.includes('cancel')) return MSG.cancelled
  if (c.includes('signup_disabled') || d.includes('signups not allowed')) return MSG.signupDisabled
  return MSG.generic
}

function jwtIssuer(token: string): string {
  const part = token.split('.')[1]
  if (!part) return ''
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='))
    const iss = (JSON.parse(json) as { iss?: unknown }).iss
    return typeof iss === 'string' ? iss : ''
  } catch {
    return ''
  }
}

/**
 * Reads a Supabase callback from a page URL or a `chronoweave://auth/callback` deep link:
 * `?code=` (PKCE), `#access_token=` (implicit: recovery, sign-up confirmation) or an
 * `error_description`. Returns null for anything else, including the sync server's own
 * Google fragment (`#access_token=…&refresh_token=…&token_type=Bearer`), which keeps its
 * existing handling. `acceptCode: false` ignores a bare `?code=` on a page URL (no sign-in
 * started here is pending), so unrelated query strings are left alone.
 */
export function extractOAuthCallback(url: string, opts: { acceptCode?: boolean } = {}): OAuthCallback | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  const acceptCode = opts.acceptCode ?? true
  const query = u.searchParams
  const hash = new URLSearchParams(u.hash.replace(/^#\/?/, ''))
  const native =
    u.protocol === 'chronoweave:' ||
    (u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.pathname === '/auth/callback')

  for (const p of [query, hash]) {
    const desc = p.get('error_description')
    const code = p.get('error_code')
    const err = p.get('error')
    // The sync server's own errors (`#error=…`) carry neither field: not ours.
    if (desc !== null || code !== null || (native && err !== null)) return { kind: 'error', message: callbackErrorMessage(err, code, desc) }
  }

  const code = query.get('code')
  if (code && (acceptCode || native) && /^[\w.-]{6,512}$/.test(code)) return { kind: 'code', code }

  const at = hash.get('access_token')
  if (at) {
    const type = hash.get('type')
    const supabaseShaped =
      native || hash.has('expires_at') || type !== null || hash.has('provider_token') || /\/auth\/v1\/?$/.test(jwtIssuer(at))
    if (supabaseShaped) return { kind: 'token', accessToken: at, type }
  }
  return null
}

/** The URL without Supabase callback parameters (query and fragment), for `history.replaceState`. */
export function stripCallbackParams(url: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return url
  }
  const KEYS = ['code', 'error', 'error_code', 'error_description', 'state']
  for (const k of KEYS) u.searchParams.delete(k)
  const hash = new URLSearchParams(u.hash.replace(/^#\/?/, ''))
  if (hash.has('access_token') || hash.has('error_description') || hash.has('error_code')) u.hash = ''
  const q = u.searchParams.toString()
  return `${u.pathname}${q ? `?${q}` : ''}${u.hash}`
}

// ---------------------------------------------------------------------------
// GoTrue requests
// ---------------------------------------------------------------------------

function headers(cfg: SupabasePublicConfig, bearer?: string): Record<string, string> {
  const h: Record<string, string> = { apikey: cfg.anon_key, 'Content-Type': 'application/json' }
  if (bearer) h.Authorization = `Bearer ${bearer}`
  return h
}

function errorFor(status: number, body: Record<string, unknown>): SupabaseAuthError {
  const code = String(body.error_code ?? body.code ?? body.error ?? '').toLowerCase()
  const text = String(body.msg ?? body.message ?? body.error_description ?? '').toLowerCase()
  const has = (...k: string[]) => k.some((x) => code.includes(x) || text.includes(x))
  let msg: string = MSG.generic
  if (status === 429 || has('rate_limit', 'rate limit')) msg = MSG.rateLimited
  else if (has('email_not_confirmed', 'not confirmed')) msg = MSG.emailNotConfirmed
  else if (has('user_already_exists', 'already registered', 'email_exists')) msg = MSG.userExists
  else if (has('weak_password', 'password should')) msg = MSG.weakPassword
  else if (has('signup_disabled', 'signups not allowed')) msg = MSG.signupDisabled
  else if (has('invalid_credentials', 'invalid login', 'invalid_grant')) msg = MSG.invalidCredentials
  else if (has('flow_state', 'code verifier', 'otp_expired', 'expired')) msg = MSG.linkExpired
  return new SupabaseAuthError(msg, status, code)
}

async function call(f: FetchLike | undefined, url: string, init: RequestInit): Promise<Record<string, unknown>> {
  const doFetch = f ?? ((i: string, o?: RequestInit) => fetch(i, o))
  let res: Response
  try {
    res = await doFetch(url, init)
  } catch {
    throw new SupabaseAuthError(MSG.network, 0, 'network')
  }
  let body: Record<string, unknown> = {}
  try {
    const text = await res.text()
    const parsed: unknown = text ? JSON.parse(text) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
  } catch {
    if (res.ok) throw new SupabaseAuthError(MSG.generic, res.status, 'unexpected_response')
  }
  if (!res.ok) throw errorFor(res.status, body)
  return body
}

function tokenOrThrow(body: Record<string, unknown>, status = 200): string {
  if (typeof body.access_token !== 'string' || !body.access_token) throw new SupabaseAuthError(MSG.generic, status, 'unexpected_response')
  return body.access_token
}

/** PKCE: trades the `?code=` Supabase returned for its access token. */
export async function exchangePkceCode(
  cfg: SupabasePublicConfig,
  authCode: string,
  verifier: string,
  f?: FetchLike,
): Promise<{ access_token: string; user: unknown }> {
  const body = await call(f, `${trimSlash(cfg.url)}/auth/v1/token?grant_type=pkce`, {
    method: 'POST',
    headers: headers(cfg),
    body: JSON.stringify({ auth_code: authCode, code_verifier: verifier }),
  })
  return { access_token: tokenOrThrow(body), user: body.user ?? null }
}

export async function signInWithPassword(cfg: SupabasePublicConfig, email: string, password: string, f?: FetchLike): Promise<{ access_token: string }> {
  const body = await call(f, `${trimSlash(cfg.url)}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: headers(cfg),
    body: JSON.stringify({ email, password }),
  })
  return { access_token: tokenOrThrow(body) }
}

/**
 * New account. With e-mail confirmation on, GoTrue answers without a session: the
 * person confirms from their inbox (`redirectTo` is where that link lands) and signs in.
 */
export async function signUpWithEmail(
  cfg: SupabasePublicConfig,
  email: string,
  password: string,
  displayName: string,
  redirectTo?: string,
  f?: FetchLike,
): Promise<{ access_token?: string; needsConfirmation: boolean }> {
  const q = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : ''
  const body = await call(f, `${trimSlash(cfg.url)}/auth/v1/signup${q}`, {
    method: 'POST',
    headers: headers(cfg),
    body: JSON.stringify({ email, password, data: { full_name: displayName, name: displayName } }),
  })
  const token = typeof body.access_token === 'string' && body.access_token ? body.access_token : undefined
  return token ? { access_token: token, needsConfirmation: false } : { needsConfirmation: true }
}

/** Sends the «¿Olvidaste tu contraseña?» e-mail. GoTrue answers 200 whether or not the address exists. */
export async function requestPasswordReset(cfg: SupabasePublicConfig, email: string, redirectTo: string, f?: FetchLike): Promise<void> {
  await call(f, `${trimSlash(cfg.url)}/auth/v1/recover`, {
    method: 'POST',
    headers: headers(cfg),
    body: JSON.stringify({ email, redirect_to: redirectTo }),
  })
}

/** Sets a new password with the recovery session the e-mail link opened. */
export async function updatePassword(cfg: SupabasePublicConfig, accessToken: string, password: string, f?: FetchLike): Promise<void> {
  await call(f, `${trimSlash(cfg.url)}/auth/v1/user`, {
    method: 'PUT',
    headers: headers(cfg, accessToken),
    body: JSON.stringify({ password }),
  })
}
