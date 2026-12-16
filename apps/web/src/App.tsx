import LegalPage, { readLegalRoute } from './features/legal/LegalPage'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import './styles/personalization.css'
import './styles/wave5-front-a.css'
import { api, auth, isTauri, serverHost } from './lib/api'
import { isWearBridgeAvailable, listConnectedWatches, pushWearPairConfig } from './lib/wearBridge'
import { getWatchStatus, refreshWatch, useWatchStatus } from './lib/watch'
import { useLookup } from './lib/lookup'
import { flushBeforeSignOut, flushOutbox, getState, type AppState, getThemeMode, logout, pauseTimer, pendingChanges, refreshAll, refreshMe, resumeTimer, setThemeMode, showSnack, takeGoogleReturn, useApp, useNow } from './lib/store'
import { storage } from './lib/storage'
import { clearNavIntents } from './lib/navigation'
import { onSignOut as onStoreSignOut } from './lib/store'
import { applyAppearance, loadCachedAppearance, saveCachedAppearance } from './lib/theme'
import { elapsedMs } from './lib/timer'
import { haptic } from './lib/haptics'
import { fmtClock, fmtTime, relativeTime } from './lib/time'
import { swatchVar } from './lib/colors'
import { Icon } from './components/Icon'
import { Sheet } from './components/Sheet'
import { Snackbar } from './components/Snackbar'
import { ConfirmDialogHost } from './components/ConfirmDialog'
import { EntryEditorHost, openEditor } from './components/EntryEditor'
import { CommandPalette, type PaletteCommand } from './components/CommandPalette'
import { ActivityMark, markFor } from './components/ActivityMark'
import { ErrorBoundary } from './components/ErrorBoundary'
import { AuthScreen, finishSupabaseLogin, supabaseFailure, type SupabaseCallbackView } from './features/auth/AuthScreen'
import { clearPending, exchangePkceCode, extractOAuthCallback, hasPending, MSG as SB_MSG, stripCallbackParams, takePending, type OAuthCallback } from './lib/supabaseAuth'
import { WearPairDialog, type WearView } from './features/auth/WearPair'
import { Deck, storedDeckTab, type DeckTab } from './features/deck/Deck'
import { ExpressBar } from './features/deck/ExpressBar'
import { ActiveTimerSheetHost } from './features/deck/ActiveTimerSheet'
import { PomodoroWatcher } from './features/deck/Pomodoro'
import { useCompact, useMedia } from './features/deck/useMedia'
import { DESKTOP_QUERY, DesktopTimerBar, focusDesktopTimerBar } from './components/DesktopTimerBar'
import { Calendar } from './features/calendar/Calendar'
import { Journal } from './features/journal/Journal'
import { Goals } from './features/goals/Goals'
import { Reports } from './features/reports/Reports'
import { Catalog } from './features/catalog/Catalog'
import { SettingsDialog, SYNC_HINT, SYNC_ICON, SYNC_TEXT, THEME_OPTIONS } from './features/settings/Settings'
import { ACCOUNT_TITLE_ID, AccountPage, requestAccountTab } from './features/account/AccountPage'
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

/** Desktop sidebar (≥960 px): the same destinations grouped by intent, plus Ajustes. */
type SideItem = { id: NavRoute | 'settings'; label: string; icon: string; hash?: string }
const SIDE_GROUPS: Array<{ id: string; label: string; items: SideItem[] }> = [
  {
    id: 'registro',
    label: 'Registro',
    items: [
      { id: 'deck', label: 'Timers', icon: 'timer', hash: '#/temporizadores' },
      { id: 'calendar', label: 'Agenda', icon: 'calendar_month', hash: '#/calendario' },
      { id: 'journal', label: 'Bitácora', icon: 'menu_book', hash: '#/bitacora' },
    ],
  },
  {
    id: 'analisis',
    label: 'Análisis',
    items: [
      { id: 'reports', label: 'Reportes', icon: 'insights', hash: '#/reportes' },
      { id: 'goals', label: 'Metas', icon: 'flag', hash: '#/objetivos' },
    ],
  },
  {
    id: 'gestion',
    label: 'Gestión',
    items: [
      { id: 'catalog', label: 'Catálogo', icon: 'folder', hash: '#/proyectos' },
      { id: 'settings', label: 'Ajustes', icon: 'settings' },
      { id: 'account', label: 'Cuenta', icon: 'manage_accounts', hash: '#/cuenta' },
    ],
  },
]

/** storage.getUi key of the desktop sidebar choice ('expanded' | 'collapsed'); absent = by width. */
const SIDE_PREF = 'desktop.sidebar'
type SidePref = 'expanded' | 'collapsed'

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

/** Appearance cache key: the signed-in user's id, or `local` for device-only mode. */
export function appearanceKey(userId?: string | null): string {
  if (auth.mode === 'local') return 'local'
  return userId ?? auth.session?.user?.id ?? ''
}

// A browser may still carry the old device-only preference. Leave its data intact,
// but don't let boot() resume the local backend outside a native shell.
if (!isTauri() && auth.mode === 'local') auth.setMode(null)

