// Appearance engine: curated accent palettes, custom `#RRGGBB` tonal derivation
// with real WCAG contrast checks, density, and a per-account cache applied
// before the first render.
//
// Only the accent roles are overridden (`--cw-primary`, `--cw-on-primary`,
// `--cw-primary-container`, `--cw-on-primary-container`, `--cw-inverse-primary`,
// `--cw-surface-tint`, `--cw-focus`); surfaces, errors and project colors keep
// the values in `styles/m3-expressive.css`. Copper Ember uses those CSS values
// as-is (no inline overrides), so the default look never changes.
//
// The dark tone rule matches `tracker_core::appearance::derive_dark_accent`,
// which resolves the accent sent to Wear OS.

import type { AccentPreset, Density, ThemeMode } from './types'

export type ThemeTone = 'light' | 'dark'

export interface AccentPresetInfo {
  id: Exclude<AccentPreset, 'custom'>
  label: string
  /** Primary in light mode. */
  light: string
  /** Primary in dark mode (also the Wear OS arc on black). */
  dark: string
  character: string
}

export const ACCENT_PRESETS: readonly AccentPresetInfo[] = [
  { id: 'copper_ember', label: 'Copper Ember', light: '#943B20', dark: '#FFAF91', character: 'Cobre cálido' },
  { id: 'mineral_sage', label: 'Mineral Sage', light: '#42634F', dark: '#A7D0B3', character: 'Verde grisáceo' },
  { id: 'warm_ochre', label: 'Warm Ochre', light: '#765500', dark: '#EBC364', character: 'Ocre tostado' },
  { id: 'deep_baltic', label: 'Deep Baltic', light: '#005F64', dark: '#83D5D8', character: 'Azul petróleo' },
  { id: 'espresso_clay', label: 'Espresso Clay', light: '#69483F', dark: '#E4BDB1', character: 'Arcilla suave' },
]

export const DEFAULT_ACCENT: AccentPreset = 'copper_ember'
export const DEFAULT_DENSITY: Density = 'comfortable'

/** Accent roles written as `--cw-*` custom properties. */
export interface AccentTokens {
  primary: string
  onPrimary: string
  primaryContainer: string
  onPrimaryContainer: string
  inversePrimary: string
  surfaceTint: string
  focus: string
}

export interface DerivedAccent {
  tokens: AccentTokens
  /** The primary differs from the requested color (tone moved to reach contrast). */
  adjusted: boolean
  /** The request could not pass: the validated Copper Ember set is used instead. */
  fallback: boolean
  /** Lowest contrast ratio among the checked pairs. */
  contrast: number
}

/** WCAG AA targets: normal text, and large text / focus rings / essential controls. */
export const MIN_TEXT_CONTRAST = 4.5
export const MIN_CONTROL_CONTRAST = 3

/** Validated Copper Ember sets (identical to `m3-expressive.css`). */
const COPPER: Record<ThemeTone, AccentTokens> = {
  light: {
    primary: '#943B20',
    onPrimary: '#FFFFFF',
    primaryContainer: '#FFDBCD',
    onPrimaryContainer: '#491804',
    inversePrimary: '#FFAF91',
    surfaceTint: '#943B20',
    focus: '#773017',
  },
  dark: {
    primary: '#FFAF91',
    onPrimary: '#552009',
    primaryContainer: '#763015',
    onPrimaryContainer: '#FFDCCC',
    inversePrimary: '#943B20',
    surfaceTint: '#FFAF91',
    focus: '#FFC5AA',
  },
}

/**
 * Backgrounds the accent is read on, per mode: surface, the lowest and highest
 * containers (cards, sheets), and the hover state layer (8 % on-surface).
 */
const BACKGROUNDS: Record<ThemeTone, string[]> = {
  light: ['#FFF8F2', '#FFFFFF', '#E9DED4', '#F0E5DC'],
  dark: ['#171411', '#100E0C', '#3B342E', '#2A2521'],
}

const ATTR_VARS: Array<[keyof AccentTokens, string]> = [
  ['primary', '--cw-primary'],
  ['onPrimary', '--cw-on-primary'],
  ['primaryContainer', '--cw-primary-container'],
  ['onPrimaryContainer', '--cw-on-primary-container'],
  ['inversePrimary', '--cw-inverse-primary'],
  ['surfaceTint', '--cw-surface-tint'],
  ['focus', '--cw-focus'],
]

// ---------------------------------------------------------------------------
// Color math
// ---------------------------------------------------------------------------

