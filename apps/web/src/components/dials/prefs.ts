// Per-viewer presentation preferences for the dials. Never holds field values.
const PREFIX = 'cw-dial:'

export function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = globalThis.localStorage?.getItem(PREFIX + key)
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback
  } catch {
    return fallback
  }
}

export function writePref(key: string, value: string) {
  try {
    globalThis.localStorage?.setItem(PREFIX + key, value)
  } catch {
    /* storage may be unavailable */
  }
}

/** Below this width the ring cannot be handled comfortably: start in Manual. */
export function isCompactViewport(): boolean {
  try {
    return typeof window !== 'undefined' && window.matchMedia('(max-width: 299px)').matches
  } catch {
    return false
  }
}
