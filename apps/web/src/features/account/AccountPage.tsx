import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { api, auth, isNetworkError } from '../../lib/api'
import { refreshMe, useApp } from '../../lib/store'
import type { AuthProviders } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { ProfileTab } from './ProfileTab'
import { SessionsTab } from './SessionsTab'
import { AdminTab } from './AdminTab'
import { accountFailure, stamp, useStamp } from './shared'
import '../../styles/account.css'

type Tab = 'profile' | 'sessions' | 'admin'

const TABS: Record<Tab, { long: string; short: string; icon: string }> = {
  profile: { long: 'Perfil y seguridad', short: 'Perfil', icon: 'person' },
  sessions: { long: 'Dispositivos y sesiones', short: 'Dispositivos', icon: 'devices' },
  admin: { long: 'Administración', short: 'Admin', icon: 'shield' },
}

type ProvidersState = { status: 'loading' } | { status: 'ok'; value: AuthProviders } | { status: 'error' }

export const ACCOUNT_TITLE_ID = 'account-title'

/** Tab requested before the page mounted («Gestionar en Dispositivos»); consumed once. */
let requestedTab: Tab | null = null
const TAB_EVENT = 'cw-account-tab'

/** Opens `tab` on the account page, whether it is already on screen or about to mount. */
export function requestAccountTab(tab: Tab) {
  requestedTab = tab
  window.dispatchEvent(new Event(TAB_EVENT))
}

interface Props {
  /** Opens Ajustes at the sync-server connection (local-only mode). */
  onConnectServer: () => void
}

export function AccountPage({ onConnectServer }: Props) {
  const local = auth.mode !== 'remote'
  return (
    <div className="page account" data-local={local ? 'true' : undefined}>
      <h1 className="page-title" id={ACCOUNT_TITLE_ID} tabIndex={-1}>
        Mi cuenta
      </h1>
      {local ? <LocalAccount onConnectServer={onConnectServer} /> : <RemoteAccount />}
    </div>
  )
}

/** Honest empty state: account management needs a sync server. No requests are made. */
function LocalAccount({ onConnectServer }: Props) {
  return (
    <section className="cw-card account-empty" aria-labelledby="account-local-title">
      <span className="account-empty-glyph" aria-hidden="true">
        <Icon name="cloud_off" size={32} />
      </span>
      <h2 className="account-empty-title" id="account-local-title">
        Solo este dispositivo
      </h2>
      <p className="muted">Para gestionar tu cuenta y tus dispositivos, conecta un servidor de sincronización. Tu trabajo local se conserva.</p>
      <button type="button" className="cw-button" onClick={onConnectServer}>
        <Icon name="dns" size={20} /> Conectar servidor
      </button>
    </section>
  )
}