type Rgb = [number, number, number]

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.trim())
}

/** `#rrggbb` → `#RRGGBB`, or `null` when invalid. */
export function normalizeHex(value: unknown): string | null {
  return isHexColor(value) ? value.trim().toUpperCase() : null
}

function hexToRgb(hex: string): Rgb {
  const v = parseInt(hex.trim().slice(1), 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}

function rgbToHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('').toUpperCase()}`
}

/** WCAG 2.x relative luminance of `#RRGGBB`. */
export function relativeLuminance(hex: string): number {
  const ch = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = hexToRgb(hex)
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
}

/** WCAG contrast ratio between two `#RRGGBB` colors (1–21). */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

function rgbToHsl([r8, g8, b8]: Rgb): [number, number, number] {
  const r = r8 / 255
  const g = g8 / 255
  const b = b8 / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return [0, 0, l]
  const s = Math.min(1, d / (1 - Math.abs(2 * l - 1)))
  let h: number
  if (max === r) h = 60 * ((((g - b) / d) % 6) + 6)
  else if (max === g) h = 60 * ((b - r) / d + 2)
  else h = 60 * ((r - g) / d + 4)
  return [h % 360, s, l]
}

function hsl(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const hp = (((h % 360) + 360) % 360) / 60
  const x = c * (1 - Math.abs((hp % 2) - 1))
  const [r1, g1, b1] =
    hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x]
  const m = l - c / 2
  return rgbToHex([(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255])
}

/** Hues the brand never uses as an accent (degrees, inclusive), as on Wear OS (`Flagship.kt`). */
const RESERVED_HUE: readonly [number, number] = [255, 335]
const RESERVED_MIN_SATURATION = 0.12

/**
 * Whether `hex` falls in the hue band the brand excludes. Saturation is the higher of
 * HSL and HSV: HSL is what the derivation amplifies (a near-white tint would come out
 * vivid), HSV is what the watch checks. Near-greys pass.
 */
