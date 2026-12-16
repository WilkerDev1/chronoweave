import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { api, downloadBlob, isApiError } from '../../lib/api'
import { haptic } from '../../lib/haptics'
import { adoptUser, endSessionLocally, getState } from '../../lib/store'
import type { AuthProviders, User } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { GoogleMark } from '../auth/AuthScreen'
import { accountFailure, focusFirstError, longDate, monogram, PasswordField, sameEmail, stamp, useInitialFocus, useStamp } from './shared'

/** Same minimum the server enforces at registration (see AuthScreen). */
const MIN_PASSWORD = 8
/** The server rejects passwords longer than 1024 bytes of UTF-8 (not characters). */
const MAX_PASSWORD_BYTES = 1024
const utf8Length = (v: string) => new TextEncoder().encode(v).length

// ---------------------------------------------------------------------------
// Google link result (the server returns with ?google_error=… on failure)
// ---------------------------------------------------------------------------

const GOOGLE_ERROR_EVENT = 'cw-google-link-error'
let pendingGoogleError: string | null = null

/** Calm, specific copy for a link failure code; never the raw code. */
function googleLinkMessage(code: string): string {
  const c = code.toLowerCase()
  if (/access_denied|cancel/.test(c)) return 'Cancelaste la vinculación con Google. Tu sesión sigue activa.'
  if (c === 'already_linked') return 'Tu cuenta ya tiene una cuenta de Google vinculada.'
  if (/in_use|taken|conflict|other_account|belongs/.test(c)) return 'Esa cuenta de Google ya está vinculada a otra cuenta de ChronoWeave.'
  if (/email|mismatch/.test(c)) return 'El correo de esa cuenta de Google no coincide con el de tu cuenta.'
  if (c === 'account_unavailable') return 'Esta cuenta no está disponible para vincular Google.'
  if (/state|expired|browser/.test(c)) return 'La vinculación caducó o empezó en otro navegador. Vuelve a intentarlo.'
  if (/not_configured|disabled_provider|unavailable/.test(c)) return 'Google no está disponible en este servidor.'
  return 'No se pudo vincular Google. Tu sesión sigue activa; vuelve a intentarlo.'
}

/** Show a Google link failure inline in Perfil (now, or as soon as it mounts). */
export function reportGoogleLinkError(code: string) {
  pendingGoogleError = googleLinkMessage(code)
  window.dispatchEvent(new Event(GOOGLE_ERROR_EVENT))
}

function takeGoogleError(): string | null {
  const m = pendingGoogleError
  pendingGoogleError = null
  return m
}

type ProvidersState = { status: 'loading' } | { status: 'ok'; value: AuthProviders } | { status: 'error' }

interface Props {
  user: User
  providers: ProvidersState
  offline: boolean
  announce: (msg: string) => void
  onRetryProviders: () => void
  onPasswordChanged: () => void
}

const hasGoogle = (u: User) => u.auth_provider === 'google' || u.auth_provider === 'both'
/** Older servers omit has_password: infer it from the provider. */
const hasPassword = (u: User) => (typeof u.has_password === 'boolean' ? u.has_password : u.auth_provider !== 'google')

