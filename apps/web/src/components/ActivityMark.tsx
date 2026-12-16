import type { CSSProperties } from 'react'
import { inkFor } from '../lib/colors'
import { Icon } from './Icon'

export interface ActivityMarkProps {
  icon?: string | null
  color?: string | null
  size?: number
  className?: string
}

/** Historical Material Symbols keys (`bolt`, `code`, `fitness_center`…). */
const MATERIAL_KEY = /^[a-z0-9_]+$/

let segmenter: Intl.Segmenter | null | undefined

function graphemes(value: string): string[] {
  if (segmenter === undefined) {
    try {
      segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter('es', { granularity: 'grapheme' }) : null
    } catch {
      segmenter = null
    }
  }
  if (segmenter) return Array.from(segmenter.segment(value), (s) => s.segment)
  return Array.from(value)
}

// U+20E3 COMBINING ENCLOSING KEYCAP: keycaps (1️⃣, #️⃣, *️⃣) are emoji too (lib/icons.ts, Rust `normalize_icon`).
const PICTOGRAPHIC = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u
const CONTROL_OR_FORMAT = /^[\p{Cc}\p{Cf}]$/u

/** Control / format code points other than ZWJ and the emoji tag sequence characters. */
function hasControl(v: string): boolean {
  for (const ch of v) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp === 0x200d || (cp >= 0xe0020 && cp <= 0xe007f)) continue
    if (CONTROL_OR_FORMAT.test(ch)) return true
  }
  return false
}

/**
 * Exactly one extended grapheme that reads as an emoji (👩🏽‍💻, 🇩🇴, ❤️, 1️⃣ pass; two emojis,
 * free text and control characters do not). Mirrors the server's `normalize_icon` rule.
 */
export function isSingleEmoji(value: string | null | undefined): boolean {
  if (!value) return false
  const v = value.trim()
  if (!v || v.length > 32) return false
  const g = graphemes(v)
  if (g.length !== 1) return false
  return PICTOGRAPHIC.test(v) && !hasControl(v)
}

/** What `ActivityMark` would paint for a stored icon value. */
export function activityMarkKind(icon: string | null | undefined): 'emoji' | 'material' | 'dot' {
  const v = icon?.trim()
  if (!v) return 'dot'
  if (MATERIAL_KEY.test(v)) return 'material'
  return isSingleEmoji(v) ? 'emoji' : 'dot'
}

/** Stored hex colors resolve to the themed project swatch; CSS values pass through. */
function resolveColor(color: string | null | undefined): string {
  const c = color?.trim()
  if (!c) return 'var(--cw-primary)'
  return /^#[0-9a-f]{3,8}$/i.test(c) ? inkFor(c) : c
}

/**
 * One activity mark (18–20 px): a Unicode emoji rendered as crisp text, a known Material
 * key through `Icon`, or a color dot when the value is empty or unknown. Always decorative:
 * the activity name next to it carries the meaning for screen readers.
 */
export function ActivityMark({ icon, color, size = 18, className }: ActivityMarkProps): JSX.Element {
  const kind = activityMarkKind(icon)
  const ink = resolveColor(color)
  const cls = `activity-mark activity-mark--${kind}${className ? ' ' + className : ''}`
  const box: CSSProperties = { inlineSize: size, blockSize: size, ['--am-size' as string]: `${size}px`, ['--am-ink' as string]: ink }
  if (kind === 'emoji') {
    return (
      <span className={cls} style={box} aria-hidden="true">
        {icon!.trim()}
      </span>
    )
  }
  if (kind === 'material') {
    return (
      <span className={cls} style={box} aria-hidden="true">
        <Icon name={icon!.trim()} size={size} filled style={{ color: ink }} />
      </span>
    )
  }
  return (
    <span className={cls} style={box} aria-hidden="true">
      <span className="activity-mark-dot" />
    </span>
  )
}

/** Anything that can carry a quick activity and/or a project (entries, timers, drafts). */
export interface MarkSource {
  quick_activity_id?: string | null
  project_id?: string | null
}

interface MarkLookup {
  quick: (id?: string | null) => { icon?: string | null; color?: string | null } | undefined
  project: (id?: string | null) => { icon?: string | null; color?: string | null } | undefined
}

/**
 * The single mark for an entry: its quick activity first, then its project. `icon` is
 * null when neither has one (callers that already paint a color stripe can skip it).
 */
export function markFor(lk: MarkLookup, src: MarkSource): { icon: string | null; color: string | null } {
  const qa = lk.quick(src.quick_activity_id)
  const p = lk.project(src.project_id)
  if (qa?.icon?.trim()) return { icon: qa.icon.trim(), color: qa.color ?? p?.color ?? null }
  if (p?.icon?.trim()) return { icon: p.icon.trim(), color: p.color ?? null }
  return { icon: null, color: qa?.color ?? p?.color ?? null }
}
