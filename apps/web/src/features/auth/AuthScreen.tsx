import { useEffect, useRef, useState } from 'react'
import { api, auth, errorMessage, isApiError, isNetworkError, isUnexpectedResponse, serverBase } from '../../lib/api'
import { haptic } from '../../lib/haptics'
import { storage } from '../../lib/storage'
import { completeLogin, enterLocalMode } from '../../lib/store'
import type { AuthProviders } from '../../lib/types'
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

export function AuthScreen() {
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
    try {
      const session = tab === 'login' ? await api.login(email.trim(), password) : await api.register(email.trim(), password, name.trim())
      if (!session || typeof session !== 'object' || typeof session.access_token !== 'string') throw new Error(PROBE_TEXT.unexpected)
      await completeLogin(session)
      haptic.confirm()
    } catch (e) {
      haptic.error()
      if (tab === 'register' && isApiError(e) && (e.code === 'registration_closed' || e.status === 403)) {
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

  const known = probe === 'ok' && providers !== null
  const googleEnabled = known && providers.google_enabled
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
            onClick={() => {
              storage.setServerUrl(server.trim())
              auth.setMode('remote')
              location.href = api.googleStartUrl()
            }}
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
            </div>
            {errors.form && (
              <p className="form-error" role="alert">
                {errors.form}
              </p>
            )}
            <button type="submit" className="cw-button" disabled={busy || closedHere} aria-describedby={closedHere ? 'auth-closed' : undefined}>
              {busy ? 'Un momento…' : tab === 'login' ? 'Entrar' : 'Crear cuenta'}
            </button>
          </form>
        ) : (
          <p className="hint">
            <Icon name="info" size={18} />
            <span>El acceso con correo está desactivado en este servidor.</span>
          </p>
        )}
      </section>
    </main>
  )
}