export function ProfileTab({ user, providers, offline, announce, onRetryProviders, onPasswordChanged }: Props) {
  const passwordRef = useRef<HTMLInputElement>(null)
  return (
    <div className="account-profile">
      {user.must_change_password && (
        <div className="account-notice" data-tone="tertiary">
          <Icon name="key" size={24} />
          <div className="account-notice-copy">
            <p className="account-notice-title">Elige una contraseña nueva</p>
            <p>Un administrador restableció tu contraseña. Sustituye la temporal por una que solo conozcas tú.</p>
          </div>
          <button type="button" className="cw-button" data-tone="tonal" onClick={() => passwordRef.current?.focus()}>
            Cambiar ahora
          </button>
        </div>
      )}
      <IdentityCard user={user} offline={offline} announce={announce} />
      <PasswordCard user={user} offline={offline} announce={announce} inputRef={passwordRef} onChanged={onPasswordChanged} />
      <GoogleCard user={user} providers={providers} offline={offline} announce={announce} onRetry={onRetryProviders} />
      <DataCard user={user} offline={offline} announce={announce} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

function IdentityCard({ user, offline, announce }: { user: User; offline: boolean; announce: (m: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(user.display_name)
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const editRef = useRef<HTMLButtonElement>(null)
  const isCurrent = useStamp()
  const id = useId()

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  const close = (focusEdit = true) => {
    setEditing(false)
    setError(null)
    if (focusEdit) requestAnimationFrame(() => editRef.current?.focus())
  }

  const save = async () => {
    if (state === 'saving') return
    const name = draft.trim()
    if (!name) {
      setError('Escribe tu nombre')
      inputRef.current?.focus()
      return
    }
    if (name === user.display_name) {
      close()
      return
    }
    const s = stamp()
    setError(null)
    setState('saving')
    try {
      const next = await api.account.updateProfile(name)
      if (!isCurrent(s)) return
      adoptUser(next)
      setState('saved')
      announce('Nombre actualizado')
      close()
    } catch (e) {
      if (!isCurrent(s)) return
      setState('failed')
      setError(accountFailure(e, 'No se pudo guardar el nombre.'))
      inputRef.current?.focus()
    }
  }

  const methods = [hasPassword(user) && 'Correo', hasGoogle(user) && 'Google'].filter(Boolean) as string[]

  return (
    <section className="cw-card account-identity" aria-labelledby={`${id}-name`}>
      <div className="account-identity-row">
        <span className="account-monogram" aria-hidden="true">
          {user.avatar_url ? <img src={user.avatar_url} alt="" /> : monogram(user.display_name, user.email)}
        </span>
        <div className="account-identity-copy">
          <h2 className="account-identity-name" id={`${id}-name`}>
            {user.display_name || 'Sin nombre'}
          </h2>
          <p className="account-email">{user.email}</p>
        </div>
        {!editing && (
          <button
            ref={editRef}
            type="button"
            className="icon-btn account-icon-action"
            aria-label="Editar nombre"
            title="Editar nombre"
            disabled={offline}
            onClick={() => {
              setDraft(user.display_name)
              setState('idle')
              setEditing(true)
            }}
          >
            <Icon name="edit" />
          </button>
        )}
      </div>

      {editing && (
        <form
          className="account-name-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              close()
            }
          }}
        >
          <div className="field account-field">
            <label className="field-label" htmlFor={`${id}-input`}>
              Nombre visible
            </label>
            <input
              ref={inputRef}
              id={`${id}-input`}
              className="input input--lg"
              value={draft}
              maxLength={120}
              autoComplete="name"
              onChange={(e) => {
                setDraft(e.target.value)
                if (error) setError(null)
              }}
              aria-invalid={!!error || undefined}
              aria-describedby={error ? `${id}-err` : `${id}-state`}
            />
            {error && (
              <span className="field-error" id={`${id}-err`}>
                {error}
              </span>
            )}
            <span className="account-field-state muted small" id={`${id}-state`}>
              {state === 'saving' ? 'Guardando…' : ''}
            </span>
          </div>
          <div className="account-actions">
            <button type="button" className="cw-button btn-outline" onClick={() => close()}>
              Cancelar
            </button>
            <button type="submit" className="cw-button" disabled={state === 'saving' || offline}>
              {state === 'saving' ? 'Guardando…' : state === 'failed' ? 'Reintentar' : 'Guardar'}
            </button>
          </div>
        </form>
      )}
      {!editing && state === 'saved' && (
        <p className="account-inline-ok">
          <Icon name="check" size={18} /> Nombre actualizado
        </p>
      )}

      <div className="account-badges">
        {user.is_admin ? (
          <span className="account-chip" data-tone="secondary">
            <Icon name="shield" size={18} filled /> Administrador
          </span>
        ) : (
          <span className="account-chip">
            <Icon name="person" size={18} /> Cuenta personal
          </span>
        )}
        {methods.map((m) => (
          <span key={m} className="account-chip" data-tone="outline">
            <Icon name={m === 'Google' ? 'account_circle' : 'mail'} size={18} /> {m}
          </span>
        ))}
      </div>
      <p className="account-since muted">Miembro desde {longDate(user.created_at)}</p>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Password
// ---------------------------------------------------------------------------

function PasswordCard({
  user,
  offline,
  announce,
  inputRef,
  onChanged,
}: {
  user: User
  offline: boolean
  announce: (m: string) => void
  inputRef: RefObject<HTMLInputElement>
  onChanged: () => void
}) {
  const local = hasPassword(user)
  const title = local ? 'Cambiar contraseña' : 'Crear contraseña local'
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [revoke, setRevoke] = useState(false)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const isCurrent = useStamp()
  const id = useId()
  const tooLong = utf8Length(next) > MAX_PASSWORD_BYTES
  const meets = next.length >= MIN_PASSWORD && !tooLong
  const firstRef = local ? undefined : inputRef

  const submit = async () => {
    if (busy) return
    const errs: Record<string, string> = {}
    if (local && !current) errs.current = 'Escribe tu contraseña actual.'
    if (!meets) errs.next = `Falta: al menos ${MIN_PASSWORD} caracteres.`
    else if (tooLong) errs.next = 'Es demasiado larga: usa una contraseña más corta.'
    setErrors(errs)
    setResult(null)
    if (Object.keys(errs).length) {
      haptic.error()
      return focusFirstError(formRef.current)
    }
    const s = stamp()
    setBusy(true)
    try {
      const res = await api.account.changePassword({
        ...(local ? { current_password: current } : {}),
        new_password: next,
        revoke_other_sessions: revoke,
      })
      if (!isCurrent(s)) return
      adoptUser(res.user)
      setCurrent('')
      setNext('')
      setRevoke(false)
      const extra = res.revoked_sessions > 0 ? ` Se cerraron ${res.revoked_sessions === 1 ? '1 sesión' : `${res.revoked_sessions} sesiones`} en otros dispositivos.` : ''
      const msg = (local ? 'Contraseña actualizada.' : 'Contraseña local creada.') + extra
      setResult(msg)
      announce(msg)
      haptic.confirm()
      onChanged()
    } catch (e) {
      if (!isCurrent(s)) return
      haptic.error()
      if (isApiError(e) && (e.field === 'current_password' || e.status === 401 || e.code === 'invalid_password')) {
        setErrors({ current: 'La contraseña actual no es correcta.' })
      } else if (isApiError(e) && e.field === 'new_password') {
        setErrors({ next: e.message })
      } else setErrors({ form: accountFailure(e, 'No se pudo cambiar la contraseña.') })
      focusFirstError(formRef.current)
    } finally {
      if (isCurrent(s)) setBusy(false)
    }
  }

  return (
    <section className="cw-card account-password" aria-labelledby={`${id}-title`}>
      <h2 className="account-card-title" id={`${id}-title`}>
        <Icon name="password" /> {title}
      </h2>
      {!local && <p className="muted account-lede">Hoy entras solo con Google. Una contraseña local te permite entrar también con tu correo.</p>}
      <form
        ref={formRef}
        className="account-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {/* Lets password managers file the new secret under the right account. */}
        <input className="sr-only" type="email" name="username" autoComplete="username" value={user.email} readOnly tabIndex={-1} aria-hidden="true" />
        {local && (
          <PasswordField
            label="Contraseña actual"
            value={current}
            onChange={(v) => {
              setCurrent(v)
              if (errors.current) setErrors(({ current: _c, ...rest }) => rest)
            }}
            autoComplete="current-password"
            error={errors.current}
            inputRef={inputRef}
            disabled={offline}
          />
        )}
        <PasswordField
          label="Nueva contraseña"
          value={next}
          onChange={(v) => {
            setNext(v)
            if (errors.next) setErrors(({ next: _n, ...rest }) => rest)
          }}
          autoComplete="new-password"
          error={errors.next}
          describedBy={`${id}-rules`}
          inputRef={firstRef}
          disabled={offline}
        />
        <p className="account-rule" id={`${id}-rules`} data-met={meets ? 'true' : undefined}>
          <Icon name={meets ? 'check_circle' : 'radio_button_unchecked'} size={18} filled={meets} />
          <span>
            {meets ? 'Cumple los requisitos' : tooLong ? 'Demasiado larga' : next ? `Falta: al menos ${MIN_PASSWORD} caracteres` : `Al menos ${MIN_PASSWORD} caracteres`}
          </span>
        </p>
        <label className="check account-check">
          <input type="checkbox" checked={revoke} onChange={(e) => setRevoke(e.target.checked)} disabled={offline} />
          <span>Cerrar sesión en otros dispositivos</span>
        </label>
        {errors.form && <p className="form-error">{errors.form}</p>}
        {result && (
          <p className="account-inline-ok">
            <Icon name="check" size={18} /> {result}
          </p>
        )}
        <div className="account-actions">
          <button type="submit" className="cw-button" disabled={busy || offline}>
            {busy ? 'Guardando…' : title}
          </button>
        </div>
      </form>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Google
// ---------------------------------------------------------------------------

function GoogleCard({
  user,
  providers,
  offline,
  announce,
  onRetry,
}: {
  user: User
  providers: ProvidersState
  offline: boolean
  announce: (m: string) => void
  onRetry: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [linking, setLinking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const isCurrent = useStamp()
  const id = useId()

  // A failed return from Google shows here, inline; the session is untouched.
  useEffect(() => {
    const pull = () => {
      const m = takeGoogleError()
      if (!m) return
      setError(m)
      announce(m)
    }
    pull()
    window.addEventListener(GOOGLE_ERROR_EVENT, pull)
    return () => window.removeEventListener(GOOGLE_ERROR_EVENT, pull)
  }, [announce])

  if (providers.status === 'loading') return null
  if (providers.status === 'error')
    return (
      <section className="cw-card account-google" aria-labelledby={`${id}-title`}>
        <h2 className="account-card-title" id={`${id}-title`}>
          <Icon name="key" /> Métodos de acceso
        </h2>
        <p className="muted">No pudimos comprobar los métodos de acceso</p>
        <div className="account-actions">
          <button type="button" className="cw-button" data-tone="tonal" onClick={onRetry} disabled={offline}>
            <Icon name="refresh" size={20} /> Reintentar
          </button>
        </div>
      </section>
    )
  if (!providers.value.google_enabled) return null

  const linked = hasGoogle(user)
  const local = hasPassword(user)
  const blocked = linked && !local

  /** Authenticated link: the server hands back Google's URL and keeps this session. */
  const link = async () => {
    if (linking || offline) return
    const s = stamp()
    setLinking(true)
    setError(null)
    try {
      await api.account.startGoogleLink()
      // The browser is leaving for Google; keep the button busy until it does.
    } catch (e) {
      if (!isCurrent(s)) return
      setLinking(false)
      setError(
        isApiError(e) && (e.status === 404 || e.status === 405)
          ? 'Este servidor todavía no permite vincular Google desde Mi cuenta.'
          : accountFailure(e, 'No se pudo iniciar la vinculación con Google.'),
      )
    }
  }

  const unlink = async () => {
    if (busy || blocked) return
    const s = stamp()
    setBusy(true)
    setError(null)
    try {
      const next = await api.account.unlinkGoogle()
      if (!isCurrent(s)) return
      adoptUser(next)
      announce('Google desvinculado')
    } catch (e) {
      if (!isCurrent(s)) return
      setError(accountFailure(e, 'No se pudo desvincular Google.'))
    } finally {
      if (isCurrent(s)) setBusy(false)
    }
  }

  return (
    <section className="cw-card account-google" aria-labelledby={`${id}-title`}>
      <div className="account-google-row">
        <span className="account-google-mark" aria-hidden="true">
          <GoogleMark />
        </span>
        <div className="account-identity-copy">
          <h2 className="account-card-title account-card-title--flat" id={`${id}-title`}>
            Google
          </h2>
          <p className={linked ? 'account-email' : 'muted'}>{linked ? user.email : 'Sin vincular'}</p>
        </div>
      </div>
      {blocked && (
        <p className="account-help" id={`${id}-help`}>
          <Icon name="info" size={18} />
          <span>Crea una contraseña local para poder entrar sin Google</span>
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="account-actions">
        {linked ? (
          <button
            type="button"
            className="cw-button btn-outline"
            aria-disabled={blocked || offline || busy || undefined}
            aria-describedby={blocked ? `${id}-help` : undefined}
            onClick={(e) => {
              if (blocked || offline || busy) return e.preventDefault()
              void unlink()
            }}
          >
            <Icon name="link_off" size={20} /> {busy ? 'Desvinculando…' : 'Desvincular Google'}
          </button>
        ) : (
          <button type="button" className="cw-button" data-tone="tonal" onClick={() => void link()} disabled={offline || linking} aria-busy={linking || undefined}>
            <Icon name="link" size={20} /> {linking ? 'Abriendo Google…' : 'Vincular Google'}
          </button>
        )}
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Personal data + danger zone
// ---------------------------------------------------------------------------

/**
 * Keys that hold credentials. Harmless flags such as `has_password` and
 * `must_change_password` are kept; a bare `password` (or current/new/temporary) is not.
 */
const SECRET_KEY = /(?:password_hash|passwd|secret|token|refresh_token|credential|api[_-]?key|^(?:current_|new_|temp(?:orary)?_)?password$)/i

/** Defensive copy without anything that looks like a credential. */
function scrub(value: unknown, depth = 0): unknown {
  if (depth > 32) return null
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) if (!SECRET_KEY.test(k)) out[k] = scrub(v, depth + 1)
    return out
  }
  return value
}

function DataCard({ user, offline, announce }: { user: User; offline: boolean; announce: (m: string) => void }) {
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle')
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const isCurrent = useStamp()
  const id = useId()

  const download = async () => {
    if (state === 'busy') return
    const s = stamp()
    setState('busy')
    setError(null)
    try {
      const doc = await api.backup()
      if (!isCurrent(s)) return
      if (!doc || typeof doc !== 'object') throw new Error('empty')
      const json = JSON.stringify(scrub(doc), null, 2)
      if (!json || json === '{}' || json === 'null') throw new Error('empty')
      const day = new Date().toISOString().slice(0, 10)
      downloadBlob(new Blob([json], { type: 'application/json' }), `chronoweave-copia-${day}.json`)
      setState('done')
      announce('Copia descargada')
    } catch (e) {
      if (!isCurrent(s)) return
      setState('idle')
      setError(e instanceof Error && e.message === 'empty' ? 'El servidor devolvió una copia vacía. No se descargó ningún archivo.' : accountFailure(e, 'No se pudo preparar la copia.'))
    }
  }

  return (
    <section className="cw-card account-data" aria-labelledby={`${id}-title`}>
      <h2 className="account-card-title" id={`${id}-title`}>
        <Icon name="folder_data" /> Datos personales
      </h2>
      <p className="muted account-lede">Un archivo JSON con tus actividades, notas, proyectos, objetivos y ajustes. No incluye contraseñas ni claves de sesión.</p>
      {error && <p className="form-error">{error}</p>}
      <div className="account-actions">
        <button type="button" className="cw-button" data-tone="tonal" onClick={() => void download()} disabled={state === 'busy' || offline}>
          <Icon name="download" size={20} /> {state === 'busy' ? 'Preparando copia…' : 'Descargar copia completa (JSON)'}
        </button>
        {state === 'done' && (
          <span className="account-inline-ok">
            <Icon name="check" size={18} /> Copia descargada
          </span>
        )}
      </div>

      <hr className="account-divider" />

      <div className="account-danger">
        <div>
          <h3 className="account-danger-title">Eliminar mi cuenta</h3>
          <p className="muted small">Borra para siempre tu cuenta y todo lo que guardaste en este servidor.</p>
        </div>
        <button type="button" className="text-btn text-btn--danger account-danger-btn" onClick={() => setDeleting(true)} disabled={offline}>
          <Icon name="delete_forever" size={20} /> Eliminar mi cuenta
        </button>
      </div>
      <DeleteAccountSheet open={deleting} user={user} onClose={() => setDeleting(false)} />
    </section>
  )
}

function DeleteAccountSheet({ open, user, onClose }: { open: boolean; user: User; onClose: () => void }) {
  const needsPassword = hasPassword(user)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [passError, setPassError] = useState<string | undefined>()
  const first = useInitialFocus<HTMLInputElement>(open)
  const isCurrent = useStamp()
  const id = useId()

  useEffect(() => {
    if (!open) {
      setEmail('')
      setPassword('')
      setError(null)
      setPassError(undefined)
      setBusy(false)
    }
  }, [open])

  const matches = sameEmail(email, user.email)
  const ready = matches && (!needsPassword || password.length > 0) && !busy

  const confirm = async () => {
    if (!ready) return
    const s = stamp()
    // The session may have changed while the sheet was open.
    if (getState().user?.id !== user.id) return setError('La sesión cambió. Cierra esta hoja y vuelve a intentarlo.')
    setBusy(true)
    setError(null)
    setPassError(undefined)
    try {
      await api.account.remove(email.trim(), needsPassword ? password : undefined)
      if (!isCurrent(s)) return
      endSessionLocally('Tu cuenta se eliminó.')
    } catch (e) {
      if (!isCurrent(s)) return
      setBusy(false)
      if (isApiError(e) && (e.field === 'current_password' || e.status === 401)) setPassError('La contraseña actual no es correcta.')
      else setError(accountFailure(e, 'No se pudo eliminar la cuenta.'))
    }
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Eliminar mi cuenta"
      className="account-sheet"
      footer={
        <>
          <button type="button" className="cw-button btn-outline" onClick={onClose}>
            Cancelar
          </button>
          <button type="button" className="cw-button btn-danger" disabled={!ready} onClick={() => void confirm()}>
            <Icon name="delete_forever" size={20} /> {busy ? 'Eliminando…' : 'Eliminar mi cuenta'}
          </button>
        </>
      }
    >
      <div className="account-sheet-body" data-draft="false">
        <p className="account-sheet-target">
          <Icon name="account_circle" size={20} />
          <span className="account-email">{user.email}</span>
        </p>
        <p className="account-warning">Se eliminarán para siempre tu cuenta, actividades, notas, proyectos y adjuntos. No podrás recuperarlos.</p>
        <div className="field account-field">
          <label className="field-label" htmlFor={`${id}-email`}>
            Escribe tu correo para confirmar
          </label>
          <input
            ref={first}
            id={`${id}-email`}
            className="input input--lg"
            type="email"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          />
        </div>
        {needsPassword && (
          <PasswordField label="Contraseña actual" value={password} onChange={setPassword} autoComplete="current-password" error={passError} />
        )}
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  )
}