// Before the first render: this account's last accent and density (no flash of Copper on reload).
// The mode stays the device's own choice; the server copy reconciles once settings load.
try {
  const cached = loadCachedAppearance(appearanceKey())
  if (cached) applyAppearance({ themeMode: getThemeMode(), accentPreset: cached.accentPreset, customAccentHex: cached.customAccentHex, density: cached.density })
} catch {
  /* never block startup on a cosmetic cache */
}

// ---------------------------------------------------------------------------
// Supabase sign-in callbacks
// ---------------------------------------------------------------------------
// Captured at module load, before boot() reads the fragment: a Supabase return
// (`?code=`, `#access_token=…&expires_at=…`, `error_description`) must never reach the
// sync server's own Google handler. The Android shell delivers `chronoweave://auth/callback?…`
// as a `cw-oauth-callback` event (and `window.__cwPendingOAuthUrl` if the page was not ready).

declare global {
  interface Window {
    __cwPendingOAuthUrl?: string | null
    __cwOAuthReady?: boolean
  }
}

const CALLBACK_EXPIRED = 'El acceso caducó o empezó en otro dispositivo. Vuelve a intentarlo desde aquí.'
let queuedCallback: OAuthCallback | null = null
const seenCallbacks = new Set<string>()
const callbackSubs = new Set<() => void>()

function queueCallback(cb: OAuthCallback | null) {
  if (!cb) return
  const key = cb.kind === 'code' ? `c:${cb.code}` : cb.kind === 'token' ? `t:${cb.accessToken.slice(-32)}` : ''
  if (key) {
    if (seenCallbacks.has(key)) return
    seenCallbacks.add(key)
  }
  queuedCallback = cb
  callbackSubs.forEach((f) => f())
}

function takeNativeCallback() {
  const url = window.__cwPendingOAuthUrl
  if (typeof url !== 'string' || !url) return
  window.__cwPendingOAuthUrl = null
  queueCallback(extractOAuthCallback(url))
}

try {
  const cb = extractOAuthCallback(location.href, { acceptCode: hasPending() })
  if (cb) {
    const clean = stripCallbackParams(location.href)
    history.replaceState(history.state, '', isTauri() ? clean : clean.split('#')[0] + '#/entrar')
    queueCallback(cb)
  } else if (!isTauri()) {
    const fragment = new URLSearchParams(location.hash.replace(/^#\/?/, ''))
    // boot() owns complete server token pairs. An expired link or a bare
    // error must still land on sign-in after the sensitive URL is cleared.
    if (fragment.has('error') || new URLSearchParams(location.search).has('code') ||
        (fragment.has('access_token') && !fragment.get('refresh_token'))) {
      history.replaceState(history.state, '', stripCallbackParams(location.href).split('#')[0] + '#/entrar')
      queueCallback({ kind: 'error', message: fragment.has('error') ? SB_MSG.generic : CALLBACK_EXPIRED })
    }
  }
  window.addEventListener('cw-oauth-callback', (e) => {
    const url = (e as CustomEvent<unknown>).detail
    if (typeof url !== 'string') return
    window.__cwPendingOAuthUrl = null
    queueCallback(extractOAuthCallback(url))
  })
  takeNativeCallback()
  window.__cwOAuthReady = true
} catch {
  /* never block startup on a sign-in callback */
}

/** Runs one Supabase callback: PKCE code or implicit token → ChronoWeave session; recovery → new-password form. */
async function processCallback(cb: OAuthCallback): Promise<SupabaseCallbackView> {
  if (cb.kind === 'error') {
    clearPending()
    return { status: 'error', message: cb.message }
  }
  const pending = takePending()
  try {
    if (pending) storage.setServerUrl(pending.serverUrl)
    if (cb.kind === 'code') {
      if (!pending) return { status: 'error', message: CALLBACK_EXPIRED }
      const { access_token } = await exchangePkceCode(pending.supabase, cb.code, pending.verifier)
      await finishSupabaseLogin(access_token)
      return { status: 'idle' }
    }
    if (cb.type === 'recovery') {
      const cfg = pending?.supabase ?? (await api.providers()).supabase
      if (!cfg) return { status: 'error', message: SB_MSG.generic }
      return { status: 'recovery', cfg: { url: cfg.url, anon_key: cfg.anon_key }, accessToken: cb.accessToken }
    }
    await finishSupabaseLogin(cb.accessToken)
    return { status: 'idle' }
  } catch (e) {
    return { status: 'error', message: supabaseFailure(e) }
  }
}

/** Waits for boot to settle, then completes a queued callback on the sign-in screen. */
function useSupabaseCallback(phase: AppState['phase']): [SupabaseCallbackView, () => void] {
  const [view, setView] = useState<SupabaseCallbackView>(() => (queuedCallback ? { status: 'working' } : { status: 'idle' }))
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const bump = () => setTick((t) => t + 1)
    callbackSubs.add(bump)
    takeNativeCallback()
    return () => {
      callbackSubs.delete(bump)
    }
  }, [])
  useEffect(() => {
    if (phase === 'boot' || !queuedCallback) return
    const cb = queuedCallback
    queuedCallback = null
    if (phase !== 'auth') {
      // Already signed in: nothing to complete.
      clearPending()
      setView({ status: 'idle' })
      return
    }
    setView({ status: 'working' })
    void processCallback(cb).then(setView)
  }, [phase, tick])
  return [view, () => setView({ status: 'idle' })]
}

