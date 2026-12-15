import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { api } from '../../lib/api'
import { fmtBytes } from '../../lib/time'
import type { AdminOverview, AdminUserSummary, User } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { accountFailure, isForbidden, monogram, sameEmail, shortDate, stamp, Time, useInitialFocus, useStamp } from './shared'

interface Props {
  me: User
  offline: boolean
  announce: (msg: string) => void
  onForbidden: () => void
}

type Filter = 'all' | 'active' | 'disabled' | 'admin'
const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: 'Todas' },
  { id: 'active', label: 'Activas' },
  { id: 'disabled', label: 'Desactivadas' },
  { id: 'admin', label: 'Admin' },
]

type Action = 'status' | 'reset' | 'role' | 'delete'
type SheetState = { kind: 'disable' | 'enable' | 'promote' | 'demote' | 'reset' | 'delete'; id: string; email: string } | null

const LAST_ADMIN = 'Debe quedar un administrador activo'

/** Why an action is unavailable for `target`, or null when allowed. The server re-checks every call. */
function blockReason(action: Action, target: AdminUserSummary, me: User, users: AdminUserSummary[]): string | null {
  const self = target.id === me.id
  const activeAdmins = users.filter((u) => u.is_admin && !u.disabled_at).length
  const lastAdmin = target.is_admin && !target.disabled_at && activeAdmins <= 1
  switch (action) {
    case 'role':
      if (self) return 'No puedes cambiar tu propio rol'
      return target.is_admin && lastAdmin ? LAST_ADMIN : null
    case 'status':
      if (self) return 'Gestiona tu cuenta desde Perfil y seguridad'
      return !target.disabled_at && lastAdmin ? LAST_ADMIN : null
    case 'reset':
      return self ? 'Cambia tu contraseña desde Perfil y seguridad' : null
    case 'delete':
      if (self) return 'Elimina tu cuenta desde Perfil y seguridad'
      return lastAdmin ? LAST_ADMIN : null
  }
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1).replace('.', ',')} MB`
const count = (n: number, one: string, many: string) => `${n.toLocaleString('es')} ${n === 1 ? one : many}`

export function AdminTab({ me, offline, announce, onForbidden }: Props) {
  const [overview, setOverview] = useState<AdminOverview | null>(null)
  const [overviewError, setOverviewError] = useState<string | null>(null)
  const [users, setUsers] = useState<AdminUserSummary[] | null>(null)
  const [usersError, setUsersError] = useState<string | null>(null)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [sheet, setSheet] = useState<SheetState>(null)
  const isCurrent = useStamp()
  const seq = useRef(0)
  /** The row's ⋮ button that opened the current sheet: the menu item itself is gone by then. */
  const returnFocus = useRef<HTMLButtonElement | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const id = useId()

  const fail = useCallback(
    (e: unknown) => {
      if (isForbidden(e)) onForbidden()
    },
    [onForbidden],
  )

  const reload = useCallback(async () => {
    const mine = ++seq.current
    const s = stamp()
    const [o, u] = await Promise.allSettled([api.admin.overview(), api.admin.users()])
    if (mine !== seq.current || !isCurrent(s)) return
    if (o.status === 'fulfilled') {
      setOverview(o.value)
      setOverviewError(null)
    } else {
      fail(o.reason)
      setOverviewError(accountFailure(o.reason, 'No pudimos cargar las métricas.'))
    }
    if (u.status === 'fulfilled') {
      setUsers(u.value)
      setUsersError(null)
    } else {
      fail(u.reason)
      setUsersError(accountFailure(u.reason, 'No pudimos cargar las cuentas.'))
    }
  }, [fail, isCurrent])

  useEffect(() => {
    void reload()
  }, [reload])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (users ?? [])
      .filter((u) => {
        if (filter === 'active' && u.disabled_at) return false
        if (filter === 'disabled' && !u.disabled_at) return false
        if (filter === 'admin' && !u.is_admin) return false
        return !q || u.email.toLowerCase().includes(q) || u.display_name.toLowerCase().includes(q)
      })
      .sort((a, b) => Number(b.id === me.id) - Number(a.id === me.id) || a.email.localeCompare(b.email))
  }, [users, filter, query, me.id])

  const open = (kind: NonNullable<SheetState>['kind'], u: AdminUserSummary, opener: HTMLButtonElement | null) => {
    returnFocus.current = opener
    setMenuFor(null)
    setSheet({ kind, id: u.id, email: u.email })
  }

  const closeSheet = useCallback(() => {
    setSheet(null)
    const el = returnFocus.current
    returnFocus.current = null
    if (!el) return
    // After the dialog has closed and restored its own (stale) opener.
    requestAnimationFrame(() => {
      if (document.contains(el)) el.focus()
      else searchRef.current?.focus() // the row is gone (account deleted)
    })
  }, [])

  return (
    <div className="account-admin">
      <p className="account-privacy">
        <Icon name="privacy_tip" size={24} />
        <span>Solo metadatos del servidor: los administradores nunca ven tus actividades, notas, proyectos ni adjuntos.</span>
      </p>

      <section className="account-kpis-wrap" aria-labelledby={`${id}-kpis`}>
        <h2 className="sr-only" id={`${id}-kpis`}>
          Resumen del servidor
        </h2>
        <dl className="account-kpis">
          <Kpi label="Total cuentas" value={overview?.total_users} />
          <Kpi label="Activas" value={overview?.active_users} />
          <Kpi label="Desactivadas" value={overview?.disabled_users} />
          <Kpi label="Espacio en adjuntos" value={overview?.total_storage_bytes} format={fmtBytes} />
        </dl>
        {overviewError && (
          <p className="account-help" data-tone="error">
            <Icon name="error" size={18} />
            <span>{overviewError}</span>
          </p>
        )}
      </section>

      <ServerPolicy overview={overview} offline={offline} announce={announce} onFailure={fail} onSaved={(open) => setOverview((o) => (o ? { ...o, registration_open: open } : o))} />

      <section className="account-users" aria-labelledby={`${id}-users`}>
        <div className="account-users-head">
          <h2 className="account-card-title account-card-title--flat" id={`${id}-users`}>
            Cuentas
          </h2>
          {users && <span className="muted small cw-metric">{shown.length === users.length ? count(users.length, 'cuenta', 'cuentas') : `${shown.length} de ${users.length}`}</span>}
        </div>
        <div className="field account-field">
          <label className="field-label" htmlFor={`${id}-q`}>
            Buscar por nombre o correo
          </label>
          <input
            ref={searchRef}
            id={`${id}-q`}
            className="input input--lg"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div className="chip-row account-filters" role="group" aria-label="Filtrar cuentas">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className="cw-chip" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {filter === f.id && <Icon name="check" size={18} />}
              {f.label}
            </button>
          ))}
        </div>

        {usersError && (
          <div className="account-notice" data-tone="error" role="alert">
            <Icon name={offline ? 'cloud_off' : 'error'} size={24} />
            <div className="account-notice-copy">
              <p>{usersError}</p>
            </div>
            <button type="button" className="cw-button btn-outline" onClick={() => void reload()}>
              <Icon name="refresh" size={20} /> Reintentar
            </button>
          </div>
        )}

        {users === null && !usersError && <p className="muted">Cargando cuentas…</p>}
        {users !== null && shown.length === 0 && (
          <div className="account-empty-inline">
            <p>Sin coincidencias</p>
            <button
              type="button"
              className="cw-button btn-outline"
              onClick={() => {
                setQuery('')
                setFilter('all')
              }}
            >
              Limpiar filtros
            </button>
          </div>
        )}
        {shown.length > 0 && (
          <ul className="account-user-list" aria-label="Cuentas del servidor">
            {shown.map((u) => (
              <UserRow
                key={u.id}
                user={u}
                me={me}
                users={users ?? []}
                offline={offline}
                menuOpen={menuFor === u.id}
                onMenu={(open) => setMenuFor(open ? u.id : null)}
                onAction={(kind, opener) => open(kind, u, opener)}
              />
            ))}
          </ul>
        )}
      </section>

      <UserActionSheet
        sheet={sheet}
        me={me}
        users={users ?? []}
        onClose={closeSheet}
        announce={announce}
        onForbidden={onForbidden}
        onChanged={(updated) => {
          if (updated) setUsers((list) => list?.map((x) => (x.id === updated.id ? updated : x)) ?? list)
          void reload()
        }}
        onRemoved={(removedId) => {
          setUsers((list) => list?.filter((x) => x.id !== removedId) ?? list)
          void reload()
        }}
      />
    </div>
  )
}

function Kpi({ label, value, format }: { label: string; value: number | null | undefined; format?: (n: number) => string }) {
  const known = typeof value === 'number'
  return (
    <div className="account-kpi">
      <dt>{label}</dt>
      <dd className={known ? 'cw-metric' : 'muted'}>{value === undefined ? '…' : known ? (format ? format(value) : value.toLocaleString('es')) : 'Sin datos'}</dd>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Registration policy
// ---------------------------------------------------------------------------

function ServerPolicy({
  overview,
  offline,
  announce,
  onFailure,
  onSaved,
}: {
  overview: AdminOverview | null
  offline: boolean
  announce: (m: string) => void
  onFailure: (e: unknown) => void
  onSaved: (open: boolean) => void
}) {
  const [pending, setPending] = useState<boolean | null>(null)
  const [error, setError] = useState(false)
  const isCurrent = useStamp()
  const id = useId()
  const confirmed = overview?.registration_open
  const shown = pending ?? confirmed ?? false
  const saving = pending !== null
  const unavailable = confirmed === undefined || offline

  const toggle = async (value = !confirmed) => {
    if (saving || unavailable) return
    const s = stamp()
    setPending(value)
    setError(false)
    try {
      const saved = await api.admin.setRegistrationOpen(value)
      if (!isCurrent(s)) return
      onSaved(saved)
      announce(saved ? 'Registro abierto' : 'Registro cerrado')
    } catch (e) {
      if (!isCurrent(s)) return
      onFailure(e)
      setError(true)
      announce('No se pudo cambiar el registro')
    } finally {
      if (isCurrent(s)) setPending(null)
    }
  }

  return (
    <section className="cw-card account-policy" aria-labelledby={`${id}-label`}>
      <div className="account-policy-row">
        <div className="account-policy-copy">
          <h2 className="account-policy-title" id={`${id}-label`}>
            Registro abierto de nuevas cuentas
          </h2>
          <p className="muted" id={`${id}-state`}>
            {saving ? 'Guardando…' : confirmed === undefined ? 'Sin datos' : confirmed ? 'Abierto' : 'Solo invitación / cerrado'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          className="account-switch"
          aria-checked={shown}
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-state`}
          aria-disabled={saving || unavailable || undefined}
          aria-busy={saving || undefined}
          onClick={() => void toggle()}
        >
          <span className="account-switch-track" aria-hidden="true">
            <span className="account-switch-thumb">{shown && <Icon name="check" size={16} />}</span>
          </span>
        </button>
      </div>
      {error && (
        <div className="account-help" data-tone="error">
          <Icon name="error" size={18} />
          <span>No se pudo cambiar el registro</span>
          <button type="button" className="text-btn" onClick={() => void toggle(!confirmed)} disabled={offline}>
            Reintentar
          </button>
        </div>
      )}
    </section>
  )
}

