// Badge validation shared by Catálogo, quick creation and Actividades rápidas.
// Mirrors `tracker_core::models::normalize_icon`: a Material icon key
// (`bolt`, `menu_book`) or exactly one extended grapheme cluster that is an
// emoji (👩🏽‍💻, 🇩🇴, ❤️, 1️⃣). Two emojis, words and control characters are refused.

export const MAX_ICON_LEN = 32

const MATERIAL_KEY = /^[a-z0-9_]{1,32}$/
// Pictographs, symbols, regional indicators and keycaps (same ranges as Rust).
const EMOJI_CODE_POINT =
  /[©®‼⁉™ℹ⃣〰〽㊗㊙←-⇿⌀-⏿Ⓜ■-◿☀-➿⤴⤵⬀-⯿]|[\u{1F000}-\u{1FAFF}]/u
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE = /[\u0000-\u001F\u007F-\u009F\s]/u

export function isMaterialIconKey(value: string): boolean {
  return MATERIAL_KEY.test(value)
}

function graphemeCount(value: string): number {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(s: string): Iterable<unknown> } }).Segmenter
  if (Seg) {
    let n = 0
    for (const _ of new Seg(undefined, { granularity: 'grapheme' }).segment(value)) n++
    return n
  }
  // Without Intl.Segmenter, accept only what is unambiguously one emoji
  // (a code point plus joiners, skin tones, variation selectors, tags or keycaps).
  return /^(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}️⃣\u{E0020}-\u{E007F}]|‍\p{Extended_Pictographic})*|[0-9#*]️?⃣)$/u.test(value) ? 1 : 2
}

export function isSingleEmoji(value: string): boolean {
  if (!value || [...value].length > MAX_ICON_LEN || CONTROL_OR_SPACE.test(value)) return false
  return EMOJI_CODE_POINT.test(value) && graphemeCount(value) === 1
}

/**
 * Normalises a badge typed, pasted or picked by the user: `null` for blank
 * (remove), the trimmed value when valid, `undefined` when invalid (show an
 * error and keep the current badge).
 */
export function normalizeIcon(raw: string | null | undefined): string | null | undefined {
  const value = (raw ?? '').trim()
  if (!value) return null
  return isMaterialIconKey(value) || isSingleEmoji(value) ? value : undefined
}

/** `true` for emoji badges (render as text), `false` for Material keys (render with `Icon`). */
export function isEmojiIcon(value: string | null | undefined): boolean {
  return !!value && !isMaterialIconKey(value)
}
