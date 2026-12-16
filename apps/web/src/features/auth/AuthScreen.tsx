import { usePublicLang } from '../../lib/publicLang'
import { LegalLink } from '../legal/LegalPage'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { api, auth, errorMessage, isApiError, isNativeAndroid, isNativeDesktop, isTauri, isNetworkError, isUnexpectedResponse, openExternalUrl, serverBase, startDesktopOAuthLoopback, webAppUrl } from '../../lib/api'
import { haptic } from '../../lib/haptics'
import { storage } from '../../lib/storage'
import { completeLogin, enterLocalMode } from '../../lib/store'
import type { AuthProviders, AuthSession, SupabaseAuthConfig } from '../../lib/types'
import {
  MSG as SB_MSG,
  NATIVE_REDIRECT,
  buildGoogleAuthorizeUrl,
  generatePkce,
  isSupabaseAuthError,
  requestPasswordReset,
  savePending,
  signInWithPassword,
  signUpWithEmail,
  updatePassword,
  type SupabasePublicConfig,
} from '../../lib/supabaseAuth'
import { Icon } from '../../components/Icon'

const LandingPage = lazy(() => import('../landing/LandingPage'))

/** Official multicolor Google "G" mark. */
export function GoogleMark() {
  return (
    <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  )
}

/* ---------------------------------------------------------------- Decorative geometry
   Static, computed once. The backdrop is a precision dial (720,450) with two woven threads
   braided across the top and bottom margins; at every crossing the under-thread breaks 6px,
   alternating copper and sage. Nothing here moves. */
const fmt = (n: number) => (Math.round(n * 10) / 10).toString()

const DIAL_TICKS = Array.from({ length: 60 }, (_, i) => {
  const a = (i * 6 * Math.PI) / 180
  const [r0, r1] = i % 5 === 0 ? [388, 420] : [402, 420]
  const [c, s] = [Math.cos(a), Math.sin(a)]
  return `M${fmt(720 + r0 * c)} ${fmt(450 + r0 * s)}L${fmt(720 + r1 * c)} ${fmt(450 + r1 * s)}`
}).join('')

type Braid = { copper: string; sage: string; crossings: { x: number; y: number }[] }

/** Two mirrored threads around `y`, crossing every `half` units from `x0`; G1-continuous cubic half-waves. */
function braid(y: number, x0: number, half: number, amps: readonly number[]): Braid {
  const wave = (sign: 1 | -1) => {
    let d = `M${x0} ${y}`
    let prevH = 0
    amps.forEach((amp, k) => {
      const xa = x0 + k * half
      const h = (sign * (k % 2 ? -1 : 1) * amp) / 0.75
      // Keep the tangent through each crossing straight when neighbouring amplitudes differ.
      const lead = k === 0 ? 0.3642 : 0.3642 * Math.abs(h / prevH)
      d += `C${fmt(xa + half * Math.min(lead, 0.6))} ${fmt(y + h)} ${fmt(xa + half * 0.6358)} ${fmt(y + h)} ${fmt(xa + half)} ${y}`
      prevH = h
    })
    return d
  }
  const crossings = amps.slice(1).map((_, k) => ({ x: x0 + (k + 1) * half, y }))
  return { copper: wave(1), sage: wave(-1), crossings }
}

const TOP = braid(56, -400, 480, [30, 58, 46, 34])
const BOTTOM = braid(842, -200, 360, [24, 34, 28, 40, 26])
/** Alternate the under-thread at each successive crossing of a braid. */
const gaps = (b: Braid, firstUnder: 'copper' | 'sage') => ({
  copper: b.crossings.filter((_, i) => (i % 2 === 0) === (firstUnder === 'copper')),
  sage: b.crossings.filter((_, i) => (i % 2 === 0) === (firstUnder === 'sage')),
})
const TOP_GAPS = gaps(TOP, 'sage')
const BOTTOM_GAPS = gaps(BOTTOM, 'copper')
const COPPER_GAPS = [...TOP_GAPS.copper, ...BOTTOM_GAPS.copper]
const SAGE_GAPS = [...TOP_GAPS.sage, ...BOTTOM_GAPS.sage]

