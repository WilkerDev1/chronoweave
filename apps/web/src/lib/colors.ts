// Project identity colors. Only the eight non-violet swatches from tokens.ts are
// ever painted. Stored project colors are hex (the server normalises #RRGGBB),
// so any legacy or foreign hex resolves to its nearest ChronoWeave swatch.
import { useSyncExternalStore } from 'react'
import { chartSeries, colors, projectSwatches, seriesOrder, type ProjectColor, type Theme } from '../styles/tokens'

export { seriesOrder, chartSeries, colors, projectSwatches }
export type { ProjectColor, Theme }

export const SWATCH_LABELS: Record<ProjectColor, string> = {
  copper: 'Cobre',
  forest: 'Bosque',
  ocean: 'Océano',
  ochre: 'Ocre',
  brick: 'Ladrillo',
  teal: 'Verde azulado',
  olive: 'Oliva',
  slate: 'Pizarra',
}

/** Glyph paired with hue so identity never relies on color alone. */
export const SWATCH_GLYPHS: Record<ProjectColor, string> = {
  copper: '●',
  forest: '▲',
  ocean: '■',
  ochre: '◆',
  brick: '★',
  teal: '⬢',
  olive: '▼',
  slate: '✚',
}

function rgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0')
  return [parseInt(full.slice(0, 2), 16) || 0, parseInt(full.slice(2, 4), 16) || 0, parseInt(full.slice(4, 6), 16) || 0]
}

const cache = new Map<string, ProjectColor>()

export function swatchKey(hex: string | null | undefined): ProjectColor {
  if (!hex) return 'slate'
  const norm = hex.trim().toUpperCase()
  const hit = cache.get(norm)
  if (hit) return hit
  for (const key of seriesOrder) {
    if (projectSwatches.light[key].toUpperCase() === norm || projectSwatches.dark[key].toUpperCase() === norm) {
      cache.set(norm, key)
      return key
    }
  }
  const [r, g, b] = rgb(norm)
  let best: ProjectColor = 'slate'
  let bestD = Infinity
  for (const key of seriesOrder) {
    for (const theme of ['light', 'dark'] as const) {
      const [r2, g2, b2] = rgb(projectSwatches[theme][key])
      const d = (r - r2) ** 2 + (g - g2) ** 2 + (b - b2) ** 2
      if (d < bestD) {
        bestD = d
        best = key
      }
    }
  }
  cache.set(norm, best)
  return best
}

export const swatchHex = (key: ProjectColor) => projectSwatches.light[key]
export const swatchVar = (key: ProjectColor) => `var(--cw-project-${key})`
export const inkFor = (hex: string | null | undefined) => swatchVar(swatchKey(hex))

export function keyForIndex(i: number): ProjectColor {
  return seriesOrder[((i % seriesOrder.length) + seriesOrder.length) % seriesOrder.length]
}

// ---------------------------------------------------------------------------
// Resolved theme as an external store (html[data-theme] is the source of truth).
// ---------------------------------------------------------------------------

function readTheme(): Theme {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
}

const listeners = new Set<() => void>()
let observer: MutationObserver | null = null

function subscribe(cb: () => void) {
  listeners.add(cb)
  if (!observer && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => listeners.forEach((l) => l()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }
  return () => {
    listeners.delete(cb)
  }
}

export function useResolvedTheme(): Theme {
  return useSyncExternalStore(subscribe, readTheme, () => 'light')
}