// ---------------------------------------------------------------------------
// Account row + actions menu
// ---------------------------------------------------------------------------

function UserRow({
  user,
  me,
  users,
  offline,
  menuOpen,
  onMenu,
  onAction,
}: {
  user: AdminUserSummary
  me: User
  users: AdminUserSummary[]
  offline: boolean
  menuOpen: boolean
  onMenu: (open: boolean) => void
  onAction: (kind: NonNullable<SheetState>['kind'], opener: HTMLButtonElement | null) => void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  const id = useId()
  const disabled = !!user.disabled_at

  useEffect(() => {
    if (!menuOpen) return
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    const onDoc = (e: PointerEvent) => {
      if (!anchor.current?.contains(e.target as Node)) onMenu(false)
    }
    // Escape closes the menu wherever focus is (the trigger included) and returns to ⋮.
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      e.preventDefault()
      onMenu(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', onDoc)
    document.addEventListener('keydown', onEsc)
    return () => {
      document.removeEventListener('pointerdown', onDoc)
      document.removeEventListener('keydown', onEsc)
    }
  }, [menuOpen, onMenu])

  const closeMenu = () => {
    onMenu(false)
    trigger.current?.focus()
  }

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      return closeMenu()
    }
    if (e.key === 'Tab') return onMenu(false)
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    const i = items.indexOf(document.activeElement as HTMLElement)
    let next = -1
    if (e.key === 'ArrowDown') next = (i + 1) % items.length
    else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = items.length - 1
    if (next < 0) return
    e.preventDefault()
    items[next].focus()
  }

  const item = (action: Action, kind: NonNullable<SheetState>['kind'], icon: string, label: string, danger = false) => {
    const reason = offline ? 'Sin conexión' : blockReason(action, user, me, users)
    const reasonId = `${id}-${action}-why`
    return (
      <button
        type="button"
        role="menuitem"
        className="account-menu-item"
        data-danger={danger ? 'true' : undefined}
        aria-disabled={reason ? true : undefined}
        aria-describedby={reason ? reasonId : undefined}
        onClick={(e) => {
          if (reason) return e.preventDefault()
          onAction(kind, trigger.current)
        }}
      >
        <Icon name={icon} size={20} />
        <span className="account-menu-label">
          {label}
          {reason && (
            <span className="account-menu-why" id={reasonId}>
              {reason}
            </span>
          )}
        </span>
      </button>
    )
  }

  return (
    <li className="account-user" data-disabled={disabled ? 'true' : undefined}>
      <span className="account-user-mono" aria-hidden="true">
        {monogram(user.display_name, user.email)}
      </span>
      <div className="account-user-who">
        <p className="account-user-name">
          {user.display_name || 'Sin nombre'}
          {user.id === me.id && <span className="muted"> (tú)</span>}
        </p>
        <p className="account-email">{user.email}</p>
      </div>
      <div className="account-user-state">
        <span className="account-chip account-chip--sm" data-tone={user.is_admin ? 'secondary' : undefined}>
          <Icon name={user.is_admin ? 'shield' : 'person'} size={16} filled={user.is_admin} /> {user.is_admin ? 'Administrador' : 'Cuenta personal'}
        </span>
        <span className="account-chip account-chip--sm" data-tone={disabled ? 'tertiary' : 'secondary-ink'}>
          <Icon name={disabled ? 'pause' : 'check'} size={16} /> {disabled ? 'Desactivada' : 'Activa'}
        </span>
      </div>
      <div className="account-user-meta muted">
        <p className="cw-metric">
          {count(user.entry_count, 'entrada', 'entradas')} · {count(user.attachment_count, 'adjunto', 'adjuntos')} · {mb(user.storage_bytes)}
        </p>
        <p>
          {user.last_active_at ? (
            <Time iso={user.last_active_at}>Última actividad {shortDate(user.last_active_at)}</Time>
          ) : (
            'Sin actividad registrada'
          )}
          {user.must_change_password && ' · Contraseña temporal'}
        </p>
      </div>
      <div className="account-user-actions popover-anchor" ref={anchor}>
        <button
          ref={trigger}
          type="button"
          className="icon-btn"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? `${id}-menu` : undefined}
          aria-label={`Acciones de ${user.email}`}
          title={`Acciones de ${user.email}`}
          onClick={() => onMenu(!menuOpen)}
        >
          <Icon name="more_vert" />
        </button>
        {menuOpen && (
          <div className="account-menu" id={`${id}-menu`} role="menu" aria-label={`Acciones de ${user.email}`} ref={menu} onKeyDown={onKey}>
            {item('status', disabled ? 'enable' : 'disable', disabled ? 'play_arrow' : 'pause', disabled ? 'Activar' : 'Desactivar')}
            {item('reset', 'reset', 'lock_reset', 'Restablecer contraseña')}
            {item('role', user.is_admin ? 'demote' : 'promote', user.is_admin ? 'remove_moderator' : 'add_moderator', user.is_admin ? 'Quitar admin' : 'Hacer admin')}
            <div className="account-menu-sep" role="separator" />
            {item('delete', 'delete', 'delete_forever', 'Eliminar cuenta', true)}
          </div>
        )}
      </div>
    </li>
  )
}