/**
 * Keeps `<html>` in step with the account's saved appearance (mode, accent, density), follows
 * the system scheme when the mode is Sistema, and refreshes the per-account cache.
 */
function useAppearanceSync() {
  const app = useApp()
  const mode = getThemeMode()
  const { accent_preset, custom_accent_hex, density } = app.settings
  const key = appearanceKey(app.user?.id)
  useEffect(() => {
    const input = { themeMode: mode, accentPreset: accent_preset ?? null, customAccentHex: custom_accent_hex ?? null, density: density ?? null }
    const apply = () => applyAppearance(input)
    apply()
    saveCachedAppearance(key, { themeMode: mode, accentPreset: accent_preset ?? undefined, customAccentHex: custom_accent_hex ?? null, density: density ?? undefined })
    let mql: MediaQueryList | null = null
    try {
      mql = matchMedia('(prefers-color-scheme: dark)')
      mql.addEventListener('change', apply)
    } catch {
      mql = null
    }
    return () => mql?.removeEventListener('change', apply)
  }, [mode, accent_preset, custom_accent_hex, density, key])
}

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

const DocsPage = lazy(() => import('./features/docs/DocsPage'))

// A pending «ver en…» / «iniciar meta» intent never survives into another account.
onStoreSignOut(clearNavIntents)

function readDocsRoute() {
  return /^#\/(docs|documentacion)(?:\/|$)/.test(location.hash) ? location.hash : ''
}

export function App() {
  const [legal, setLegal] = useState(readLegalRoute)
  const [docs, setDocs] = useState(readDocsRoute)
  useEffect(() => {
    const navigate = () => {
      setLegal(readLegalRoute())
      setDocs(readDocsRoute())
    }
    window.addEventListener('popstate', navigate)
    window.addEventListener('hashchange', navigate)
    return () => {
      window.removeEventListener('popstate', navigate)
      window.removeEventListener('hashchange', navigate)
    }
  }, [])
  const app = useApp()
  const [callback, dismissCallback] = useSupabaseCallback(app.phase)
  // Signed out: back to the default look (each account brings its own on sign-in).
  useEffect(() => {
    if (app.phase === 'auth') applyAppearance({ themeMode: getThemeMode() })
  }, [app.phase])
  if (legal) return <LegalPage page={legal} signedIn={app.phase === 'ready'} />
  if (app.phase === 'boot')
    return (
      <div className="boot" role="status">
        <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={56} height={56} draggable={false} aria-hidden="true" />
        Cargando ChronoWeave…
      </div>
    )
  if (docs)
    return (
      <Suspense fallback={<main className="boot" role="status">Cargando documentación…</main>}>
        <DocsPage hash={docs} signedIn={app.phase === 'ready'} />
      </Suspense>
    )
  if (app.phase === 'auth')
    return (
      <>
        <AuthScreen callback={callback} onCallbackDone={dismissCallback} />
        <Snackbar />
        <ConfirmDialogHost />
      </>
    )
  return <Shell />
}

function badgeText(n: number): string {
  return n > 99 ? '99+' : String(n)
}