export function isReservedAccentHue(hex: string): boolean {
  const seed = normalizeHex(hex)
  if (!seed) return false
  const rgb = hexToRgb(seed)
  const [h, s] = rgbToHsl(rgb)
  const max = Math.max(...rgb)
  const hsv = max === 0 ? 0 : (max - Math.min(...rgb)) / max
  return h >= RESERVED_HUE[0] && h <= RESERVED_HUE[1] && Math.max(s, hsv) > RESERVED_MIN_SATURATION
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

/** Lowest contrast of `color` against every background of `mode`. */
function worstOnBackgrounds(color: string, mode: ThemeTone): number {
  return Math.min(...BACKGROUNDS[mode].map((bg) => contrastRatio(color, bg)))
}

/** Pairs every derived set must pass; returns the lowest ratio and whether all pass. */
export function checkAccentTokens(t: AccentTokens, mode: ThemeTone): { contrast: number; ok: boolean } {
  // Pressed state layer: 12 % of on-primary over primary.
  const pressed = mix(t.primary, t.onPrimary, 0.12)
  const text = [
    worstOnBackgrounds(t.primary, mode),
    contrastRatio(t.onPrimary, t.primary),
    contrastRatio(t.onPrimary, pressed),
    contrastRatio(t.onPrimaryContainer, t.primaryContainer),
  ]
  const control = [worstOnBackgrounds(t.focus, mode)]
  const contrast = Math.min(...text, ...control)
  const ok = text.every((c) => c >= MIN_TEXT_CONTRAST) && control.every((c) => c >= MIN_CONTROL_CONTRAST)
  return { contrast: Math.round(contrast * 100) / 100, ok }
}

function mix(a: string, b: string, amount: number): string {
  const ca = hexToRgb(a)
  const cb = hexToRgb(b)
  return rgbToHex([0, 1, 2].map((i) => ca[i] + (cb[i] - ca[i]) * amount) as Rgb)
}

/**
 * Moves the lightness of `(h, s)` from `start` in `step` until `ok` holds.
 * Returns `null` when the tone range is exhausted.
 */
function searchTone(h: number, s: number, start: number, step: number, ok: (hex: string) => boolean): string | null {
  for (let l = start; l >= 0 && l <= 1; l += step) {
    const c = hsl(h, s, clamp01(l))
    if (ok(c)) return c
  }
  return null
}

/** Primary tone for `mode` from a seed: light keeps the seed when it passes, else darkens; dark starts at 78 %. */
function derivePrimary(seed: string, mode: ThemeTone): string | null {
  const [h, s0, l0] = rgbToHsl(hexToRgb(seed))
  const s = Math.min(s0, 0.9)
  if (mode === 'light') {
    const onWhite = (c: string) => contrastRatio('#FFFFFF', c) >= MIN_TEXT_CONTRAST && worstOnBackgrounds(c, 'light') >= MIN_TEXT_CONTRAST
    if (onWhite(seed)) return seed
    return searchTone(h, s, Math.min(l0, 0.45), -0.02, onWhite)
  }
  return searchTone(h, s, 0.78, 0.02, (c) => worstOnBackgrounds(c, 'dark') >= MIN_TEXT_CONTRAST)
}

function rolesFrom(primary: string, inversePrimary: string, mode: ThemeTone): AccentTokens | null {
  const [h, s0, l] = rgbToHsl(hexToRgb(primary))
  const s = Math.min(s0, 0.9)
  if (mode === 'light') {
    const onPrimary = '#FFFFFF'
    const primaryContainer = hsl(h, Math.min(s, 0.75), 0.9)
    const onPrimaryContainer = searchTone(h, s, 0.18, -0.02, (c) => contrastRatio(c, primaryContainer) >= MIN_TEXT_CONTRAST)
    const focus = searchTone(h, s, Math.max(0, l - 0.08), -0.02, (c) => worstOnBackgrounds(c, 'light') >= MIN_CONTROL_CONTRAST)
    if (!onPrimaryContainer || !focus) return null
    return { primary, onPrimary, primaryContainer, onPrimaryContainer, inversePrimary, surfaceTint: primary, focus }
  }
  const onPrimary = searchTone(h, s, 0.18, -0.02, (c) => contrastRatio(c, primary) >= MIN_TEXT_CONTRAST && contrastRatio(c, mix(primary, c, 0.12)) >= MIN_TEXT_CONTRAST)
  const primaryContainer = hsl(h, Math.min(s, 0.6), 0.27)
  const onPrimaryContainer = searchTone(h, s, 0.9, 0.02, (c) => contrastRatio(c, primaryContainer) >= MIN_TEXT_CONTRAST)
  const focus = searchTone(h, s, Math.min(1, l + 0.06), 0.02, (c) => worstOnBackgrounds(c, 'dark') >= MIN_CONTROL_CONTRAST)
  if (!onPrimary || !onPrimaryContainer || !focus) return null
  return { primary, onPrimary, primaryContainer, onPrimaryContainer, inversePrimary, surfaceTint: primary, focus }
}

function copperResult(fallback: boolean, mode: ThemeTone): DerivedAccent {
  const tokens = { ...COPPER[mode] }
  return { tokens, adjusted: false, fallback, contrast: checkAccentTokens(tokens, mode).contrast }
}

/**
 * Derives every accent role of `mode` from a seed `#RRGGBB`. The tone moves
 * until each pair reaches 4.5:1 (text) or 3:1 (focus); when it cannot, the
 * validated Copper Ember set is returned with `fallback: true`. Hues the brand
 * excludes fall back the same way (see `isReservedAccentHue`).
 */
export function deriveAccentTokens(hex: string, mode: ThemeTone): DerivedAccent {
  const seed = normalizeHex(hex)
  if (!seed || isReservedAccentHue(seed)) return copperResult(true, mode)
  const primary = derivePrimary(seed, mode)
  const inverse = derivePrimary(seed, mode === 'light' ? 'dark' : 'light')
  if (!primary || !inverse) return copperResult(true, mode)
  const tokens = rolesFrom(primary, inverse, mode)
  if (!tokens) return copperResult(true, mode)
  const { contrast, ok } = checkAccentTokens(tokens, mode)
  if (!ok) return copperResult(true, mode)
  return { tokens, adjusted: primary !== seed, fallback: false, contrast }
}

function presetInfo(id: unknown): AccentPresetInfo | undefined {
  return ACCENT_PRESETS.find((p) => p.id === id)
}

/**
 * Tokens for a saved choice. Presets use their curated primary per mode (Copper
 * Ember exactly as in CSS); `custom` derives from `customAccentHex`. Unknown or
 * incomplete choices fall back to Copper Ember.
 */
export function resolveAccent(accentPreset: AccentPreset | string | null | undefined, customAccentHex: string | null | undefined, mode: ThemeTone): DerivedAccent {
  const preset = accentPreset ?? DEFAULT_ACCENT
  if (preset === 'copper_ember') return copperResult(false, mode)
  if (preset === 'custom') return deriveAccentTokens(customAccentHex ?? '', mode)
  const info = presetInfo(preset)
  if (!info) return copperResult(true, mode)
  const primary = mode === 'light' ? info.light : info.dark
  const inverse = mode === 'light' ? info.dark : info.light
  const tokens = rolesFrom(primary, inverse, mode)
  if (!tokens) return copperResult(true, mode)
  const { contrast, ok } = checkAccentTokens(tokens, mode)
  return ok ? { tokens, adjusted: false, fallback: false, contrast } : copperResult(true, mode)
}

/** Validates a custom color for both modes (show the warning before saving when `fallback`). */
export function previewCustomAccent(hex: string): { light: DerivedAccent; dark: DerivedAccent; fallback: boolean; adjusted: boolean } {
  const light = deriveAccentTokens(hex, 'light')
  const dark = deriveAccentTokens(hex, 'dark')
  return { light, dark, fallback: light.fallback || dark.fallback, adjusted: light.adjusted || dark.adjusted }
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

export interface AppearanceInput {
  themeMode: ThemeMode
  accentPreset?: AccentPreset | null
  customAccentHex?: string | null
  density?: Density | null
}

export function systemPrefersDark(): boolean {
  try {
    return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

export function resolveTone(themeMode: ThemeMode, prefersDark = systemPrefersDark()): ThemeTone {
  return themeMode === 'dark' || (themeMode === 'system' && prefersDark) ? 'dark' : 'light'
}

/**
 * Applies mode, accent and density to `<html>`: `data-theme`, `data-density`,
 * `data-accent`, the accent `--cw-*` properties (cleared for Copper Ember) and
 * `<meta name="theme-color">`. Returns the derived accent of the active mode.
 */
export function applyAppearance(input: AppearanceInput, root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null): DerivedAccent {
  const tone = resolveTone(input.themeMode)
  const preset = input.accentPreset ?? DEFAULT_ACCENT
  const derived = resolveAccent(preset, input.customAccentHex, tone)
  if (!root) return derived
  root.setAttribute('data-theme', tone)
  root.setAttribute('data-density', input.density === 'compact' ? 'compact' : DEFAULT_DENSITY)
  const effective = derived.fallback ? DEFAULT_ACCENT : preset
  root.setAttribute('data-accent', effective)
  for (const [key, cssVar] of ATTR_VARS) {
    if (effective === 'copper_ember') root.style.removeProperty(cssVar)
    else root.style.setProperty(cssVar, derived.tokens[key])
  }
  try {
    document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', tone === 'dark' ? '#171411' : '#FFF8F2'))
  } catch {
    /* no document (tests) */
  }
  return derived
}

// ---------------------------------------------------------------------------
// Per-account cache (applied before the first render, then reconciled)
// ---------------------------------------------------------------------------

export interface CachedAppearance {
  themeMode: ThemeMode
  accentPreset: AccentPreset
  customAccentHex: string | null
  density: Density
}

const CACHE_PREFIX = 'cw.appearance.v1.'
const THEME_MODES: readonly ThemeMode[] = ['system', 'light', 'dark']

function sanitize(raw: unknown): CachedAppearance | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const accentPreset = r.accentPreset === 'custom' || presetInfo(r.accentPreset) ? (r.accentPreset as AccentPreset) : DEFAULT_ACCENT
  return {
    themeMode: THEME_MODES.includes(r.themeMode as ThemeMode) ? (r.themeMode as ThemeMode) : 'system',
    accentPreset,
    customAccentHex: normalizeHex(r.customAccentHex),
    density: r.density === 'compact' ? 'compact' : DEFAULT_DENSITY,
  }
}

function storageArea(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

/** The cached look of `accountKey` (user id, or `local`), or `null`. */
export function loadCachedAppearance(accountKey: string): CachedAppearance | null {
  if (!accountKey) return null
  try {
    const raw = storageArea()?.getItem(CACHE_PREFIX + accountKey)
    return raw ? sanitize(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

export function saveCachedAppearance(accountKey: string, appearance: Partial<CachedAppearance> & { themeMode: ThemeMode }): void {
  if (!accountKey) return
  const clean = sanitize(appearance)
  if (!clean) return
  try {
    storageArea()?.setItem(CACHE_PREFIX + accountKey, JSON.stringify(clean))
  } catch {
    /* storage full or blocked: the server copy still applies after sign-in */
  }
}

export function clearCachedAppearance(accountKey: string): void {
  try {
    storageArea()?.removeItem(CACHE_PREFIX + accountKey)
  } catch {
    /* ignore */
  }
}