// ---------------------------------------------------------------------------
// Confirmation sheets
// ---------------------------------------------------------------------------

const ACTION_OF: Record<NonNullable<SheetState>['kind'], Action> = {
  disable: 'status',
  enable: 'status',
  promote: 'role',
  demote: 'role',
  reset: 'reset',
  delete: 'delete',
}

const COPY: Record<'disable' | 'enable' | 'promote' | 'demote', { title: string; body: string; verb: string; icon: string }> = {
  disable: {
    title: 'Desactivar cuenta',
    body: 'Se cerrarán todas sus sesiones de inmediato y no podrá volver a entrar hasta que la actives.',
    verb: 'Desactivar',
    icon: 'pause',
  },
  enable: {
    title: 'Activar cuenta',
    body: 'Podrá volver a iniciar sesión. Las sesiones anteriores no se restauran.',
    verb: 'Activar',
    icon: 'play_arrow',
  },
  promote: {
    title: 'Hacer administrador',
    body: 'Podrá ver las métricas del servidor, cambiar el registro y gestionar cuentas. Nunca verá contenido de otras personas.',
    verb: 'Hacer admin',
    icon: 'add_moderator',
  },
  demote: {
    title: 'Quitar administrador',
    body: 'Dejará de ver la sección Administración. Su cuenta y sus datos no cambian.',
    verb: 'Quitar admin',
    icon: 'remove_moderator',
  },
}