function Shell() {
  const app = useApp()
  useAppearanceSync()
  const [route, go] = useRoute(DEFAULT_ROUTE[app.settings.default_page] ?? 'deck')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [wearView, setWearView] = useState<WearView | null>(null)
  // Keeps the last view while the sheet closes.
  const lastWearView = useRef<WearView>('pair')
  if (wearView) lastWearView.current = wearView
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [signOutAsk, setSignOutAsk] = useState(false)
  /** Changes that still failed to reach the server when «Salir» was asked (they would be lost). */
  const [signOutPending, setSignOutPending] = useState(0)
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
  const compact = useCompact()
  // ≥960 px: grouped sidebar + command timer bar. Below, the DOM stays exactly as before.
  const desktop = useMedia(DESKTOP_QUERY)
  const wide = useMedia('(min-width: 1200px)')
  const [sidePref, setSidePref] = useState<SidePref | null>(() => {
    const v = storage.getUi<string | null>(SIDE_PREF, null)
    return v === 'expanded' || v === 'collapsed' ? v : null
  })
  const sideExpanded = sidePref ? sidePref === 'expanded' : wide
  const toggleSide = () => {
    const next: SidePref = sideExpanded ? 'collapsed' : 'expanded'
    setSidePref(next)
    storage.setUi(SIDE_PREF, next)
  }
  const active = app.timers.length
  // Phones, Timers and Agenda: one Express bar replaces the FAB and the live dock.
  const expressRoute = route === 'deck' || route === 'calendar'
  // Pomodoro has its own primary action: the bar's ▶ would compete with it.
  const [deckTab, setDeckTab] = useState<DeckTab>(storedDeckTab)
  const express = compact && expressRoute && !(route === 'deck' && deckTab === 'pomodoro')
  // The desktop timer bar already shows the active timers: no live dock there.
  const dock = !desktop && !expressRoute && active > 0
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

  /**
   * «Salir»: first try to send the changes still queued offline. If some cannot be
   * synced, or timers are running (they keep counting on the server), ask first.
   */
  const signingOut = useRef(false)
  const requestSignOut = async () => {
    if (signingOut.current) return
    signingOut.current = true
    try {
      let pending = 0
      if (pendingChanges() > 0) {
        showSnack('Sincronizando los cambios pendientes antes de salir…')
        pending = await flushBeforeSignOut()
      }
      setSignOutPending(pending)
      if (pending > 0 || getState().timers.length > 0) {
        haptic.warning()
        setSignOutAsk(true)
      } else void logout()
    } finally {
      signingOut.current = false
    }
  }
  useEffect(() => {
    const onAsk = () => void requestSignOut()
    window.addEventListener('cw-request-signout', onAsk)
    return () => window.removeEventListener('cw-request-signout', onAsk)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Watch status: on entry and whenever the app comes back to the foreground. The store
  // throttles the requests.
  useEffect(() => {
    void refreshWatch()
    const vis = () => document.visibilityState === 'visible' && void refreshWatch()
    document.addEventListener('visibilitychange', vis)
    return () => document.removeEventListener('visibilitychange', vis)
  }, [userId])

  /** Mi cuenta › Dispositivos, where watch sessions are revoked. */
  const openDevices = () => {
    setWearView(null)
    requestAccountTab('sessions')
    openAccount()
  }

  /** Top bar: the status of a linked watch, or the pairing steps when there is none. */
  const openWear = async () => {
    // First seconds after start: wait briefly for the answer rather than offering to pair again.
    if (!getWatchStatus().known) await Promise.race([refreshWatch(), new Promise((r) => setTimeout(r, 1200))])
    if (auth.mode === 'remote' && getWatchStatus().linked) {
      haptic.light()
      setWearView('status')
    } else await pairWatch()
  }

  /** «Vincular reloj»: on Android, first try to hand the code to a nearby watch over Bluetooth. */
  const pairWatch = async () => {
    const result = await pushWearPairOverBluetooth()
    if (result === 'reached') {
      haptic.confirm()
      // A snackbar would sit behind an open dialog: say it in the watch sheet instead.
      if (document.querySelector('dialog[open]')) {
        setWearView('sent')
        return
      }
      // No «show code» action: a new code would invalidate the one the watch just received.
      showSnack('Código enviado al reloj cercano. Termina la vinculación en el reloj.')
      return
    }
    setWearView('pair')
  }

  // Ctrl/Cmd+K: command palette. Ignores IME composition and respects the shortcuts setting.
  const shortcuts = app.settings.keyboard_shortcuts
  useEffect(() => {
    if (!shortcuts) return
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k') return
      // Another modal owns the keyboard (editor, sheet, dialog): leave it alone.
      if (!paletteOpen && document.querySelector('dialog[open]:not(.cw-palette)')) return
      e.preventDefault()
      setPaletteOpen((o) => !o)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shortcuts, paletteOpen])

  /** Retries until the element renders (route changes mount lazily). */
  const whenReady = (selector: string, fn: (el: HTMLElement) => void) => {
    let tries = 0
    const attempt = () => {
      const el = document.querySelector<HTMLElement>(selector)
      if (el) fn(el)
      else if (++tries < 30) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
  }

  const showPomodoro = (start: boolean) => {
    storage.setUi('deck.tab', 'pomodoro')
    navigate('deck')
    window.dispatchEvent(new Event('cw-deck-show-pomodoro'))
    whenReady('.cw-pomo__primary', (el) => {
      el.focus({ preventScroll: true })
      if (start && el instanceof HTMLButtonElement && !el.disabled) el.click()
    })
  }

  const startNewTimer = () => {
    // Desktop: the command bar is on every route; open a fresh draft there.
    if (desktop) {
      focusDesktopTimerBar()
      return
    }
    navigate('deck')
    window.dispatchEvent(new Event('cw-deck-show-list'))
    if (compact) {
      // The bar mounts only once the Lista tab shows; its listener attaches right after paint.
      whenReady('.cw-express', () => setTimeout(() => window.dispatchEvent(new Event('cw-express-compose')), 0))
      return
    }
    whenReady('#quickstart-inline .quickstart-desc input', (el) => {
      el.scrollIntoView({ block: 'nearest' })
      el.focus()
    })
  }

  const themeMode = getThemeMode()
  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const cur = THEME_OPTIONS.find((t) => t.id === themeMode) ?? THEME_OPTIONS[0]
    const next = THEME_OPTIONS[(THEME_OPTIONS.indexOf(cur) + 1) % THEME_OPTIONS.length]
    const goTo = (id: string, label: string, icon: string, run: () => void, keywords = ''): PaletteCommand => ({ id: `go-${id}`, group: 'Ir a', label, icon, run, keywords })
    return [
      { id: 'act-start', group: 'Acciones', label: 'Iniciar temporizador', icon: 'play_arrow', keywords: 'nuevo empezar timer', run: startNewTimer },
      { id: 'act-pomodoro', group: 'Acciones', label: 'Iniciar Pomodoro', icon: 'avg_pace', keywords: 'enfoque focus', run: () => showPomodoro(true) },
      {
        id: 'act-theme',
        group: 'Acciones',
        label: 'Cambiar tema',
        hint: `${cur.label} → ${next.label}`,
        icon: next.icon,
        keywords: 'oscuro claro sistema apariencia',
        run: () => setThemeMode(next.id),
      },
      goTo('deck', 'Timers', 'timer', () => navigate('deck'), 'temporizadores lista'),
      goTo('pomodoro', 'Pomodoro', 'avg_pace', () => showPomodoro(false), 'enfoque'),
      goTo('calendar', 'Agenda', 'calendar_month', () => navigate('calendar'), 'calendario'),
      goTo('journal', 'Bitácora', 'menu_book', () => navigate('journal'), 'diario registros'),
      goTo('goals', 'Metas', 'flag', () => navigate('goals'), 'objetivos'),
      goTo('reports', 'Reportes', 'insights', () => navigate('reports'), 'informes'),
      goTo('catalog', 'Catálogo', 'folder', () => navigate('catalog'), 'proyectos etiquetas tareas clientes'),
      goTo('settings', 'Ajustes', 'settings', () => setSettingsOpen(true), 'preferencias apariencia'),
      goTo('account', 'Cuenta', 'manage_accounts', () => openAccount(), 'perfil sesiones dispositivos'),
    ]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [themeMode, compact, desktop, route])

  /** «+N» in the Express bar: Timers › Lista, scrolled to the active timers. */
  const showAllTimers = () => {
    if (route !== 'deck') navigate('deck')
    window.dispatchEvent(new Event('cw-deck-show-list'))
    let tries = 0
    const attempt = () => {
      const el = document.getElementById('active-title')
      if (el) {
        el.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' })
        const first = document.querySelector<HTMLElement>('.cw-trow, .timer-card')
        first?.focus({ preventScroll: true })
      } else if (++tries < 30) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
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
    <div
      className="shell"
      data-dock={dock ? 'true' : undefined}
      data-desktop={desktop ? 'true' : undefined}
      data-side={desktop ? (sideExpanded ? 'expanded' : 'collapsed') : undefined}
    >
      <a className="skip-link" href="#main" onClick={(e) => (e.preventDefault(), mainRef.current?.focus())}>
        Saltar al contenido
      </a>
      {desktop ? (
        <SideNav
          expanded={sideExpanded}
          onToggle={toggleSide}
          navRoute={navRoute}
          active={active}
          onNavigate={navigate}
          settingsOpen={settingsOpen}
          onSettings={() => setSettingsOpen(true)}
          onWear={() => void openWear()}
          onProjects={() => navigate('catalog')}
          onSignOut={requestSignOut}
          onAccount={openAccount}
        />
      ) : (
        <nav className="cw-rail shell-rail shell-nav" aria-label="Principal">
          <span className="rail-brand" aria-hidden="true">
            <Icon name="avg_pace" size={28} filled />
          </span>
          {NAV.map(navItem)}
          <span className="rail-spacer" aria-hidden="true" />
          {navItem({ id: 'catalog', hash: '#/proyectos', label: 'Proyectos', icon: 'folder' })}
        </nav>
      )}

      <div className="shell-body">
        {desktop ? (
          <DesktopTimerBar onPomodoro={showPomodoro} />
        ) : (
          <TopBar
            title={SHORT_TITLE[navRoute]}
            onSettings={() => setSettingsOpen(true)}
            onWear={() => void openWear()}
            onProjects={() => navigate('catalog')}
            onSignOut={requestSignOut}
            onAccount={openAccount}
            accountCurrent={route === 'account'}
          />
        )}
        <main id="main" ref={mainRef} className="shell-main" tabIndex={-1}>
          <ErrorBoundary variant="section" resetKey={route} label="esta sección">
            {route === 'deck' && <Deck onManage={() => navigate('catalog-quick')} onGoals={() => navigate('goals')} onTab={setDeckTab} />}
            {route === 'calendar' && <Calendar />}
            {route === 'journal' && <Journal />}
            {route === 'goals' && <Goals />}
            {route === 'reports' && <Reports />}
            {(route === 'catalog' || route === 'catalog-quick') && <Catalog initialTab={route === 'catalog-quick' ? 'quick_activities' : undefined} />}
            {route === 'account' && <AccountPage onConnectServer={openServerSettings} />}
          </ErrorBoundary>
        </main>
        {dock && <LiveDock onOpen={openTimer} />}
        {express && <ExpressBar onShowAll={showAllTimers} />}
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
      <ActiveTimerSheetHost />
      <PomodoroWatcher />
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} onAccount={openAccount} onDevices={openDevices} onPairWatch={() => void pairWatch()} />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={paletteCommands} />
      <IdleReminder />
      <Sheet
        open={signOutAsk}
        onClose={() => setSignOutAsk(false)}
        title={
          signOutPending > 0
            ? signOutPending === 1
              ? '¿Salir con 1 cambio sin sincronizar?'
              : `¿Salir con ${signOutPending} cambios sin sincronizar?`
            : app.timers.length === 1
              ? '¿Salir con un temporizador activo?'
              : `¿Salir con ${app.timers.length} temporizadores activos?`
        }
        footer={
          <>
            <button type="button" className="cw-button" data-tone="tonal" onClick={() => setSignOutAsk(false)}>
              Cancelar
            </button>
            <button
              type="button"
              className={signOutPending > 0 ? 'cw-button btn-danger' : 'cw-button'}
              onClick={() => {
                if (signOutPending > 0) haptic.warning()
                else haptic.confirm()
                setSignOutAsk(false)
                setSignOutPending(0)
                void logout()
              }}
            >
              <Icon name="logout" size={20} />{' '}
              {signOutPending > 0
                ? `Salir y descartar ${signOutPending === 1 ? '1 cambio' : `${signOutPending} cambios`}`
                : auth.mode === 'local'
                  ? 'Salir del modo local'
                  : 'Salir'}
            </button>
          </>
        }
      >
        {signOutPending > 0 && (
          <p role="alert">
            {signOutPending === 1
              ? 'Hay 1 cambio hecho sin conexión que todavía no llegó al servidor.'
              : `Hay ${signOutPending} cambios hechos sin conexión que todavía no llegaron al servidor.`}{' '}
            Si sales ahora se perderán. Cancela y vuelve a intentarlo cuando tengas conexión.
          </p>
        )}
        {app.timers.length > 0 && (
          <p>
            {auth.mode === 'local'
              ? 'Los temporizadores quedan guardados en este dispositivo y seguirán contando cuando vuelvas al modo local.'
              : 'Los temporizadores siguen contando en el servidor y en tus otros dispositivos. Aquí dejarás de verlos hasta que vuelvas a entrar.'}
          </p>
        )}
      </Sheet>
      <WearPairDialog
        open={wearView !== null}
        view={wearView ?? lastWearView.current}
        onClose={() => {
          setWearView(null)
          // A watch may have just been linked.
          if (lastWearView.current !== 'status') void refreshWatch(true)
        }}
        onOpenSettings={() => setSettingsOpen(true)}
        onPairAnother={() => void pairWatch()}
        onManage={openDevices}
      />
      <Snackbar />
      <ConfirmDialogHost />
    </div>
  )
}

/**
 * Desktop sidebar (≥960 px). Grouped destinations; 216 px with names or an 88 px rail
 * with icons, names kept as accessible text and shown in a tooltip on hover or focus.
 * The TopBar utilities (sync, Wear, account menu) live in its footer.
 */
function SideNav({
  expanded,
  onToggle,
  navRoute,
  active,
  onNavigate,
  settingsOpen,
  onSettings,
  onWear,
  onProjects,
  onSignOut,
  onAccount,
}: {
  expanded: boolean
  onToggle: () => void
  navRoute: NavRoute
  active: number
  onNavigate: (r: Route) => void
  settingsOpen: boolean
  onSettings: () => void
  onWear: () => void
  onProjects: () => void
  onSignOut: () => void
  onAccount: () => void
}) {
  const app = useApp()
  const watch = useWatchStatus()
  const wearLabel = watch.linked ? (watch.name ? `Reloj conectado: ${watch.name}` : 'Reloj conectado') : 'Vincular reloj Wear OS'
  const toggleLabel = expanded ? 'Contraer navegación' : 'Expandir navegación'
  // Rail tooltips are fixed-positioned so the scrolling list never clips them.
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null)
  useEffect(() => {
    if (expanded) setTip(null)
  }, [expanded])
  const tipProps = (text: string) =>
    expanded
      ? {}
      : {
          onPointerEnter: (e: { currentTarget: HTMLElement }) => showTip(e.currentTarget, text),
          onPointerLeave: () => setTip(null),
          onFocus: (e: { currentTarget: HTMLElement }) => showTip(e.currentTarget, text),
          onBlur: () => setTip(null),
        }
  const showTip = (el: HTMLElement, text: string) => {
    const r = el.getBoundingClientRect()
    setTip({ text, top: Math.round(r.top + r.height / 2), left: Math.round(r.right + 8) })
  }

  const item = (n: SideItem) => {
    const inner = (current: boolean, count: number) => (
      <>
        <span className="side-icon">
          <Icon name={n.icon} filled={current} />
          {count > 0 && (
            <span className="nav-badge cw-metric" aria-hidden="true">
              {badgeText(count)}
            </span>
          )}
        </span>
        <span className="side-label">{n.label}</span>
        {count > 0 && <span className="sr-only">, {count === 1 ? '1 activo' : `${count} activos`}</span>}
      </>
    )
    if (n.id === 'settings')
      return (
        <li key={n.id}>
          <button type="button" className="side-item" aria-haspopup="dialog" aria-expanded={settingsOpen} onClick={onSettings} {...tipProps(n.label)}>
            {inner(settingsOpen, 0)}
          </button>
        </li>
      )
    const id = n.id
    const current = navRoute === id
    const count = id === 'deck' ? active : 0
    return (
      <li key={id}>
        <a
          className="side-item"
          href={n.hash}
          aria-current={current ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault()
            if (id === 'account') onAccount()
            else onNavigate(id)
          }}
          {...tipProps(n.label)}
        >
          {inner(current, count)}
        </a>
      </li>
    )
  }

  return (
    <nav id="cw-side" className="side-nav" aria-label="Principal" data-expanded={expanded ? 'true' : 'false'}>
      <div className="side-head">
        <span className="side-brand dtb-emblem" aria-hidden="true">
          <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width={36} height={36} draggable={false} />
        </span>
        <span className="side-brand-text">
          <span className="topbar-brand">ChronoWeave</span>
          {app.settings.workspace_name && <span className="topbar-ws">{app.settings.workspace_name}</span>}
        </span>
      </div>
      <div className="side-groups" id="cw-side-groups">
        {SIDE_GROUPS.map((g) => (
          <section key={g.id} className="side-group" aria-labelledby={`side-${g.id}`}>
            <h2 className="side-heading" id={`side-${g.id}`}>
              {g.label}
            </h2>
            <ul className="side-list">{g.items.map(item)}</ul>
          </section>
        ))}
      </div>
      <div className="side-foot">
        <SyncStatus onSettings={onSettings} />
        <div className="side-foot-row">
          <button
            type="button"
            className="icon-btn side-toggle"
            aria-expanded={expanded}
            aria-controls="cw-side-groups"
            aria-label={toggleLabel}
            onClick={onToggle}
            {...tipProps(toggleLabel)}
          >
            <Icon name={expanded ? 'left_panel_close' : 'left_panel_open'} />
          </button>
          <button type="button" className="icon-btn topbar-wear" onClick={onWear} aria-label={wearLabel} data-linked={watch.linked ? 'true' : undefined} {...tipProps(wearLabel)}>
            <span className="topbar-wear-glyph">
              <Icon name="watch" filled={watch.linked} />
              {watch.linked && <span className="watch-dot" aria-hidden="true" />}
            </span>
          </button>
          <AccountMenu onSettings={onSettings} onProjects={onProjects} onWear={onWear} onAccount={onAccount} onSignOut={onSignOut} accountCurrent={navRoute === 'account'} />
        </div>
      </div>
      {tip && (
        <span className="side-tip" aria-hidden="true" style={{ top: tip.top, left: tip.left }}>
          {tip.text}
        </span>
      )}
    </nav>
  )
}

