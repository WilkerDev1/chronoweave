import { useEffect, useState } from 'react'

/** Compact window class from DESIGN.md (0–599 px). */
export const COMPACT_QUERY = '(max-width: 599.98px)'
/** Wide desktop/browser layout where DesktopTimerBar owns starting (≥960 px). */
export const DESKTOP_QUERY = '(min-width: 960px)'

/** Subscribes to a media query; reads it synchronously so the first paint is already correct. */
export function useMedia(query: string): boolean {
  const get = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false)
  const [matches, setMatches] = useState(get)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(query)
    const on = () => setMatches(mql.matches)
    on()
    mql.addEventListener('change', on)
    return () => mql.removeEventListener('change', on)
  }, [query])
  return matches
}

export const useCompact = () => useMedia(COMPACT_QUERY)
export const useDesktop = () => useMedia(DESKTOP_QUERY)
