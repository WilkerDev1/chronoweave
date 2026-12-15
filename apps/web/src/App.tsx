import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { auth, serverHost } from './lib/api'
import { useLookup } from './lib/lookup'
import { flushOutbox, getThemeMode, logout, pauseTimer, refreshAll, refreshMe, resumeTimer, setThemeMode, showSnack, takeGoogleReturn, useApp, useNow } from './lib/store'
import { elapsedMs } from './lib/timer'
import { fmtClock, relativeTime } from './lib/time'
import { swatchVar } from './lib/colors'
import { Icon } from './components/Icon'
import { Sheet } from './components/Sheet'
import { Snackbar } from './components/Snackbar'
import { EntryEditorHost } from './components/EntryEditor'
import { ErrorBoundary } from './components/ErrorBoundary'
import { AuthScreen } from './features/auth/AuthScreen'
import { WearPairDialog } from './features/auth/WearPair'
import { Deck } from './features/deck/Deck'
import { Calendar } from './features/calendar/Calendar'
import { Journal } from './features/journal/Journal'
import { Goals } from './features/goals/Goals'
import { Reports } from './features/reports/Reports'
import { Catalog } from './features/catalog/Catalog'
import { SettingsDialog, SYNC_HINT, SYNC_ICON, SYNC_TEXT, THEME_OPTIONS } from './features/settings/Settings'
import { ACCOUNT_TITLE_ID, AccountPage } from './features/account/AccountPage'
import { reportGoogleLinkError } from './features/account/ProfileTab'

type Route = 'deck' | 'calendar' | 'journal' | 'goals' | 'reports' | 'catalog' | 'catalog-quick' | 'account'
type NavRoute = Exclude<Route, 'catalog-quick'>

/** Short labels are shared by the navigation bar, the rail and the compact top app bar. */
const NAV: Array<{ id: NavRoute; hash: string; label: string; icon: string }> = [
  { id: 'deck', hash: '#/temporizadores', label: 'Timers', icon: 'timer' },
  { id: 'calendar', hash: '#/calendario', label: 'Agenda', icon: 'calendar_month' },
  { id: 'journal', hash: '#/bitacora', label: 'Bitácora', icon: 'menu_book' },
  { id: 'goals', hash: '#/objetivos', label: 'Metas', icon: 'flag' },
  { id: 'reports', hash: '#/reportes', label: 'Reportes', icon: 'insights' },
]

const SHORT_TITLE: Record<NavRoute, string> = {
  deck: 'Timers',
  calendar: 'Agenda',
  journal: 'Bitácora',
  goals: 'Metas',
  reports: 'Reportes',
  catalog: 'Proyectos',
  account: 'Mi cuenta',
}

/** Full names for document.title (hashes and page headings keep the long form). */
const FULL_TITLE: Record<NavRoute, string> = {
  deck: 'Temporizadores',
  calendar: 'Calendario',
  journal: 'Bitácora',
  goals: 'Objetivos',
  reports: 'Reportes',
  catalog: 'Proyectos',
  account: 'Mi cuenta',
}

const HASHES: Record<string, Route> = {
  '#/temporizadores': 'deck',
  '#/calendario': 'calendar',
  '#/bitacora': 'journal',
  '#/objetivos': 'goals',
  '#/reportes': 'reports',
  '#/proyectos': 'catalog',
  '#/proyectos/actividades': 'catalog-quick',
  '#/cuenta': 'account',
}

const DEFAULT_ROUTE: Record<string, Route> = { timer: 'deck', reports: 'reports', projects: 'catalog', goals: 'goals', journal: 'journal' }

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

function useRoute(defaultRoute: Route): [Route, (r: Route) => void] {
  const read = () => HASHES[location.hash] ?? defaultRoute
  const [route, setRoute] = useState<Route>(read)
  useEffect(() => {
    const onHash = () => setRoute(read())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultRoute])
  const go = (r: Route) => {
    const hash = Object.entries(HASHES).find(([, v]) => v === r)?.[0] ?? '#/temporizadores'
    if (location.hash !== hash) location.hash = hash
    setRoute(r)
  }
  return [route, go]
}