function TopBar({
  title,
  onSettings,
  onWear,
  onProjects,
  onAccount,
  onSignOut,
  accountCurrent,
}: {
  title: string
  onSettings: () => void
  onWear: () => void
  onProjects: () => void
  onAccount: () => void
  onSignOut: () => void
  accountCurrent: boolean
}) {
  const app = useApp()
  const watch = useWatchStatus()
  const wearLabel = watch.linked ? (watch.name ? `Reloj conectado: ${watch.name}` : 'Reloj conectado') : 'Vincular reloj Wear OS'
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
        <button type="button" className="icon-btn topbar-wear" onClick={onWear} aria-label={wearLabel} title={wearLabel} data-linked={watch.linked ? 'true' : undefined}>
          <span className="topbar-wear-glyph">
            <Icon name="watch" filled={watch.linked} />
            {watch.linked && <span className="watch-dot" aria-hidden="true" />}
          </span>
        </button>
        <AccountMenu onSettings={onSettings} onProjects={onProjects} onWear={onWear} onAccount={onAccount} onSignOut={onSignOut} accountCurrent={accountCurrent} />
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
  onSignOut,
  accountCurrent,
}: {
  onSettings: () => void
  onProjects: () => void
  onWear: () => void
  onAccount: () => void
  onSignOut: () => void
  accountCurrent: boolean
}) {
  const { user } = useApp()
  const watch = useWatchStatus()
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
            <Icon name="watch" size={20} /> {watch.linked ? 'Reloj conectado' : 'Vincular reloj'}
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
          <button type="button" role="menuitem" onClick={pick(onSignOut)}>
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
  const mark = markFor(lk, first)
  const more = app.timers.length - 1
  return (
    <div className="live-dock" data-state={first.state} role="region" aria-label="Temporizador activo">
      <span className="live-dock-stripe" style={{ background: swatchVar(lk.swatch(first.project_id)) }} aria-hidden="true" />
      <button type="button" className="live-dock-main" onClick={() => onOpen(first.id)} aria-label={`${name}, ${running ? 'en marcha' : 'en pausa'}${more ? `, y ${more} más` : ''}. Abrir en Timers`}>
        {/* Like the Express bar: an emoji mark replaces the running dot; pause bars always show. */}
        {running ? !mark.icon && <span className="live-dot" aria-hidden="true" /> : <span className="pause-bars" aria-hidden="true" />}
        <span className="live-dock-name">
          {mark.icon && <ActivityMark icon={mark.icon} color={mark.color} size={18} className="cw-inline-mark" />}
          {name}
        </span>
        {more > 0 && <span className="live-dock-more cw-metric">+{badgeText(more)}</span>}
        <span className="cw-timer live-dock-clock" aria-hidden="true">
          {fmtClock(elapsedMs(first, now))}
        </span>
      </button>
      <button
        type="button"
        className="icon-btn live-dock-toggle"
        aria-label={running ? `Pausar ${name}` : `Reanudar ${name}`}
        onClick={() => {
          if (running) haptic.light()
          else haptic.confirm()
          void (running ? pauseTimer(first.id) : resumeTimer(first.id))
        }}
      >
        {/* Resume never reuses ▶ (that glyph starts a new timer). */}
        <Icon name={running ? 'pause' : 'resume'} filled />
      </button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Wear OS: 1-tap pairing over Bluetooth (Android app only)
// ---------------------------------------------------------------------------

/**
 * On the Android app with a nearby watch: creates a pairing code for this account and hands
 * it (with the server URL) to the watch over Bluetooth. 'reached' when at least one watch got
 * it; otherwise the caller shows the code as before. Never throws; no code is spent when no
 * watch is nearby.
 */
async function pushWearPairOverBluetooth(): Promise<'reached' | 'none' | 'unsupported'> {
  if (auth.mode !== 'remote' || !isWearBridgeAvailable()) return 'unsupported'
  try {
    const watches = await listConnectedWatches()
    if (!watches.some((w) => w.is_nearby)) return 'none'
    const pair = await api.wearPairCreate()
    if (!pair?.code) return 'none'
    const ttl = Date.parse(pair.expires_at) - Date.now()
    const res = await pushWearPairConfig(storage.getServerUrl(), pair.code, Number.isFinite(ttl) && ttl > 0 ? ttl : undefined)
    return res && res.reached > 0 ? 'reached' : 'none'
  } catch {
    return 'none'
  }
}

// ---------------------------------------------------------------------------
// Opt-in idle reminder (Timing): never subtracts time on its own.
// ---------------------------------------------------------------------------

const IDLE_MS = 10 * 60_000

interface IdleGap {
  from: number
  to: number
  entryId: string
  name: string
}

/**
 * With `idle_reminder_enabled` and a running timer, watches reliable input (pointerdown /
 * keydown) while this window has focus. A return after more than 10 minutes without input
 * offers «Conservar» or «Revisar en editor». Time spent with the page hidden or the window
 * unfocused is never treated as idle: the person may be working elsewhere.
 */
function IdleReminder() {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const enabled = app.settings.idle_reminder_enabled === true
  const running = app.timers.some((t) => t.state === 'running')
  const [gap, setGap] = useState<IdleGap | null>(null)
  const lastInput = useRef(Date.now())
  const unreliable = useRef(false)
  // Read through a ref: background syncs replace the catalog and must not restart the watch.
  const lkRef = useRef(lk)
  lkRef.current = lk

  useEffect(() => {
    if (!enabled || !running) {
      setGap(null)
      return
    }
    lastInput.current = Date.now()
    unreliable.current = typeof document.hasFocus === 'function' ? !document.hasFocus() : false
    const onInput = () => {
      const now = Date.now()
      const from = lastInput.current
      lastInput.current = now
      if (unreliable.current) {
        unreliable.current = false
        return
      }
      if (now - from < IDLE_MS) return
      const t = getState()
        .timers.filter((x) => x.state === 'running' && Date.parse(x.start_time) <= from)
        .sort((a, b) => a.start_time.localeCompare(b.start_time))[0]
      if (!t) return
      const l = lkRef.current
      setGap({ from, to: now, entryId: t.id, name: t.description || l.quick(t.quick_activity_id)?.name || l.projectName(t.project_id) })
      haptic.warning()
    }
    const onHidden = () => {
      if (document.visibilityState === 'hidden') unreliable.current = true
    }
    const onBlur = () => {
      unreliable.current = true
    }
    window.addEventListener('pointerdown', onInput, { capture: true, passive: true })
    window.addEventListener('keydown', onInput, { capture: true, passive: true })
    document.addEventListener('visibilitychange', onHidden)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerdown', onInput, { capture: true })
      window.removeEventListener('keydown', onInput, { capture: true })
      document.removeEventListener('visibilitychange', onHidden)
      window.removeEventListener('blur', onBlur)
    }
  }, [enabled, running])

  if (!gap || !enabled) return null
  const mins = Math.round((gap.to - gap.from) / 60_000)
  const tz = app.settings.timezone
  const tf = app.settings.time_format
  const entry = app.timers.find((t) => t.id === gap.entryId)
  const mark = entry ? markFor(lk, entry) : null
  return (
    <div className="cw-idle" role="alertdialog" aria-labelledby="cw-idle-title" aria-describedby="cw-idle-body">
      {mark?.icon && <ActivityMark icon={mark.icon} color={mark.color} size={20} />}
      <p className="cw-idle__text">
        <strong id="cw-idle-title">Sin actividad {mins} min</strong>
        <span id="cw-idle-body">
          «{gap.name}» siguió contando desde las {fmtTime(gap.from, tz, tf)}. Nada se ha descontado.
        </span>
      </p>
      <span className="cw-idle__actions">
        <button
          type="button"
          className="cw-idle__keep"
          onClick={() => {
            haptic.confirm()
            setGap(null)
          }}
        >
          Conservar
        </button>
        <button
          type="button"
          className="cw-idle__review"
          onClick={() => {
            haptic.confirm()
            setGap(null)
            openEditor({ entryId: gap.entryId })
          }}
        >
          Revisar en editor
        </button>
      </span>
    </div>
  )
}