function GapMask({ id, holes }: { id: string; holes: { x: number; y: number }[] }) {
  return (
    <mask id={id} maskUnits="userSpaceOnUse" x="-600" y="-100" width="2640" height="1100">
      <rect x="-600" y="-100" width="2640" height="1100" fill="#fff" />
      {holes.map((p) => (
        <circle key={`${p.x},${p.y}`} cx={p.x} cy={p.y} r="3" fill="#000" />
      ))}
    </mask>
  )
}

/** Static horological backdrop: dial rings, 60 ticks and two woven threads. Purely decorative. */
function AuthBackdrop() {
  return (
    <svg className="auth-backdrop" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      <defs>
        <GapMask id="auth-gap-copper" holes={COPPER_GAPS} />
        <GapMask id="auth-gap-sage" holes={SAGE_GAPS} />
      </defs>
      <g className="auth-backdrop-dial">
        {[344, 384, 424].map((r) => (
          <circle key={r} cx="720" cy="450" r={r} vectorEffect="non-scaling-stroke" />
        ))}
        <path d={DIAL_TICKS} vectorEffect="non-scaling-stroke" />
      </g>
      <path className="auth-thread auth-thread--sage" d={`${TOP.sage}${BOTTOM.sage}`} mask="url(#auth-gap-sage)" vectorEffect="non-scaling-stroke" />
      <path className="auth-thread auth-thread--copper" d={`${TOP.copper}${BOTTOM.copper}`} mask="url(#auth-gap-copper)" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

/** ChronoWeave emblem: two threads interlaced over an open dial. Decorative. */
function AuthEmblem() {
  return (
    <svg className="auth-emblem" width="40" height="40" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
      {/* Open dial: ring broken at the top, a single 12 o'clock mark inside the opening. */}
      <path className="auth-emblem-dial" d="M26.5 8.74A13 13 0 1 1 13.5 8.74M20 4.5V8.5" />
      <path className="auth-emblem-thread auth-emblem-thread--sage" d="M3 14C12 14 28 26 37 26" />
      {/* Copper passes over sage: a short card-coloured halo opens the under-thread at the crossing only. */}
      <path className="auth-emblem-halo" d="M16.26 21.78C18.74 20.62 21.26 19.38 23.74 18.22" />
      <path className="auth-emblem-thread auth-emblem-thread--copper" d="M3 26C12 26 28 14 37 14" />
    </svg>
  )
}

type Tab = 'login' | 'register'
type Probe = 'idle' | 'checking' | 'ok' | 'offline' | 'unexpected'

const PROBE_TEXT: Record<Probe, string> = {
  idle: 'Dirección sin comprobar.',
  checking: 'Comprobando conexión…',
  ok: 'Conectado.',
  offline: 'No pudimos conectar con el servidor. Revisa la dirección y tu conexión.',
  unexpected: 'El servidor no respondió como esperábamos. Revisa la dirección y vuelve a intentarlo.',
}

/** Host shown for a typed URL; empty means this same origin. */
function hostOf(url: string): string {
  const v = url.trim()
  if (!v) return typeof location !== 'undefined' ? location.host || 'este origen' : 'este origen'
  try {
    return new URL(v).host || v
  } catch {
    return v
  }
}

const REGISTRATION_CLOSED = 'El registro de nuevas cuentas está cerrado en este servidor.'
const ACCOUNT_DISABLED = 'Esta cuenta está desactivada. Pide ayuda a quien administra el servidor.'

/** User-facing copy for an auth failure; never raw bodies, HTML or env names. */
function authFailure(e: unknown): string {
  if (isNetworkError(e)) return PROBE_TEXT.offline
  if (isUnexpectedResponse(e)) return PROBE_TEXT.unexpected
  return errorMessage(e)
}

/** Where a Supabase callback (Google return, e-mail link) left the sign-in screen. */
export type SupabaseCallbackView =
  | { status: 'idle' }
  | { status: 'working' }
  | { status: 'error'; message: string }
  | { status: 'recovery'; cfg: SupabasePublicConfig; accessToken: string }

const IDLE: SupabaseCallbackView = { status: 'idle' }
const RESET_SENT = 'Si existe una cuenta con ese correo, te enviamos un enlace para elegir una nueva contraseña.'
const BROWSER_OPENED = 'Continúa en el navegador. Al terminar volverás a ChronoWeave.'
const GOOGLE_FAILED = 'No pudimos abrir el acceso con Google. Vuelve a intentarlo.'

function sessionOrThrow(session: AuthSession | null | undefined): AuthSession {
  if (!session || typeof session !== 'object' || typeof session.access_token !== 'string') throw new Error(PROBE_TEXT.unexpected)
  return session
}

/** Trades a Supabase access token for a ChronoWeave session and enters the app. */
export async function finishSupabaseLogin(accessToken: string): Promise<void> {
  await completeLogin(sessionOrThrow(await api.supabaseExchange(accessToken)))
}

/** User-facing copy for a failed Supabase step (GoTrue or the server's exchange). */
export function supabaseFailure(e: unknown): string {
  if (isSupabaseAuthError(e)) return e.message
  if (isApiError(e) && (e.code === 'registration_closed' || (e.status === 403 && e.code !== 'account_disabled'))) return REGISTRATION_CLOSED
  if (isApiError(e) && e.code === 'account_disabled') return ACCOUNT_DISABLED
  if (isApiError(e) && e.status === 401) return SB_MSG.linkExpired
  return authFailure(e)
}

/** Email + password through Supabase; a local (pre-Supabase) account still signs in once GoTrue rejects it. */
async function supabaseLogin(cfg: SupabaseAuthConfig, email: string, password: string): Promise<AuthSession> {
  let token: string
  try {
    token = (await signInWithPassword(cfg, email, password)).access_token
  } catch (e) {
    const fallback = isSupabaseAuthError(e) && (e.status === 0 || (e.status === 400 && e.message === SB_MSG.invalidCredentials))
    if (fallback) return api.login(email, password)
    throw e
  }
  return api.supabaseExchange(token)
}

export function AuthScreen({ callback = IDLE, onCallbackDone }: { callback?: SupabaseCallbackView; onCallbackDone?: () => void } = {}) {
  const lang = usePublicLang()
  const native = isTauri()
  const [hash, setHash] = useState(() => location.hash)
  const landing = !native && callback.status === 'idle' && (hash === '#/' || !hash.startsWith('#/'))
  const [tab, setTab] = useState<Tab>(!native && hash === '#/registro' ? 'register' : 'login')
  const chooseTab = (next: Tab) => {
    setTab(next)
    if (!native) {
      const route = next === 'register' ? '#/registro' : '#/entrar'
      history.replaceState(history.state, '', route)
      setHash(route)
    }
  }
  const [server, setServer] = useState(() => storage.getServerUrl() || serverBase())
  const [editing, setEditing] = useState(false)
  const [probeFailed, setProbeFailed] = useState(false)
  const [providers, setProviders] = useState<AuthProviders | null>(null)
  const [probe, setProbe] = useState<Probe>('idle')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [reveal, setReveal] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [newPassword, setNewPassword] = useState('')
  const [closedNotice, setClosedNotice] = useState(false)
  const probeSeq = useRef(0)
  const urlRef = useRef<HTMLInputElement>(null)
  /** Only a person opening the server form moves focus into it; an automatic open after a failed probe does not. */
  const focusUrl = useRef(false)
  /** Synchronous guard against duplicate submissions between a click and the next render. */
  const inFlight = useRef(false)

  useEffect(() => {
    if (native) return
    const navigate = () => {
      setHash(location.hash)
      setTab(location.hash === '#/registro' ? 'register' : 'login')
      setErrors({})
      setNotice(null)
      setClosedNotice(false)
      setReveal(false)
      setPassword('')
      setNewPassword('')
      if (location.hash === '#/' || !location.hash) {
        setEmail('')
        setName('')
        onCallbackDone?.()
      }
    }
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [native, onCallbackDone])

  useEffect(() => {
    document.title = landing ? 'ChronoWeave · Registro personal del tiempo' : (tab === 'register' ? 'Crear cuenta' : 'Iniciar sesión') + ' · ChronoWeave'
    window.scrollTo(0, 0)
  }, [landing, tab])

  const check = async () => {
    const seq = ++probeSeq.current
    storage.setServerUrl(server.trim())
    setProbe('checking')
    setProviders(null)
    try {
      const p = await api.providers()
      if (seq !== probeSeq.current) return
      setProviders(p)
      setProbe('ok')
      setProbeFailed(false)
      setEditing(false)
    } catch (e) {
      if (seq !== probeSeq.current) return
      setProviders(null)
      setProbe(isNetworkError(e) ? 'offline' : 'unexpected')
      setProbeFailed(true)
      setEditing(true)
    }
  }

  useEffect(() => {
    void check()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (editing && focusUrl.current) urlRef.current?.focus()
    focusUrl.current = false
  }, [editing])

  const submit = async () => {
    if (inFlight.current || (tab === 'register' && registrationClosed)) return
    const errs: Record<string, string> = {}
    if (!/^\S+@\S+\.\S+$/.test(email)) errs.email = 'Escribe un correo válido.'
    if (password.length < (tab === 'register' ? 8 : 1)) errs.password = tab === 'register' ? 'Usa al menos 8 caracteres.' : 'Escribe tu contraseña.'
    if (tab === 'register' && !name.trim()) errs.name = 'Escribe tu nombre.'
    setErrors(errs)
    if (Object.keys(errs).length) {
      haptic.error()
      return
    }
    storage.setServerUrl(server.trim())
    inFlight.current = true
    setBusy(true)
    setNotice(null)
    setClosedNotice(false)
    try {
      let session: AuthSession
      if (sb && tab === 'login') session = await supabaseLogin(sb, email.trim(), password)
      else if (sb) {
        const r = await signUpWithEmail(sb, email.trim(), password, name.trim(), webAppUrl())
        if (!r.access_token) {
          // E-mail confirmation is on: the account exists once the person confirms it.
          chooseTab('login')
          setPassword('')
          setNotice(SB_MSG.checkEmail)
          haptic.confirm()
          return
        }
        session = await api.supabaseExchange(r.access_token)
      } else session = tab === 'login' ? await api.login(email.trim(), password) : await api.register(email.trim(), password, name.trim())
      await completeLogin(sessionOrThrow(session))
      haptic.confirm()
    } catch (e) {
      haptic.error()
      if (isSupabaseAuthError(e)) {
        if (e.message === SB_MSG.invalidCredentials) setErrors({ password: e.message })
        else if (e.message === SB_MSG.userExists) setErrors({ email: e.message })
        else if (e.message === SB_MSG.weakPassword) setErrors({ password: e.message })
        else if (e.message === SB_MSG.signupDisabled) {
          setProviders((p) => (p ? { ...p, registration_open: false } : p))
          setErrors({})
        } else setErrors({ form: e.message })
      } else if (tab === 'register' && isApiError(e) && e.code !== 'account_disabled' && (e.code === 'registration_closed' || e.status === 403)) {
        setProviders((p) => (p ? { ...p, registration_open: false } : p))
        setErrors({})
      } else if (isApiError(e) && e.code === 'account_disabled') setErrors({ form: ACCOUNT_DISABLED })
      else if (isApiError(e) && (e.status === 401 || e.status === 403)) setErrors({ password: 'Correo o contraseña incorrectos.' })
      else if (isApiError(e) && e.field && !isUnexpectedResponse(e)) setErrors({ [e.field === 'display_name' ? 'name' : e.field]: e.message })
      else setErrors({ form: authFailure(e) })
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const forgot = async () => {
    if (!sb || busy || inFlight.current) return
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setErrors({ email: 'Escribe tu correo para enviarte el enlace.' })
      haptic.error()
      return
    }
    inFlight.current = true
    setBusy(true)
    setErrors({})
    setNotice(null)
    try {
      await requestPasswordReset(sb, email.trim(), webAppUrl())
      setNotice(RESET_SENT)
      haptic.confirm()
    } catch (e) {
      haptic.error()
      setErrors({ form: supabaseFailure(e) })
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const startGoogle = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    storage.setServerUrl(server.trim())
    setErrors({})
    setNotice(null)
    try {
      if (!sb?.google) {
        auth.setMode('remote')
        location.assign(api.googleStartUrl())
        return
      }
      const { verifier, challenge } = await generatePkce()
      savePending({ verifier, serverUrl: server.trim(), supabase: { url: sb.url, anon_key: sb.anon_key } })
      if (isNativeAndroid()) {
        // Google refuses embedded WebViews: the system browser returns through chronoweave://auth/callback.
        if (!(await openExternalUrl(buildGoogleAuthorizeUrl(sb, NATIVE_REDIRECT, challenge)))) throw new Error(GOOGLE_FAILED)
        setNotice(BROWSER_OPENED)
      } else if (isNativeDesktop()) {
        // Desktop WebKitGTK also hits Google's disallowed_useragent: use ephemeral loopback + system browser.
        const redirectUri = await startDesktopOAuthLoopback()
        if (!redirectUri) throw new Error(GOOGLE_FAILED)
        if (!(await openExternalUrl(buildGoogleAuthorizeUrl(sb, redirectUri, challenge)))) throw new Error(GOOGLE_FAILED)
        setNotice(BROWSER_OPENED)
      } else location.assign(buildGoogleAuthorizeUrl(sb, `${location.origin}/`, challenge))
    } catch {
      haptic.error()
      setErrors({ form: GOOGLE_FAILED })
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  const saveNewPassword = async () => {
    if (callback.status !== 'recovery' || busy) return
    if (newPassword.length < 8) {
      setErrors({ newPassword: 'Usa al menos 8 caracteres.' })
      haptic.error()
      return
    }
    setBusy(true)
    setErrors({})
    try {
      await updatePassword(callback.cfg, callback.accessToken, newPassword)
      await finishSupabaseLogin(callback.accessToken)
      haptic.confirm()
    } catch (e) {
      haptic.error()
      if (isSupabaseAuthError(e) && e.message === SB_MSG.weakPassword) setErrors({ newPassword: e.message })
      else setErrors({ form: supabaseFailure(e) })
    } finally {
      setBusy(false)
    }
  }

  const known = probe === 'ok' && providers !== null
  const sb = known ? (providers.supabase ?? null) : null
  const googleEnabled = known && (providers.google_enabled || !!sb?.google)
  const working = callback.status === 'working'
  const recovering = callback.status === 'recovery'
  const emailEnabled = known ? providers.email_enabled : true
  const registrationClosed = known && providers.registration_open === false
  const noMethods = known && !googleEnabled && !emailEnabled
  const blocked = errors.form === ACCOUNT_DISABLED
  const showSwitch = emailEnabled && !blocked && (tab === 'register' || !registrationClosed)
  const host = hostOf(server)

  // Registration closed while signing up: back to sign-in, keep the e-mail and say why.
  useEffect(() => {
    if (tab === 'register' && registrationClosed) {
      chooseTab('login')
      setClosedNotice(true)
    }
  }, [tab, registrationClosed])

  const switchMode = () => {
    chooseTab(tab === 'login' ? 'register' : 'login')
    setErrors({})
    setNotice(null)
    setClosedNotice(false)
    setReveal(false)
  }

  const toggleServer = () => {
    if (!editing) focusUrl.current = true
    setEditing(!editing)
  }

  if (landing) {
    return (
      <Suspense fallback={<main className="boot" role="status">Cargando ChronoWeave…</main>}>
        <LandingPage
          onGoogle={googleEnabled ? startGoogle : undefined}
          canRegister={emailEnabled && !registrationClosed}
          busy={busy}
          error={errors.form}
        />
      </Suspense>
    )
  }

  return (
    <main className="auth" id="main">
      <AuthBackdrop />
      <div className="auth-column">
        <section className="auth-card" aria-labelledby="auth-title">
          <header className="auth-brand">
            <div className="auth-brand-row">
              <AuthEmblem />
              <h1 id="auth-title" className="auth-title">
                ChronoWeave
              </h1>
            </div>
            <p className="auth-tagline">Tu tiempo, en claro.</p>
          </header>

          {working && (
            <p className="hint auth-notice" role="status">
              <Icon name="hourglass_top" size={18} />
              <span>Completando el acceso…</span>
            </p>
          )}
          {callback.status === 'error' && (
            <div className="auth-callback-error" role="alert">
              <p className="form-error">{callback.message}</p>
              <button type="button" className="text-btn" onClick={onCallbackDone}>
                Entendido
              </button>
            </div>
          )}
          {notice && !recovering && (
            <p className="hint auth-notice" role="status">
              <Icon name="mark_email_read" size={18} />
              <span>{notice}</span>
            </p>
          )}
          {closedNotice && !recovering && (
            <p className="hint" role="status">
              <Icon name="lock" size={18} />
              <span>{REGISTRATION_CLOSED} Si ya tienes cuenta, inicia sesión.</span>
            </p>
          )}

          {recovering ? (
            <form
              className="form-stack auth-form auth-recovery"
              aria-labelledby="auth-recovery-title"
              aria-busy={busy}
              onSubmit={(e) => {
                e.preventDefault()
                void saveNewPassword()
              }}
              noValidate
            >
              <div className="auth-recovery-head">
                <h2 id="auth-recovery-title" className="auth-recovery-title">
                  Elige una nueva contraseña
                </h2>
                <p className="muted small">La usarás para entrar en todos tus dispositivos.</p>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="auth-new-pass">
                  Nueva contraseña
                </label>
                <div className="input-with-action input-with-action--reveal">
                  <input
                    id="auth-new-pass"
                    className="input"
                    type={reveal ? 'text' : 'password'}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    autoComplete="new-password"
                    autoFocus
                    aria-invalid={!!errors.newPassword}
                    aria-describedby={errors.newPassword ? 'err-new-pass' : undefined}
                  />
                  <button
                    type="button"
                    className="icon-btn input-reveal"
                    onClick={() => setReveal((r) => !r)}
                    aria-pressed={reveal}
                    aria-controls="auth-new-pass"
                    aria-label={reveal ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                  >
                    <Icon name={reveal ? 'visibility_off' : 'visibility'} />
                  </button>
                </div>
                {errors.newPassword && (
                  <span className="field-error" id="err-new-pass">
                    {errors.newPassword}
                  </span>
                )}
              </div>
              {errors.form && (
                <p className="form-error" role="alert">
                  {errors.form}
                </p>
              )}
              <button type="submit" className="cw-button auth-submit" disabled={busy}>
                {busy ? 'Un momento…' : 'Guardar y entrar'}
              </button>
              <button
                type="button"
                className="text-btn auth-recovery-cancel"
                disabled={busy}
                onClick={() => {
                  setNewPassword('')
                  setErrors({})
                  onCallbackDone?.()
                }}
              >
                Cancelar
              </button>
            </form>
          ) : (
            <>
              {googleEnabled && (
                <button type="button" className="auth-google" disabled={busy || working} onClick={() => void startGoogle()}>
                  <GoogleMark />
                  Continuar con Google
                </button>
              )}

              {googleEnabled && emailEnabled && (
                <div className="auth-divider">
                  <span>o</span>
                </div>
              )}

              {emailEnabled && (
                <form
                  className="form-stack auth-form"
                  aria-label={tab === 'login' ? 'Entrar con correo' : 'Crear cuenta con correo'}
                  aria-busy={busy}
                  onSubmit={(e) => {
                    e.preventDefault()
                    void submit()
                  }}
                  noValidate
                >
                  {tab === 'register' && (
                    <label className="field">
                      <span className="field-label">Nombre</span>
                      <input
                        className="input"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        autoComplete="name"
                        aria-invalid={!!errors.name}
                        aria-describedby={errors.name ? 'err-name' : undefined}
                      />
                      {errors.name && (
                        <span className="field-error" id="err-name">
                          {errors.name}
                        </span>
                      )}
                    </label>
                  )}
                  <label className="field">
                    <span className="field-label">Correo electrónico</span>
                    <input
                      className="input"
                      type="email"
                      inputMode="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                      aria-invalid={!!errors.email}
                      aria-describedby={errors.email ? 'err-email' : undefined}
                    />
                    {errors.email && (
                      <span className="field-error" id="err-email">
                        {errors.email}
                      </span>
                    )}
                  </label>
                  <div className="field">
                    <label className="field-label" htmlFor="auth-pass">
                      Contraseña
                    </label>
                    {/* One bordered box, same width as the e-mail field: borderless input + 48px reveal inside the right edge. */}
                    <div className="input-with-action input-with-action--reveal">
                      <input
                        id="auth-pass"
                        className="input"
                        type={reveal ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        autoComplete={tab === 'login' ? 'current-password' : 'new-password'}
                        aria-invalid={!!errors.password}
                        aria-describedby={errors.password ? 'err-pass' : undefined}
                      />
                      <button
                        type="button"
                        className="icon-btn input-reveal"
                        onClick={() => setReveal((r) => !r)}
                        aria-pressed={reveal}
                        aria-controls="auth-pass"
                        aria-label={reveal ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                      >
                        <Icon name={reveal ? 'visibility_off' : 'visibility'} />
                      </button>
                    </div>
                    {errors.password && (
                      <span className="field-error" id="err-pass">
                        {errors.password}
                      </span>
                    )}
                    {sb && tab === 'login' && (
                      <button type="button" className="text-btn auth-forgot" disabled={busy || working} onClick={() => void forgot()}>
                        ¿Olvidaste tu contraseña?
                      </button>
                    )}
                  </div>
                  {errors.form && (
                    <p className="form-error" role="alert">
                      {errors.form}
                    </p>
                  )}
                  <button type="submit" className="cw-button auth-submit" disabled={busy || working}>
                    {busy ? 'Un momento…' : tab === 'login' ? 'Entrar' : 'Crear cuenta'}
                  </button>
                  <span className="sr-only" role="status" aria-live="polite">
                    {busy ? 'Un momento…' : ''}
                  </span>
                </form>
              )}

              {!emailEnabled && errors.form && (
                <p className="form-error" role="alert">
                  {errors.form}
                </p>
              )}

              {showSwitch && (
                <p className="auth-switch">
                  {tab === 'login' ? '¿Nuevo aquí?' : '¿Ya tienes cuenta?'}{' '}
                  <button type="button" className="text-btn auth-switch-btn" disabled={busy} onClick={switchMode}>
                    {tab === 'login' ? 'Crear cuenta' : 'Iniciar sesión'}
                  </button>
                </p>
              )}

              {noMethods && (
                <p className="hint" role="status">
                  <Icon name="info" size={18} />
                  <span>Este servidor no ofrece ningún método de acceso. {native ? 'Cambia de servidor o usa ChronoWeave sin cuenta con las opciones de abajo.' : 'Consulta con quien administra el servidor.'}</span>
                </p>
              )}
            </>
          )}
          <footer className="cw-consent" lang={lang}>
            {lang === 'es' ? (
              <>Al continuar, aceptas los <LegalLink page="terminos">Términos de uso</LegalLink> y la <LegalLink page="privacidad">Política de privacidad</LegalLink>.</>
            ) : (
              <>By continuing, you agree to the <LegalLink page="terminos">Terms of Service</LegalLink> and <LegalLink page="privacidad">Privacy Policy</LegalLink>.</>
            )}
          </footer>
        </section>

        {!native && (
          <a className="auth-footer-btn auth-back" href="#/">
            <Icon name="arrow_back" size={18} /> Volver a ChronoWeave
          </a>
        )}

        {!recovering && (native || probeFailed) && (
          <>
            <div className="auth-footer">
              {native && (
                <>
                  <button type="button" className="auth-footer-btn" disabled={working} onClick={() => void enterLocalMode()}>
                    Usar sin cuenta
                  </button>
                  <span className="auth-footer-dot" aria-hidden="true">·</span>
                </>
              )}
              <button
                type="button"
                className="auth-footer-btn auth-host"
                aria-expanded={editing}
                aria-controls="auth-server"
                aria-label={`${host}, cambiar servidor`}
                title={host}
                onClick={toggleServer}
              >
                <span className="auth-host-name">{host}</span>
                <Icon name={editing ? 'expand_less' : 'expand_more'} size={18} />
              </button>
            </div>

            {editing && (
              <form
                id="auth-server"
                className="auth-server"
                aria-label="Servidor de sincronización"
                onSubmit={(e) => {
                  e.preventDefault()
                  void check()
                }}
              >
                <label className="field">
                  <span className="field-label">Dirección del servidor</span>
                  <input
                    ref={urlRef}
                    className="input"
                    type="url"
                    inputMode="url"
                    value={server}
                    onChange={(e) => {
                      // A new address invalidates any answer still in flight for the old one.
                      probeSeq.current++
                      setServer(e.target.value)
                      setProviders(null)
                      setProbe('idle')
                    }}
                    placeholder="https://mi-servidor:4311"
                    autoComplete="url"
                    aria-describedby="auth-server-help auth-server-status"
                  />
                  <span id="auth-server-help" className="muted small">
                    Déjalo vacío para usar este mismo origen.
                  </span>
                </label>
                <p id="auth-server-status" className="auth-server-status" data-probe={probe} role="status" aria-live="polite">
                  {PROBE_TEXT[probe]}
                </p>
                <button type="submit" className="cw-button" disabled={probe === 'checking'}>
                  {probe === 'checking' ? 'Comprobando…' : 'Conectar'}
                </button>
              </form>
            )}
          </>
        )}
      </div>
    </main>
  )
}
