import { useEffect, useRef } from 'react'

/**
 * Side effects of the fullscreen focus mode while `active`: native fullscreen and
 * a screen wake lock (both best effort; WebViews and iOS may refuse them), Escape
 * to leave, and an inert shell behind the overlay. Everything is undone on exit
 * or unmount.
 */
export function useFullscreenFocus(active: boolean, onExit: () => void) {
  const exit = useRef(onExit)
  exit.current = onExit

  useEffect(() => {
    if (!active) return
    let alive = true

    // --- native fullscreen ---
    const el = document.documentElement
    let native = false
    const leave = () => {
      if (document.fullscreenElement === el) void document.exitFullscreen?.().catch(() => undefined)
    }
    try {
      void el
        .requestFullscreen?.()
        ?.then(() => {
          if (alive) native = true
          else leave()
        })
        .catch(() => undefined)
    } catch {
      /* unsupported: the overlay alone covers the viewport */
    }
    // The browser consumes the first Escape (or back) to leave native fullscreen: follow it.
    const onChange = () => {
      if (document.fullscreenElement) native = true
      else if (native) exit.current()
    }

    // --- wake lock: the system drops it when the page hides ---
    let lock: WakeLockSentinel | null = null
    let asking = false
    const acquire = async () => {
      if (asking || (lock && !lock.released) || document.visibilityState !== 'visible' || !navigator.wakeLock) return
      asking = true
      try {
        const next = await navigator.wakeLock.request('screen')
        if (alive) lock = next
        else void next.release().catch(() => undefined)
      } catch {
        /* refused (battery saver, policy) */
      } finally {
        asking = false
      }
    }
    void acquire()
    const onVisible = () => void acquire()

    // --- Escape: an open sheet answers first ---
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || document.querySelector('dialog[open]')) return
      e.preventDefault()
      exit.current()
    }

    // --- shell behind the overlay; Undo messages and dialogs stay reachable ---
    const behind = Array.from(document.querySelectorAll<HTMLElement>('.shell > *:not(dialog, .snackbar-region)')).filter((n) => !n.inert)
    behind.forEach((n) => (n.inert = true))

    document.addEventListener('fullscreenchange', onChange)
    document.addEventListener('visibilitychange', onVisible)
    document.addEventListener('keydown', onKey)
    return () => {
      alive = false
      document.removeEventListener('fullscreenchange', onChange)
      document.removeEventListener('visibilitychange', onVisible)
      document.removeEventListener('keydown', onKey)
      behind.forEach((n) => (n.inert = false))
      void lock?.release().catch(() => undefined)
      leave()
    }
  }, [active])
}