/** Outside-press and Escape dismissal for an anchored popover; Escape returns focus to the trigger. */
function usePopover(): { open: boolean; setOpen: (v: boolean | ((o: boolean) => boolean)) => void; root: RefObject<HTMLDivElement>; trigger: RefObject<HTMLButtonElement> } {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const onDoc = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return { open, setOpen, root, trigger }
}

/** Arrow / Home / End roving focus among menu items. */
function onMenuKey(e: ReactKeyboardEvent<HTMLDivElement>) {
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')).filter((el) => el.offsetParent !== null)
  if (!items.length) return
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

const MORE_LABEL = 'Más'

/**
 * How many bottom-bar destinations fit at their natural label width. The rest move into
 * the "Más" sheet. Measured from an invisible copy of the labels (independent of how many
 * are shown, so a result never feeds back into the next measurement) after fonts load and
 * whenever the bar or the text size changes. Returns NAV.length when everything fits or
 * the bar is not displayed (rail widths).
 */
function useBarFit(bar: RefObject<HTMLElement>, probe: RefObject<HTMLElement>): number {
  const [fit, setFit] = useState(NAV.length)
  useEffect(() => {
    const el = bar.current
    const pr = probe.current
    if (!el || !pr) return
    let frame = 0
    let alive = true
    const measure = () => {
      frame = 0
      const width = el.clientWidth
      if (!alive || width <= 0) return
      const labels = Array.from(pr.children) as HTMLElement[]
      const need = labels.map((l) => Math.max(64, Math.ceil(l.getBoundingClientRect().width) + 8))
      const moreNeed = need[NAV.length]
      let k = NAV.length
      for (; k > 1; k--) {
        const cols = k === NAV.length ? k : k + 1
        const widest = Math.max(...need.slice(0, k), k === NAV.length ? 0 : moreNeed)
        if (widest <= width / cols + 0.5) break
      }
      setFit((prev) => (prev === k ? prev : k))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    schedule()
    void document.fonts?.ready.then(schedule)
    document.fonts?.addEventListener?.('loadingdone', schedule)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    ro?.observe(el)
    ro?.observe(pr)
    return () => {
      alive = false
      cancelAnimationFrame(frame)
      ro?.disconnect()
      document.fonts?.removeEventListener?.('loadingdone', schedule)
    }
  }, [bar, probe])
  return fit
}

const INTERACTIVE = 'a[href], button, input, select, textarea, summary, [role="button"], [role="slider"], [role="tab"], [tabindex]:not([tabindex="-1"])'

/**
 * Phones: the page FAB never rests on top of a control. Whenever its floating spot
 * (bottom end, above bar and dock) would cover something interactive once scrolling has
 * settled, or the focused control sits there, the same button docks into the top app bar
 * as a 48 px action (label kept as its accessible name). It floats again when the spot is
 * clear, e.g. at the end of the page where main reserves its clearance. One CTA at a time.
 * The spot is measured with an invisible ghost that shares the FAB's resting geometry, so
 * the FAB's own state never feeds back into the decision.
 */
function useFabYield(main: RefObject<HTMLElement>, route: Route) {
  useEffect(() => {
    const root = main.current
    const host = root?.parentElement
    if (!root || !host) return
    const compact = matchMedia('(width < 600px)')
    const ghost = document.createElement('div')
    ghost.className = 'cw-fab-ghost'
    ghost.setAttribute('aria-hidden', 'true')
    host.appendChild(ghost)
    let frame = 0
    let settle: ReturnType<typeof setTimeout> | undefined
    let extended = 0

    // Any visible interactive control whose box (clipped to main) meets the FAB's spot.
    const covers = (fab: HTMLElement, r: DOMRect) => {
      const port = root.getBoundingClientRect()
      for (const el of root.querySelectorAll<HTMLElement>(INTERACTIVE)) {
        if (el === fab || fab.contains(el) || !el.offsetWidth) continue
        const b = el.getBoundingClientRect()
        const top = Math.max(b.top, port.top)
        const bottom = Math.min(b.bottom, port.bottom)
        if (b.right > r.left && b.left < r.right && bottom > r.top && top < r.bottom && getComputedStyle(el).visibility !== 'hidden') return true
      }
      return false
    }

    const evaluate = () => {
      frame = 0
      const fab = root.querySelector<HTMLElement>('.cw-fab')
      // Never move the FAB under the pointer or keyboard that is using it.
      if (!fab || document.querySelector('dialog[open]') || fab.contains(document.activeElement)) return
      if (!fab.dataset.yield) extended = fab.offsetWidth
      ghost.style.inlineSize = `${extended || 56}px`
      let dock = false
      if (compact.matches) {
        const r = ghost.getBoundingClientRect()
        const focused = document.activeElement
        const focusUnder =
          focused instanceof HTMLElement &&
          focused !== root &&
          root.contains(focused) &&
          (() => {
            const b = focused.getBoundingClientRect()
            return b.right > r.left && b.left < r.right && b.bottom > r.top && b.top < r.bottom
          })()
        dock = focusUnder || covers(fab, r)
      }
      if (dock) {
        // The slot is the space .topbar-actions reserves at its start while a FAB is docked.
        fab.dataset.yield = 'dock'
        const actions = document.querySelector('.topbar-actions')?.getBoundingClientRect()
        if (actions) {
          fab.style.setProperty('--fab-dock-top', `${Math.round(actions.top + (actions.height - 48) / 2)}px`)
          fab.style.setProperty('--fab-dock-end', `${Math.round(document.documentElement.clientWidth - actions.left - 52)}px`)
        }
      } else if (fab.dataset.yield) {
        delete fab.dataset.yield
      }
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(evaluate)
    }
    // Content scrolls under a floating FAB while moving; decide once it settles.
    const onScroll = () => {
      clearTimeout(settle)
      settle = setTimeout(schedule, 160)
    }
    schedule()
    void document.fonts?.ready.then(schedule)
    root.addEventListener('scroll', onScroll, { passive: true })
    root.addEventListener('focusin', schedule)
    window.addEventListener('resize', schedule)
    compact.addEventListener('change', schedule)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    ro?.observe(root)
    if (root.firstElementChild) ro?.observe(root.firstElementChild)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(settle)
      root.removeEventListener('scroll', onScroll)
      root.removeEventListener('focusin', schedule)
      window.removeEventListener('resize', schedule)
      compact.removeEventListener('change', schedule)
      ro?.disconnect()
      ghost.remove()
    }
  }, [main, route])
}

export function App() {
  const app = useApp()
  if (app.phase === 'boot')
    return (
      <div className="boot" role="status">
        <span className="brand-mark" aria-hidden="true">
          <Icon name="avg_pace" size={28} filled />
        </span>
        Cargando ChronoWeave…
      </div>
    )
  if (app.phase === 'auth')
    return (
      <>
        <AuthScreen />
        <Snackbar />
      </>
    )
  return <Shell />
}

function badgeText(n: number): string {
  return n > 99 ? '99+' : String(n)
}

function Shell() {
  const app = useApp()
  const [route, go] = useRoute(DEFAULT_ROUTE[app.settings.default_page] ?? 'deck')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [wearOpen, setWearOpen] = useState(false)
  const mainRef = useRef<HTMLElement>(null)
  const barRef = useRef<HTMLElement>(null)
  const probeRef = useRef<HTMLDivElement>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const navRoute: NavRoute = route === 'catalog-quick' ? 'catalog' : route
  const fit = useBarFit(barRef, probeRef)
  const barItems = NAV.slice(0, fit)
  const overflow = NAV.slice(fit)
  const moreCurrent = overflow.find((n) => n.id === navRoute)
  useFabYield(mainRef, route)
  const active = app.timers.length
  const dock = route !== 'deck' && active > 0
  const userId = app.user?.id
  const mustChange = app.user?.must_change_password === true

  /** Open Ajustes scrolled to the sync-server connection. */
  const openServerSettings = () => {
    setSettingsOpen(true)
    let tries = 0
    const attempt = () => {
      const el = document.getElementById('set-sync')
      if (el) {
        el.scrollIntoView({ block: 'start', behavior: 'auto' })
        el.focus({ preventScroll: true })
      } else if (++tries < 30) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
  }

  /** Mi cuenta: go to the route, start at the top and put focus on its title. */
  const openAccount = () => {
    navigate('account')
    let tries = 0
    const attempt = () => {
      const el = document.getElementById(ACCOUNT_TITLE_ID)
      if (el) el.focus({ preventScroll: true })
      else if (++tries < 30) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
  }

  // Back from linking Google (?google_linked=1 / ?google_error=…): the session is kept;
  // land on Mi cuenta, re-read the profile and report the result.
  useEffect(() => {
    const result = takeGoogleReturn()
    if (!result) return
    openAccount()
    if (result.linked) {
      void refreshMe()
        .catch(() => undefined)
        .then(() => showSnack('Cuenta de Google vinculada.'))
    } else reportGoogleLinkError(result.error)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A temporary password set by an administrator: point to Perfil y seguridad once per session.
  const mustChangeShown = useRef<string | null>(null)
  useEffect(() => {
    if (!mustChange || !userId || route === 'account' || mustChangeShown.current === userId) return
    mustChangeShown.current = userId
    showSnack('Estás usando una contraseña temporal. Elige una nueva.', { actionLabel: 'Cambiar', action: openAccount })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mustChange, userId, route])

  // main is the single scroll owner: every navigation starts at the top.
  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0, left: 0, behavior: 'auto' })
    if (window.scrollY) window.scrollTo(0, 0)
  }, [route])

  useEffect(() => {
    document.title = `${FULL_TITLE[navRoute]} · ChronoWeave`
  }, [navRoute])

  const navigate = (id: Route) => {
    if (id === route) mainRef.current?.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' })
    go(id)
  }

  /** Open Deck and focus the given timer card once it has rendered. */
  const openTimer = (id: string) => {
    navigate('deck')
    let tries = 0
    const attempt = () => {
      const el = document.getElementById(`timer-${id}`)
      if (el) {
        el.scrollIntoView({ block: 'nearest', behavior: 'auto' })
        el.focus({ preventScroll: true })
      } else if (++tries < 30) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
  }

  const navItem = (n: { id: NavRoute; hash: string; label: string; icon: string }) => {
    const current = navRoute === n.id
    const count = n.id === 'deck' ? active : 0
    return (
      <a
        key={n.id}
        className="nav-item"
        href={n.hash}
        aria-current={current ? 'page' : undefined}
        onClick={(e) => {
          e.preventDefault()
          navigate(n.id)
        }}
      >
        <span className="nav-indicator">
          <Icon name={n.icon} filled={current} />
          {count > 0 && (
            <span className="nav-badge cw-metric" aria-hidden="true">
              {badgeText(count)}
            </span>
          )}
        </span>
        <span className="nav-label">{n.label}</span>
        {count > 0 && <span className="sr-only">, {count === 1 ? '1 activo' : `${count} activos`}</span>}
      </a>
    )
  }

  return (
    <div className="shell" data-dock={dock ? 'true' : undefined}>
      <a className="skip-link" href="#main" onClick={(e) => (e.preventDefault(), mainRef.current?.focus())}>
        Saltar al contenido
      </a>
      <nav className="cw-rail shell-rail shell-nav" aria-label="Principal">
        <span className="rail-brand" aria-hidden="true">
          <Icon name="avg_pace" size={28} filled />
        </span>
        {NAV.map(navItem)}
        <span className="rail-spacer" aria-hidden="true" />
        {navItem({ id: 'catalog', hash: '#/proyectos', label: 'Proyectos', icon: 'folder' })}
      </nav>

      <div className="shell-body">
        <TopBar
          title={SHORT_TITLE[navRoute]}
          onSettings={() => setSettingsOpen(true)}
          onWear={() => setWearOpen(true)}
          onProjects={() => navigate('catalog')}
          onAccount={openAccount}
          accountCurrent={route === 'account'}
        />
        <main id="main" ref={mainRef} className="shell-main" tabIndex={-1}>
          <ErrorBoundary variant="section" resetKey={route} label="esta sección">
            {route === 'deck' && <Deck onManage={() => navigate('catalog-quick')} />}
            {route === 'calendar' && <Calendar />}
            {route === 'journal' && <Journal />}
            {route === 'goals' && <Goals />}
            {route === 'reports' && <Reports />}
            {(route === 'catalog' || route === 'catalog-quick') && <Catalog initialTab={route === 'catalog-quick' ? 'quick_activities' : undefined} />}
            {route === 'account' && <AccountPage onConnectServer={openServerSettings} />}
          </ErrorBoundary>
        </main>
        {dock && <LiveDock onOpen={openTimer} />}
        <nav
          ref={barRef}
          className="cw-bar shell-bar shell-nav"
          aria-label="Principal"
          data-overflow={overflow.length ? 'true' : undefined}
          style={overflow.length ? { gridTemplateColumns: `repeat(${barItems.length + 1}, minmax(0, 1fr))` } : undefined}
        >
          {barItems.map(navItem)}
          {overflow.length > 0 && (
            <button
              type="button"
              className="nav-item nav-more"
              data-current={moreCurrent ? 'true' : undefined}
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen(true)}
            >
              <span className="nav-indicator">
                <Icon name="more_horiz" filled={!!moreCurrent} />
              </span>
              <span className="nav-label">{MORE_LABEL}</span>
              {moreCurrent && <span className="sr-only">, sección actual: {moreCurrent.label}</span>}
            </button>
          )}
          {/* Invisible copy of every label (plus Más) at the bar's type: the fit measurement. */}
          <div ref={probeRef} className="nav-probe" aria-hidden="true">
            {NAV.map((n) => (
              <span key={n.id} className="nav-label">
                {n.label}
              </span>
            ))}
            <span className="nav-label">{MORE_LABEL}</span>
          </div>
        </nav>
      </div>

      <Sheet open={moreOpen && overflow.length > 0} onClose={() => setMoreOpen(false)} title="Más secciones" className="nav-more-sheet">
        <nav aria-label="Más secciones">
          <ul className="nav-more-list">
            {overflow.map((n) => (
              <li key={n.id}>
                <a
                  href={n.hash}
                  aria-current={navRoute === n.id ? 'page' : undefined}
                  onClick={(e) => {
                    e.preventDefault()
                    setMoreOpen(false)
                    navigate(n.id)
                  }}
                >
                  <Icon name={n.icon} filled={navRoute === n.id} />
                  <span>{n.label}</span>
                  {navRoute === n.id && <Icon name="check" size={20} className="nav-more-check" />}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </Sheet>
      <EntryEditorHost />
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <WearPairDialog open={wearOpen} onClose={() => setWearOpen(false)} onOpenSettings={() => setSettingsOpen(true)} />
      <Snackbar />
    </div>
  )
}

function TopBar({
  title,
  onSettings,
  onWear,
  onProjects,
  onAccount,
  accountCurrent,
}: {
  title: string
  onSettings: () => void
  onWear: () => void
  onProjects: () => void
  onAccount: () => void
  accountCurrent: boolean
}) {
  const app = useApp()
  return (
    <header className="topbar">
      <div className="topbar-title">
        {/* Compact title mirrors the page's own h1, which stays the single accessible heading. */}
        <span className="topbar-route" aria-hidden="true">
          {title}
        </span>
        <span className="topbar-brand">ChronoWeave</span>
        <span className="topbar-ws">{app.settings.workspace_name}</span>
      </div>
      <div className="topbar-actions">
        <SyncStatus onSettings={onSettings} />
        <button type="button" className="icon-btn topbar-wear" onClick={onWear} aria-label="Vincular reloj Wear OS" title="Vincular reloj Wear OS">
          <Icon name="watch" />
        </button>
        <AccountMenu onSettings={onSettings} onProjects={onProjects} onWear={onWear} onAccount={onAccount} accountCurrent={accountCurrent} />
      </div>
    </header>
  )
}

function syncSummary(s: ReturnType<typeof useApp>['sync']): string {
  if (s.status === 'offline' && s.pending) return `Sin conexión · ${s.pending} pendientes`
  if (s.status === 'synced') return `Sincronizado ${relativeTime(s.lastSyncAt)}`
  return SYNC_TEXT[s.status]
}

function SyncStatus({ onSettings }: { onSettings: () => void }) {
  const { sync: s } = useApp()
  const { open, setOpen, root, trigger } = usePopover()
  const remote = auth.mode === 'remote'
  const summary = syncSummary(s)
  return (
    <div className="popover-anchor" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="sync-btn"
        data-status={s.status}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="sync-detail"
        aria-label={`Sincronización: ${summary}. Ver detalle`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="sync-glyph">
          <Icon name={SYNC_ICON[s.status] ?? 'sync'} size={22} className={s.status === 'syncing' ? 'spin' : undefined} />
          <span className="sync-dot" aria-hidden="true" />
        </span>
        <span className="sync-text">{summary}</span>
      </button>
      {open && (
        <div className="popover sync-detail" id="sync-detail" role="dialog" aria-labelledby="sync-detail-title">
          <p className="sync-detail-head" data-status={s.status}>
            <Icon name={SYNC_ICON[s.status] ?? 'sync'} size={20} filled />
            <strong id="sync-detail-title">{SYNC_TEXT[s.status]}</strong>
          </p>
          <p className="muted small">{SYNC_HINT[s.status]}</p>
          <dl className="kv">
            <dt>Servidor</dt>
            <dd>{remote ? serverHost() : 'Solo este dispositivo'}</dd>
            {remote && (
              <>
                <dt>Última sincronización</dt>
                <dd>{relativeTime(s.lastSyncAt)}</dd>
                <dt>Pendientes</dt>
                <dd className="cw-metric">{s.pending}</dd>
              </>
            )}
          </dl>
          <div className="popover-actions">
            {remote ? (
              <button
                type="button"
                className="cw-button"
                data-tone="tonal"
                disabled={s.status === 'syncing'}
                onClick={() => void flushOutbox().then(refreshAll)}
              >
                <Icon name="sync" size={20} /> Reintentar
              </button>
            ) : (
              <button
                type="button"
                className="cw-button"
                data-tone="tonal"
                onClick={() => {
                  setOpen(false)
                  onSettings()
                }}
              >
                <Icon name="settings" size={20} /> Abrir ajustes
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function AccountMenu({
  onSettings,
  onProjects,
  onWear,
  onAccount,
  accountCurrent,
}: {
  onSettings: () => void
  onProjects: () => void
  onWear: () => void
  onAccount: () => void
  accountCurrent: boolean
}) {
  const { user } = useApp()
  const { open, setOpen, root, trigger } = usePopover()
  const menuRef = useRef<HTMLDivElement>(null)
  const mode = getThemeMode()
  const themeOpt = THEME_OPTIONS.find((t) => t.id === mode) ?? THEME_OPTIONS[0]
  const nextTheme = THEME_OPTIONS[(THEME_OPTIONS.indexOf(themeOpt) + 1) % THEME_OPTIONS.length]

  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [open])

  const initials = (user?.display_name || user?.email || '?')
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase()

  const pick = (fn: () => void) => () => {
    setOpen(false)
    trigger.current?.focus()
    fn()
  }

  return (
    <div className="account popover-anchor" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="avatar-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="account-menu"
        onClick={() => setOpen((o) => !o)}
        aria-label="Cuenta"
      >
        <span className="avatar">{user?.avatar_url ? <img src={user.avatar_url} alt="" /> : initials}</span>
      </button>
      {open && (
        <div className="menu popover" id="account-menu" role="menu" aria-label="Cuenta" ref={menuRef} onKeyDown={onMenuKey}>
          <div className="menu-head" role="presentation">
            <strong>{user?.display_name ?? 'Cuenta'}</strong>
            <span className="muted small">{auth.mode === 'local' ? 'Solo este dispositivo' : user?.email}</span>
          </div>
          <button
            type="button"
            role="menuitem"
            className="menu-item--account"
            aria-current={accountCurrent ? 'page' : undefined}
            onClick={() => {
              setOpen(false)
              onAccount()
            }}
          >
            <Icon name="manage_accounts" size={20} filled={accountCurrent} /> Mi cuenta
            {user?.is_admin && auth.mode === 'remote' && (
              <span className="menu-trailing" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Icon name="shield" size={16} filled /> Admin
              </span>
            )}
          </button>
          <button type="button" role="menuitem" onClick={pick(onProjects)}>
            <Icon name="folder" size={20} /> Proyectos
          </button>
          <button type="button" role="menuitem" className="menu-item--compact" onClick={pick(onWear)}>
            <Icon name="watch" size={20} /> Vincular reloj
          </button>
          <button type="button" role="menuitem" onClick={pick(onSettings)}>
            <Icon name="settings" size={20} /> Ajustes
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => setThemeMode(nextTheme.id)}
            aria-label={`Tema: ${themeOpt.label}. Cambiar a ${nextTheme.label}`}
          >
            <Icon name={themeOpt.icon} size={20} /> Tema
            <span className="menu-trailing">{themeOpt.label}</span>
          </button>
          <div className="menu-sep" role="separator" />
          <button type="button" role="menuitem" onClick={pick(() => void logout())}>
            <Icon name="logout" size={20} /> {auth.mode === 'local' ? 'Salir del modo local' : 'Salir'}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * Floating live dock (compact widths, outside Deck). Shows the earliest-started
 * timer in stable order; the body opens Deck focused on that card, the trailing
 * button pauses or resumes that same ID. Unmounted entirely when nothing runs.
 */
function LiveDock({ onOpen }: { onOpen: (id: string) => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const now = useNow(1000, app.timers.length > 0)
  if (!app.timers.length) return null
  const first = [...app.timers].sort(
    (a, b) =>
      Number(b.state === 'running') - Number(a.state === 'running') ||
      a.start_time.localeCompare(b.start_time) ||
      a.id.localeCompare(b.id),
  )[0]
  const running = first.state === 'running'
  const name = first.description || lk.projectName(first.project_id)
  const more = app.timers.length - 1
  return (
    <div className="live-dock" data-state={first.state} role="region" aria-label="Temporizador activo">
      <span className="live-dock-stripe" style={{ background: swatchVar(lk.swatch(first.project_id)) }} aria-hidden="true" />
      <button type="button" className="live-dock-main" onClick={() => onOpen(first.id)} aria-label={`${name}, ${running ? 'en marcha' : 'en pausa'}${more ? `, y ${more} más` : ''}. Abrir en Timers`}>
        {running ? <span className="live-dot" aria-hidden="true" /> : <span className="pause-bars" aria-hidden="true" />}
        <span className="live-dock-name">{name}</span>
        {more > 0 && <span className="live-dock-more cw-metric">+{badgeText(more)}</span>}
        <span className="cw-timer live-dock-clock" aria-hidden="true">
          {fmtClock(elapsedMs(first, now))}
        </span>
      </button>
      <button
        type="button"
        className="icon-btn live-dock-toggle"
        aria-label={running ? `Pausar ${name}` : `Reanudar ${name}`}
        onClick={() => void (running ? pauseTimer(first.id) : resumeTimer(first.id))}
      >
        <Icon name={running ? 'pause' : 'play_arrow'} filled />
      </button>
    </div>
  )
}
