// Haptic feedback for the whole UI.
//
// * Tauri (desktop / Android): fire-and-forget `haptics_trigger`, which on
//   Android plays the native HapticsPlugin (HapticFeedbackConstants tuned for
//   linear-resonant motors) and is a no-op on desktop.
// * Mobile browsers: a gentle `navigator.vibrate` approximation.
// * Anywhere else (desktop browsers, SSR, tests): silently nothing.
//
// Reduced motion deliberately does NOT mute haptics: subtle confirmations are
// not motion. Only the user's own toggle (`cw.haptics.enabled`) does.

export type HapticStyle = 'tick' | 'light' | 'medium' | 'drag' | 'confirm' | 'warning' | 'error' | 'pomodoro'

export const HAPTIC_STYLES: readonly HapticStyle[] = ['tick', 'light', 'medium', 'drag', 'confirm', 'warning', 'error', 'pomodoro']

const STORAGE_KEY = 'cw.haptics.enabled'
/** Minimum gap between `tick`s so fast dial drags stay crisp and never flood the vibrator queue. */
const TICK_INTERVAL_MS = 18

const VIBRATE_PATTERNS: Record<HapticStyle, number | number[]> = {
  tick: 8,
  light: 10,
  medium: 16,
  drag: 8,
  confirm: [14, 40, 22],
  warning: 28,
  error: [24, 35, 24],
  pomodoro: [40, 70, 40, 70, 80],
}

interface TauriInternals {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

/** What an older native shell plays for a style it does not know yet. */
const NATIVE_FALLBACK: Partial<Record<HapticStyle, HapticStyle>> = { drag: 'light' }
/** Styles the native shell refused: skip straight to the fallback from then on. */
const refused = new Set<HapticStyle>()

let enabledCache: boolean | null = null
let lastTickAt = Number.NEGATIVE_INFINITY

function hasWindow(): boolean {
  return typeof window !== 'undefined'
}

function tauri(): TauriInternals | null {
  if (!hasWindow()) return null
  const t = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__
  return t && typeof t.invoke === 'function' ? t : null
}

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

/** Whether haptics are on (default `true`). Backed by `localStorage['cw.haptics.enabled']`. */
export function isHapticsEnabled(): boolean {
  if (enabledCache !== null) return enabledCache
  let enabled = true
  try {
    if (typeof localStorage !== 'undefined') enabled = localStorage.getItem(STORAGE_KEY) !== 'false'
  } catch {
    /* blocked storage: keep the default */
  }
  enabledCache = enabled
  return enabled
}

/** Persists the haptics toggle; takes effect immediately even if storage is blocked. */
export function setHapticsEnabled(enabled: boolean): void {
  enabledCache = enabled
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false')
  } catch {
    /* blocked storage: the in-memory value still applies for this session */
  }
}

if (hasWindow()) {
  try {
    // Another tab/window flipped the toggle.
    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_KEY || e.key === null) enabledCache = null
    })
  } catch {
    /* non-standard environment */
  }
}

/** Plays `style` if haptics are enabled. Never throws, never awaits. */
export function triggerHaptic(style: HapticStyle): void {
  if (!hasWindow() || !isHapticsEnabled()) return
  if (style === 'tick') {
    const t = now()
    if (t - lastTickAt < TICK_INTERVAL_MS) return
    lastTickAt = t
  }

  const bridge = tauri()
  if (bridge) {
    const fallback = NATIVE_FALLBACK[style]
    const native = fallback && refused.has(style) ? fallback : style
    try {
      void bridge.invoke('haptics_trigger', { style: native }).catch(() => {
        if (!fallback || native === fallback) return
        refused.add(style)
        void bridge.invoke('haptics_trigger', { style: fallback }).catch(() => {})
      })
    } catch {
      /* IPC unavailable */
    }
    return
  }

  try {
    const nav = typeof navigator !== 'undefined' ? navigator : undefined
    if (nav && typeof nav.vibrate === 'function') nav.vibrate(VIBRATE_PATTERNS[style])
  } catch {
    /* vibrate blocked (no user activation, permissions policy, …) */
  }
}

/** Ergonomic shortcuts: `haptic.tick()`, `haptic.confirm()`, … */
export const haptic: Readonly<Record<HapticStyle, () => void>> = Object.freeze({
  tick: () => triggerHaptic('tick'),
  light: () => triggerHaptic('light'),
  medium: () => triggerHaptic('medium'),
  drag: () => triggerHaptic('drag'),
  confirm: () => triggerHaptic('confirm'),
  warning: () => triggerHaptic('warning'),
  error: () => triggerHaptic('error'),
  pomodoro: () => triggerHaptic('pomodoro'),
})
