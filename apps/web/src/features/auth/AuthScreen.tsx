import { useEffect, useRef, useState } from 'react'
import { api, auth, errorMessage, isApiError, isNativeAndroid, isNetworkError, isUnexpectedResponse, openExternalUrl, serverBase, webAppUrl } from '../../lib/api'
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
import { onTablistKey } from '../../components/tabs'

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

type Tab = 'login' | 'register'
const AUTH_TABS: readonly Tab[] = ['login', 'register']
type Probe = 'idle' | 'checking' | 'ok' | 'offline' | 'unexpected'

const PROBE_TEXT: Record<Probe, string> = {
  idle: 'Dirección sin comprobar.',
  checking: 'Comprobando conexión…',
  ok: 'Conectado.',
  offline: 'No pudimos conectar con el servidor. Revisa la dirección o usa este dispositivo sin cuenta.',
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
  if (isApiError(e) && e.code === 'account_disabled') return 'Esta cuenta está desactivada. Pide ayuda a quien administra el servidor.'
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
  const [tab, setTab] = useState<Tab>('login')
  const [server, setServer] = useState(() => storage.getServerUrl() || serverBase())
  const [editing, setEditing] = useState(false)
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
  const probeSeq = useRef(0)
  const urlRef = useRef<HTMLInputElement>(null)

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
      setEditing(false)
    } catch (e) {
      if (seq !== probeSeq.current) return
      setProviders(null)
      setProbe(isNetworkError(e) ? 'offline' : 'unexpected')
      setEditing(true)
    }
  }

  useEffect(() => {
    void check()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (editing) urlRef.current?.focus()
  }, [editing])

  const submit = async () => {
    if (tab === 'register' && registrationClosed) return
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
    setBusy(true)
    setNotice(null)
    try {
      let session: AuthSession
      if (sb && tab === 'login') session = await supabaseLogin(sb, email.trim(), password)
      else if (sb) {
        const r = await signUpWithEmail(sb, email.trim(), password, name.trim(), webAppUrl())
        if (!r.access_token) {
          // E-mail confirmation is on: the account exists once the person confirms it.
          setTab('login')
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
      } else if (tab === 'register' && isApiError(e) && (e.code === 'registration_closed' || e.status === 403)) {
        setProviders((p) => (p ? { ...p, registration_open: false } : p))
        setErrors({})
      } else if (isApiError(e) && e.code === 'account_disabled') setErrors({ form: 'Esta cuenta está desactivada. Pide ayuda a quien administra el servidor.' })
      else if (isApiError(e) && (e.status === 401 || e.status === 403)) setErrors({ password: 'Correo o contraseña incorrectos.' })
      else if (isApiError(e) && e.field && !isUnexpectedResponse(e)) setErrors({ [e.field === 'display_name' ? 'name' : e.field]: e.message })
      else setErrors({ form: authFailure(e) })
    } finally {
      setBusy(false)
    }
  }

  const forgot = async () => {
    if (!sb || busy) return
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setErrors({ email: 'Escribe tu correo para enviarte el enlace.' })
      haptic.error()
      return
    }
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
      setBusy(false)
    }
  }

  const startGoogle = async () => {
    storage.setServerUrl(server.trim())
    setErrors({})
    setNotice(null)
    if (!sb?.google) {
      auth.setMode('remote')
      location.href = api.googleStartUrl()
      return
    }
    try {
      const { verifier, challenge } = await generatePkce()
      savePending({ verifier, serverUrl: server.trim(), supabase: { url: sb.url, anon_key: sb.anon_key } })
      if (isNativeAndroid()) {
        // Google refuses embedded WebViews: the system browser returns through chronoweave://auth/callback.
        if (!(await openExternalUrl(buildGoogleAuthorizeUrl(sb, NATIVE_REDIRECT, challenge)))) throw new Error(GOOGLE_FAILED)
        setNotice(BROWSER_OPENED)
      } else location.assign(buildGoogleAuthorizeUrl(sb, `${location.origin}/`, challenge))
    } catch {
      haptic.error()
      setErrors({ form: GOOGLE_FAILED })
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
  const methods = (googleEnabled ? 1 : 0) + (emailEnabled ? 1 : 0)
  const registrationClosed = known && providers.registration_open === false
  const closedHere = tab === 'register' && registrationClosed
  const host = hostOf(server)
  const statusTone = probe === 'ok' ? 'synced' : probe === 'checking' || probe === 'idle' ? 'syncing' : probe === 'offline' ? 'offline' : 'error'
  const statusIcon = { ok: 'cloud_done', checking: 'sync', idle: 'dns', offline: 'cloud_off', unexpected: 'error' }[probe]

  return (
    <main className="auth" id="main">
      <section className="auth-card" aria-labelledby="auth-title">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <Icon name="avg_pace" size={28} filled />
          </span>
          <div className="brand-copy">
            <h1 id="auth-title" className="brand-name">
              ChronoWeave
            </h1>
            <p className="muted brand-tagline">Tu tiempo, tus objetivos y tu bitácora, sincronizados entre escritorio, Android y reloj.</p>
          </div>
        </div>

        <section className="server-box" data-status={statusTone} aria-label="Servidor de sincronización">
          <div className="server-row">
            <span className="server-icon" aria-hidden="true">
              <Icon name={statusIcon} size={20} className={probe === 'checking' ? 'spin' : undefined} />
            </span>
            <div className="server-copy">
              <span className="server-host">{host}</span>
              <span className="server-status" role="status" aria-live="polite">
                {PROBE_TEXT[probe]}
              </span>
            </div>
          </div>
          <div className="server-actions">
            {(probe === 'offline' || probe === 'unexpected') && !editing && (
              <button type="button" className="cw-button" data-tone="tonal" onClick={() => void check()}>
                <Icon name="refresh" size={20} /> Probar de nuevo
              </button>
            )}
            <button type="button" className="text-btn" aria-expanded={editing} aria-controls="server-form" onClick={() => setEditing((v) => !v)}>
              <Icon name={editing ? 'expand_less' : 'edit'} size={18} /> Cambiar servidor
            </button>
          </div>
          {editing && (
            <form
              id="server-form"
              className="server-form"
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
                  aria-describedby="server-help"
                />
                <span id="server-help" className="muted small">
                  Déjalo vacío para usar este mismo origen.
                </span>
              </label>
              <button type="submit" className="cw-button" disabled={probe === 'checking'}>
                {probe === 'checking' ? 'Comprobando…' : 'Probar de nuevo'}
              </button>
            </form>
          )}
          <div className="local-mode">
            <button type="button" className="cw-button btn-outline" onClick={() => void enterLocalMode()}>
              <Icon name="smartphone" size={20} /> Usar en este dispositivo
            </button>
            <p className="muted small">Sin cuenta. Tus datos se guardan aquí y podrás exportarlos a un servidor más adelante.</p>
          </div>
        </section>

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

        {recovering ? (
          <form
            className="form-stack auth-recovery"
            aria-labelledby="auth-recovery-title"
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
            <button type="submit" className="cw-button" disabled={busy}>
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
            <div className="cw-segments auth-tabs" role="tablist" aria-label="Acceso" onKeyDown={(e) => onTablistKey(e, AUTH_TABS, tab, setTab)}>
              <button type="button" role="tab" aria-selected={tab === 'login'} tabIndex={tab === 'login' ? 0 : -1} onClick={() => setTab('login')}>
                Iniciar sesión
              </button>
              <button type="button" role="tab" aria-selected={tab === 'register'} tabIndex={tab === 'register' ? 0 : -1} onClick={() => setTab('register')}>
                Crear cuenta
              </button>
            </div>

            {closedHere && (
              <p className="hint" id="auth-closed" role="status">
                <Icon name="lock" size={18} />
                <span>{REGISTRATION_CLOSED} Si ya tienes cuenta, inicia sesión.</span>
              </p>
            )}

            {googleEnabled && !closedHere && (
              <button
                type="button"
                className="google-btn"
                disabled={working}
                onClick={() => void startGoogle()}
              >
                <GoogleMark />
                {tab === 'login' ? 'Continuar con Google' : 'Registrarse con Google'}
              </button>
            )}
            {known && !googleEnabled && (
              <p className="hint">
                <Icon name="info" size={18} />
                <span>Google no está disponible en este servidor.</span>
              </p>
            )}

            {googleEnabled && emailEnabled && methods > 1 && !closedHere && (
              <div className="divider">
                <span>o con correo</span>
              </div>
            )}

            {emailEnabled ? (
              <form
                className="form-stack"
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
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete={tab === 'login' ? 'username' : 'email'}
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
                <button type="submit" className="cw-button" disabled={busy || working || closedHere} aria-describedby={closedHere ? 'auth-closed' : undefined}>
                  {busy ? 'Un momento…' : tab === 'login' ? 'Entrar' : 'Crear cuenta'}
                </button>
              </form>
            ) : (
              <p className="hint">
                <Icon name="info" size={18} />
                <span>El acceso con correo está desactivado en este servidor.</span>
              </p>
            )}
          </>
        )}
      </section>
    </main>
  )
}
