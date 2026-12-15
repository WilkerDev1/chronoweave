import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react'
import { ApiError, auth, isApiError, isNetworkError, isUnexpectedResponse, serverBase } from '../../lib/api'
import { getState } from '../../lib/store'
import type { DeviceKind } from '../../lib/types'
import { Icon } from '../../components/Icon'

/** Two-letter monogram from a display name, falling back to the e-mail. */
export function monogram(name: string | null | undefined, email?: string | null): string {
  const source = (name && name.trim()) || (email && email.split('@')[0]) || '?'
  return (
    source
      .split(/[\s._-]+/)
      .filter(Boolean)
      .map((p) => p[0])
      .slice(0, 2)
      .join('')
      .toUpperCase() || '?'
  )
}

const LONG_DATE = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'long', year: 'numeric' })
const SHORT_DATE = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short', year: 'numeric' })
const FULL_DATETIME = new Intl.DateTimeFormat('es', { dateStyle: 'full', timeStyle: 'short' })

const valid = (iso: string | null | undefined): iso is string => !!iso && Number.isFinite(Date.parse(iso))

export function longDate(iso: string | null | undefined): string {
  return valid(iso) ? LONG_DATE.format(new Date(iso)) : 'fecha desconocida'
}

export function shortDate(iso: string | null | undefined): string {
  return valid(iso) ? SHORT_DATE.format(new Date(iso)) : 'fecha desconocida'
}

/** `<time>` with the absolute date and hour available to assistive tech and on hover. */
export function Time({ iso, children }: { iso: string | null | undefined; children: ReactNode }) {
  if (!valid(iso)) return <>{children}</>
  const full = FULL_DATETIME.format(new Date(iso))
  return (
    <time dateTime={iso} title={full}>
      {children}
      <span className="sr-only"> ({full})</span>
    </time>
  )
}

export const PLATFORM: Record<DeviceKind, { label: string; icon: string }> = {
  web: { label: 'Web', icon: 'language' },
  desktop: { label: 'Escritorio', icon: 'computer' },
  android: { label: 'Android', icon: 'smartphone' },
  wear: { label: 'Wear OS', icon: 'watch' },
  unknown: { label: 'Dispositivo', icon: 'devices' },
}

/** User-facing copy for a failed account call: never raw bodies, HTML or exceptions. */
export function accountFailure(e: unknown, fallback = 'No se pudo completar la acción.'): string {
  if (isNetworkError(e)) return 'Sin conexión con el servidor. Comprueba la red y vuelve a intentarlo.'
  if (isUnexpectedResponse(e)) return 'El servidor no respondió como esperábamos. Vuelve a intentarlo.'
  if (isApiError(e)) {
    if (e.status === 401) return 'La sesión caducó o la contraseña no es correcta.'
    if (e.status === 403) return e.message && !/rechazó la solicitud/.test(e.message) ? e.message : 'No tienes permiso para esta acción.'
    if (e.status === 404) return 'Este servidor todavía no admite la gestión de cuentas.'
    if (e.status === 429) return e.message
    return e.message || fallback
  }
  return fallback
}

export const isForbidden = (e: unknown) => e instanceof ApiError && e.status === 403

/**
 * Identity of the account + server a request was made for. Answers that arrive after
 * a sign-out, an account switch or a server change are dropped.
 */
export function stamp(): string {
  return `${auth.mode}|${serverBase()}|${getState().user?.id ?? ''}`
}

/** Same mode and server, and the same account (a request started before the profile was known is accepted). */
function sameStamp(before: string, now: string): boolean {
  if (before === now) return true
  const a = before.split('|')
  const b = now.split('|')
  return a[0] === b[0] && a[1] === b[1] && a[2] === ''
}

export function useStamp() {
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  return useCallback((s: string) => alive.current && sameStamp(s, stamp()), [])
}

/** Password input with a persistent label and a show/hide toggle. Paste is allowed. */
export function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
  error,
  describedBy,
  inputRef,
  disabled,
  name,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  autoComplete: 'current-password' | 'new-password'
  error?: string
  describedBy?: string
  inputRef?: Ref<HTMLInputElement>
  disabled?: boolean
  name?: string
}) {
  const id = useId()
  const [reveal, setReveal] = useState(false)
  const errId = `${id}-err`
  const desc = [error ? errId : null, describedBy].filter(Boolean).join(' ') || undefined
  return (
    <div className="field account-field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <div className="input-with-action">
        <input
          ref={inputRef}
          id={id}
          name={name}
          className="input input--lg"
          type={reveal ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete}
          spellCheck={false}
          autoCapitalize="off"
          disabled={disabled}
          aria-invalid={!!error || undefined}
          aria-describedby={desc}
        />
        <button
          type="button"
          className="icon-btn account-reveal"
          onClick={() => setReveal((r) => !r)}
          aria-pressed={reveal}
          aria-label={reveal ? 'Ocultar contraseña' : 'Mostrar contraseña'}
          aria-controls={id}
        >
          <Icon name={reveal ? 'visibility_off' : 'visibility'} />
        </button>
      </div>
      {error && (
        <span className="field-error" id={errId}>
          {error}
        </span>
      )}
    </div>
  )
}

/** Focus the first invalid control inside `root` after the next paint. */
export function focusFirstError(root: HTMLElement | null) {
  requestAnimationFrame(() => root?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
}

/** Focus an element once the sheet that hosts it has opened (after showModal). */
export function useInitialFocus<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T>(null)
  useEffect(() => {
    if (!active) return
    const id = requestAnimationFrame(() => ref.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [active])
  return ref
}

export const sameEmail = (a: string, b: string | null | undefined) => !!b && a.trim().toLowerCase() === b.trim().toLowerCase()