function UserActionSheet({
  sheet,
  me,
  users,
  onClose,
  announce,
  onForbidden,
  onChanged,
  onRemoved,
}: {
  sheet: SheetState
  me: User
  users: AdminUserSummary[]
  onClose: () => void
  announce: (m: string) => void
  onForbidden: () => void
  onChanged: (u: AdminUserSummary | null) => void
  onRemoved: (id: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [secret, setSecret] = useState<string | null>(null)
  const [copied, setCopied] = useState<'idle' | 'ok' | 'failed'>('idle')
  const [typed, setTyped] = useState('')
  const isCurrent = useStamp()
  const secretRef = useRef<HTMLInputElement>(null)
  const typedRef = useInitialFocus<HTMLInputElement>(sheet?.kind === 'delete')
  /**
   * Operation ticket. Opening another sheet or closing this one bumps it, so an answer
   * that arrives later is dropped: a temporary password can never render under
   * another account.
   */
  const opRef = useRef(0)
  const sheetRef = useRef(sheet)
  sheetRef.current = sheet
  const id = useId()

  useEffect(() => {
    opRef.current++
    if (sheet) {
      setBusy(false)
      setError(null)
      setSecret(null)
      setCopied('idle')
      setTyped('')
    }
  }, [sheet])

  // Revealing the temporary password moves focus to it (and selects it) for copying.
  useEffect(() => {
    if (!secret) return
    const frame = requestAnimationFrame(() => secretRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [secret])

  const held = sheet

  const close = () => {
    // The temporary password lives only in this component's state: purge it on every close.
    opRef.current++
    setBusy(false)
    setSecret(null)
    setCopied('idle')
    setTyped('')
    onClose()
  }

  const kind = held?.kind
  const target = held ? users.find((u) => u.id === held.id) : undefined

  const run = async () => {
    if (!held || busy) return
    // Re-verify against the freshest list right before confirming.
    if (!target) return setError('Esta cuenta ya no existe en el servidor.')
    const reason = blockReason(ACTION_OF[held.kind], target, me, users)
    if (reason) return setError(reason)
    if (held.kind === 'delete' && !sameEmail(typed, target.email)) return
    const s = stamp()
    const op = ++opRef.current
    const userId = target.id
    /** Still the same operation, on the same open sheet, for the same account and session. */
    const live = () => op === opRef.current && sheetRef.current?.id === userId && isCurrent(s)
    setBusy(true)
    setError(null)
    try {
      if (held.kind === 'reset') {
        const res = await api.admin.resetPassword(userId)
        if (!live() || res.user_id !== userId) {
          // The sheet moved on: drop the secret, but the account did change on the server.
          if (isCurrent(s)) onChanged(null)
          return
        }
        setSecret(res.temporary_password)
        onChanged(null)
        // Announce the fact, never the secret.
        announce('Contraseña temporal generada')
      } else if (held.kind === 'delete') {
        await api.admin.removeUser(userId)
        if (!live()) {
          if (isCurrent(s)) onRemoved(userId)
          return
        }
        announce(`Cuenta ${target.email} eliminada`)
        onRemoved(target.id)
        close()
      } else {
        const patch = held.kind === 'disable' ? { disabled: true } : held.kind === 'enable' ? { disabled: false } : { is_admin: held.kind === 'promote' }
        const updated = await api.admin.updateUser(userId, patch)
        if (!live()) {
          if (isCurrent(s)) onChanged(updated)
          return
        }
        announce(`${COPY[held.kind].verb}: ${target.email}`)
        onChanged(updated)
        close()
      }
    } catch (e) {
      if (!live()) return
      if (isForbidden(e)) onForbidden()
      setError(accountFailure(e))
    } finally {
      if (live()) setBusy(false)
    }
  }

  const copy = async () => {
    if (!secret) return
    try {
      await navigator.clipboard.writeText(secret)
      setCopied('ok')
    } catch {
      setCopied('failed')
      secretRef.current?.select()
    }
  }

  const email = target?.email ?? held?.email ?? ''
  let title = ''
  let body: ReactNode = null
  let footer: ReactNode = null

  const cancel = (
    <button type="button" className="cw-button btn-outline" onClick={close}>
      Cancelar
    </button>
  )

  if (kind === 'reset') {
    title = secret ? 'Contraseña temporal' : 'Restablecer contraseña'
    if (secret) {
      body = (
        <>
          <p className="account-sheet-target">
            <Icon name="account_circle" size={20} />
            <span className="account-email">{email}</span>
          </p>
          <p className="account-warning" data-tone="tertiary">
            <Icon name="warning" size={20} />
            <span>Solo se mostrará una vez. Cópiala antes de cerrar.</span>
          </p>
          <div className="field account-field">
            <label className="field-label" htmlFor={`${id}-secret`}>
              Contraseña temporal
            </label>
            <div className="input-with-action">
              <input
                ref={secretRef}
                id={`${id}-secret`}
                className="input input--lg account-secret"
                value={secret}
                readOnly
                spellCheck={false}
                autoComplete="off"
                onFocus={(e) => e.currentTarget.select()}
                aria-describedby={`${id}-copy`}
              />
              <button type="button" className="cw-button" data-tone="tonal" onClick={() => void copy()}>
                <Icon name={copied === 'ok' ? 'check' : 'content_copy'} size={20} /> {copied === 'ok' ? 'Copiada' : 'Copiar'}
              </button>
            </div>
            <span className="muted small" id={`${id}-copy`}>
              {copied === 'failed' ? 'Selecciona y copia la contraseña' : copied === 'ok' ? 'Copiada' : 'Entrégala por un canal privado. Se le pedirá cambiarla al entrar.'}
            </span>
          </div>
        </>
      )
      footer = (
        <button type="button" className="cw-button" onClick={close}>
          Listo
        </button>
      )
    } else {
      body = (
        <>
          <p className="account-sheet-target">
            <Icon name="account_circle" size={20} />
            <span className="account-email">{email}</span>
          </p>
          <p>Se generará una contraseña temporal y se cerrarán sus sesiones abiertas. Al entrar se le pedirá elegir una nueva.</p>
        </>
      )
      footer = (
        <>
          {cancel}
          <button type="button" className="cw-button" disabled={busy || !target} onClick={() => void run()}>
            <Icon name="lock_reset" size={20} /> {busy ? 'Generando…' : 'Generar contraseña'}
          </button>
        </>
      )
    }
  } else if (kind === 'delete') {
    title = 'Eliminar cuenta'
    const ready = !!target && sameEmail(typed, target.email) && !busy
    body = (
      <>
        <p className="account-warning">Se eliminarán para siempre la cuenta de {email} y todos sus datos</p>
        <div className="field account-field">
          <label className="field-label" htmlFor={`${id}-typed`}>
            Escribe el correo de la cuenta
          </label>
          <input
            ref={typedRef}
            id={`${id}-typed`}
            className="input input--lg"
            type="email"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          />
        </div>
      </>
    )
    footer = (
      <>
        {cancel}
        <button type="button" className="cw-button btn-danger" disabled={!ready} onClick={() => void run()}>
          <Icon name="delete_forever" size={20} /> {busy ? 'Eliminando…' : 'Eliminar cuenta'}
        </button>
      </>
    )
  } else if (kind) {
    const c = COPY[kind]
    title = c.title
    body = (
      <>
        <p className="account-sheet-target">
          <Icon name="account_circle" size={20} />
          <span className="account-email">{email}</span>
        </p>
        <p>{c.body}</p>
      </>
    )
    footer = (
      <>
        {cancel}
        <button type="button" className="cw-button" data-tone={kind === 'disable' ? undefined : 'tonal'} disabled={busy || !target} onClick={() => void run()}>
          <Icon name={c.icon} size={20} /> {busy ? 'Guardando…' : c.verb}
        </button>
      </>
    )
  }

  return (
    <Sheet open={!!sheet} onClose={close} title={title} className="account-sheet" footer={footer}>
      <div className="account-sheet-body" data-draft="false">
        {body}
        {error && <p className="form-error">{error}</p>}
      </div>
    </Sheet>
  )
}