function RemoteAccount() {
  const app = useApp()
  const user = app.user
  const isAdmin = user?.is_admin === true
  const [tab, setTab] = useState<Tab>(() => requestedTab ?? 'profile')
  const [focusTab, setFocusTab] = useState<Tab>(tab)
  useEffect(() => {
    const take = () => {
      if (!requestedTab) return
      setTab(requestedTab)
      setFocusTab(requestedTab)
      requestedTab = null
    }
    take()
    window.addEventListener(TAB_EVENT, take)
    return () => window.removeEventListener(TAB_EVENT, take)
  }, [])
  const [providers, setProviders] = useState<ProvidersState>({ status: 'loading' })
  const [meState, setMeState] = useState<'loading' | 'ok' | 'offline' | 'error'>('loading')
  const [meError, setMeError] = useState<string | null>(null)
  const [sessionsVersion, setSessionsVersion] = useState(0)
  const [message, setMessage] = useState('')
  const [vertical, setVertical] = useState(false)
  const tablist = useRef<HTMLDivElement>(null)
  const isCurrent = useStamp()

  const tabs: Tab[] = isAdmin ? ['profile', 'sessions', 'admin'] : ['profile', 'sessions']
  const offline = app.sync.status === 'offline' || meState === 'offline'

  const announce = useCallback((msg: string) => {
    // Re-set so the same text is announced twice in a row.
    setMessage('')
    requestAnimationFrame(() => setMessage(msg))
  }, [])

  const loadMe = useCallback(async () => {
    const s = stamp()
    setMeState((m) => (m === 'ok' ? m : 'loading'))
    try {
      await refreshMe()
      if (!isCurrent(s)) return
      setMeState('ok')
      setMeError(null)
    } catch (e) {
      if (!isCurrent(s)) return
      // A network failure keeps what we know; it never switches to local mode.
      setMeState(isNetworkError(e) ? 'offline' : 'error')
      setMeError(isNetworkError(e) ? 'Sin conexión' : accountFailure(e, 'No pudimos actualizar tu cuenta.'))
    }
  }, [isCurrent])

  const loadProviders = useCallback(async () => {
    const s = stamp()
    setProviders({ status: 'loading' })
    try {
      const value = await api.providers()
      if (isCurrent(s)) setProviders({ status: 'ok', value })
    } catch {
      if (isCurrent(s)) setProviders({ status: 'error' })
    }
  }, [isCurrent])

  useEffect(() => {
    void loadMe()
    void loadProviders()
  }, [loadMe, loadProviders])

  // Losing the admin role closes administrative actions and returns to Perfil.
  useEffect(() => {
    if (!isAdmin && tab === 'admin') {
      setTab('profile')
      setFocusTab('profile')
      announce('Ya no tienes permisos de administración')
    }
  }, [isAdmin, tab, announce])

  const onForbidden = useCallback(() => {
    void refreshMe().catch(() => undefined)
  }, [])

  // Stack the segments (and switch to vertical arrow keys) only when they cannot fit on one row.
  useLayoutEffect(() => {
    const el = tablist.current
    if (!el) return
    const measure = () => {
      const buttons = Array.from(el.children) as HTMLElement[]
      if (!buttons.length) return
      const top = buttons[0].offsetTop
      setVertical(buttons.some((b) => b.offsetTop > top + 4))
    }
    measure()
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [tabs.length])

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const i = tabs.indexOf(focusTab)
    const prev = vertical ? 'ArrowUp' : 'ArrowLeft'
    const nextKey = vertical ? 'ArrowDown' : 'ArrowRight'
    let next = -1
    if (e.key === nextKey) next = (i + 1) % tabs.length
    else if (e.key === prev) next = (i - 1 + tabs.length) % tabs.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = tabs.length - 1
    if (next < 0) return
    e.preventDefault()
    setFocusTab(tabs[next])
    e.currentTarget.querySelector<HTMLElement>(`#account-tab-${tabs[next]}`)?.focus()
  }

  if (!user) {
    return (
      <div className="cw-card account-loading" role="status">
        {meState === 'loading' ? (
          'Cargando cuenta…'
        ) : (
          <>
            <p>{meError ?? 'No pudimos cargar tu cuenta.'}</p>
            <button type="button" className="cw-button" data-tone="tonal" onClick={() => void loadMe()}>
              <Icon name="refresh" size={20} /> Reintentar
            </button>
          </>
        )}
      </div>
    )
  }

  return (
    <>
      <p className="sr-only" role="status" aria-live="polite">
        {message}
      </p>
      {(meState === 'offline' || meState === 'error') && (
        <div className="account-notice" data-tone={meState === 'offline' ? 'neutral' : 'error'}>
          <Icon name={meState === 'offline' ? 'cloud_off' : 'error'} size={24} />
          <div className="account-notice-copy">
            <p className="account-notice-title">{meState === 'offline' ? 'Sin conexión' : 'No pudimos actualizar tu cuenta'}</p>
            <p>{meState === 'offline' ? 'Mostramos lo último que sabemos. Las acciones de cuenta esperan a que vuelva la conexión.' : meError}</p>
          </div>
          <button type="button" className="cw-button btn-outline" onClick={() => void loadMe()}>
            <Icon name="refresh" size={20} /> Reintentar
          </button>
        </div>
      )}

      <div
        ref={tablist}
        className="cw-segments account-tabs"
        role="tablist"
        aria-label="Secciones de Mi cuenta"
        aria-orientation={vertical ? 'vertical' : 'horizontal'}
        data-stacked={vertical ? 'true' : undefined}
        onKeyDown={onKey}
      >
        {tabs.map((t) => {
          const selected = tab === t
          return (
            <button
              key={t}
              id={`account-tab-${t}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`account-panel-${t}`}
              tabIndex={selected ? 0 : -1}
              onFocus={() => setFocusTab(t)}
              onClick={() => {
                setTab(t)
                setFocusTab(t)
              }}
            >
              <Icon name={TABS[t].icon} size={20} filled={selected} />
              <span className="account-tab-long">{TABS[t].long}</span>
              <span className="account-tab-short" aria-hidden="true">
                {TABS[t].short}
              </span>
            </button>
          )
        })}
      </div>

      <section className="account-panel" role="tabpanel" id={`account-panel-${tab}`} aria-labelledby={`account-tab-${tab}`} tabIndex={-1}>
        {tab === 'profile' && (
          <ProfileTab
            user={user}
            providers={providers}
            offline={offline}
            announce={announce}
            onRetryProviders={() => void loadProviders()}
            onPasswordChanged={() => setSessionsVersion((v) => v + 1)}
          />
        )}
        {tab === 'sessions' && <SessionsTab offline={offline} version={sessionsVersion} announce={announce} onForbidden={onForbidden} />}
        {tab === 'admin' && isAdmin && <AdminTab me={user} offline={offline} announce={announce} onForbidden={onForbidden} />}
      </section>
    </>
  )
}
