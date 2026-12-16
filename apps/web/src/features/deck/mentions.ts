// Inline `@project` and `#tag` mentions for the Express composer and the active
// timer sheet. Pure functions only (no React, no store) so `node --test` can run
// them directly. The component owns focus, IME composition and catalog writes.
//
// Rules (docs/TOGGL_INSPIRED_UX_UPGRADE.md §1 «Autocomplete compartido»):
//  * a token starts with @ or # at the beginning of the text or right after
//    whitespace and runs up to the caret, so `ana@b.com` or `C#` never trigger;
//  * `#` queries stop at whitespace; `@` queries may contain single spaces while
//    some project name still matches the whole phrase ("@mi proy");
//  * matching ignores case and accents; recents rank first among equal matches;
//  * choosing removes only the token and returns the caret where it was.

export type MentionTrigger = '@' | '#'

export interface MentionToken {
  trigger: MentionTrigger
  /** Text typed after the trigger, up to the caret (raw, untrimmed). */
  query: string
  /** Index of the trigger character. */
  start: number
  /** Caret index (exclusive end of the token). */
  end: number
}

export interface MentionItem {
  id: string
  name: string
  archived?: boolean
}

/** Longest query we keep listening to; past it the text is just text. */
export const MAX_QUERY = 48
/** Visible rows above the keyboard (the create row is extra). */
export const MAX_ROWS = 5
/** Longest name accepted for a project or tag created inline. */
export const MAX_NAME = 64

/** Lowercase, accent-free, single-spaced form used for every comparison. */
export function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch)

/**
 * The mention being typed at `caret`, or null. `phrases` are project names: an `@`
 * query containing spaces stays open only while one of them still contains it.
 */
export function findMentionToken(text: string, caret: number, phrases: readonly string[] = []): MentionToken | null {
  if (caret < 1 || caret > text.length) return null
  const lowerBound = Math.max(0, caret - MAX_QUERY - 1)
  for (let i = caret - 1; i >= lowerBound; i--) {
    const ch = text[i]
    if (ch === '\n') return null
    if (ch !== '@' && ch !== '#') continue
    // Only at the start or after whitespace: e-mails, C#, a@b never trigger.
    if (i > 0 && !isSpace(text[i - 1])) {
      // A trigger glued to a word ends the search: nothing before it can own the caret.
      return null
    }
    const query = text.slice(i + 1, caret)
    // A space right after the trigger means it was a literal "@ " / "# ".
    if (query.length && isSpace(query[0])) return null
    const trigger = ch as MentionTrigger
    if (/\s/.test(query)) {
      if (trigger === '#') return null
      if (/\s\s/.test(query)) return null
      const q = normalize(query)
      if (!phrases.some((p) => normalize(p).includes(q))) return null
    }
    return { trigger, query, start: i, end: caret }
  }
  return null
}

/**
 * Whether @ / # suggestions may follow the text while an IME composition is open.
 *
 * Android soft keyboards keep a composition open for every word typed (Gboard,
 * SwiftKey), so `compositionstart` alone must not hide the list. Suggestions are
 * allowed while the composing text is plain Latin (letters with or without
 * precomposed accents, digits, spaces, `-_.'`); an uncommitted dead-key accent
 * (´ ¨ ˜ ` ^ or a combining mark) or any non-Latin script (CJK, Hangul, Kana…)
 * keeps them hidden until the IME commits. Callers still need an explicit `@` or
 * `#` before the caret (`findMentionToken`).
 */
export function mentionAllowedWhileComposing(composition: string | null | undefined): boolean {
  if (!composition) return true
  if (/[\p{M}\p{Sk}\p{Lm}`^]/u.test(composition)) return false
  return /^[\p{Script=Latin}\p{Nd}\s'_.-]*$/u.test(composition)
}

/** 0 exact, 1 prefix, 2 word prefix, 3 substring, -1 no match. */
export function matchRank(name: string, query: string): number {
  const n = normalize(name)
  const q = normalize(query)
  if (!q) return 3
  if (n === q) return 0
  if (n.startsWith(q)) return 1
  if (n.split(/[\s\-_/.]+/).some((w) => w.startsWith(q))) return 2
  if (n.includes(q)) return 3
  return -1
}

/**
 * Catalog rows for a query: unarchived, matching, best match first, then recents
 * (most recent first), then alphabetical (Spanish collation). At most `limit`.
 */
export function filterMentions<T extends MentionItem>(items: readonly T[], query: string, recents: readonly string[] = [], limit = MAX_ROWS): T[] {
  const recentIndex = new Map(recents.map((id, i) => [id, i]))
  const scored: Array<{ item: T; rank: number; recent: number }> = []
  for (const item of items) {
    if (item.archived) continue
    const rank = matchRank(item.name, query)
    if (rank < 0) continue
    scored.push({ item, rank, recent: recentIndex.get(item.id) ?? Number.POSITIVE_INFINITY })
  }
  const q = normalize(query)
  scored.sort(
    (a, b) =>
      // With an empty query, recency is the only signal worth ranking on.
      (q ? a.rank - b.rank : 0) || a.recent - b.recent || a.item.name.localeCompare(b.item.name, 'es'),
  )
  return scored.slice(0, Math.max(0, limit)).map((s) => s.item)
}

/** Cleaned display name for an item created from a query, or null when not acceptable. */
export function creatableName(query: string): string | null {
  const name = query.replace(/\s+/g, ' ').trim()
  if (!name || name.length > MAX_NAME) return null
  // A name made only of punctuation is never what someone meant to create.
  if (!/[\p{L}\p{N}]/u.test(name)) return null
  return name
}

/** Whether «+ Crear … “query”» should be offered: a valid name with no exact (accent/case-insensitive) twin. */
export function canCreate(query: string, items: readonly MentionItem[]): boolean {
  const name = creatableName(query)
  if (!name) return false
  const n = normalize(name)
  return !items.some((i) => normalize(i.name) === n)
}

/**
 * Removes the token from `text` and returns the new text and the caret where the
 * token began. "foo @bar baz" → "foo baz"; "foo @bar" → "foo " (typing goes on
 * naturally); "@bar baz" → "baz". Nothing outside the token changes.
 */
export function removeToken(text: string, token: Pick<MentionToken, 'start' | 'end'>): { text: string; caret: number } {
  const before = text.slice(0, token.start)
  let after = text.slice(token.end)
  // The trigger sat after whitespace (or at the start): drop the space the token leaves doubled.
  if ((before === '' || isSpace(before[before.length - 1])) && isSpace(after[0])) after = after.slice(1)
  return { text: before + after, caret: before.length }
}

/** The characters a token covers in `text` (its trigger and query). */
export const tokenText = (t: Pick<MentionToken, 'trigger' | 'query'>) => `${t.trigger}${t.query}`

/**
 * Finds `token` again in a text that may have changed since it was read (an inline
 * creation awaits the server while the person keeps typing). Only a whole token
 * counts: it starts the text or follows whitespace, and nothing was appended to it.
 * The nearest match to the original position wins; null when it is gone.
 */
export function relocateToken(text: string, token: MentionToken): MentionToken | null {
  const needle = tokenText(token)
  let best: number | null = null
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
    const after = text[i + needle.length]
    if (i > 0 && !isSpace(text[i - 1])) continue
    if (after !== undefined && !isSpace(after)) continue
    if (best === null || Math.abs(i - token.start) < Math.abs(best - token.start)) best = i
  }
  return best === null ? null : { ...token, start: best, end: best + needle.length }
}

/**
 * Removes `token` from the latest `text`, keeping everything typed meanwhile and the
 * caret next to the same characters. Returns null (change nothing) when it is gone.
 */
export function removeLatestToken(text: string, token: MentionToken, caret: number): { text: string; caret: number } | null {
  const at = relocateToken(text, token)
  if (!at) return null
  const next = removeToken(text, at)
  const removed = text.length - next.text.length
  return { text: next.text, caret: caret <= at.start ? caret : Math.max(at.start, caret - removed) }
}

/** Adds or removes `id` keeping order and uniqueness. */
export function toggleId(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]
}

/** Unique ids in first-seen order. */
export function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)]
}

/**
 * Project and tag ids by most recent use, from entries (newest first wins).
 * `entries` only needs start_time, project_id and tag_ids.
 */
export function recentUse(entries: ReadonlyArray<{ start_time: string; project_id?: string | null; tag_ids?: readonly string[] }>): {
  projects: string[]
  tags: string[]
} {
  const sorted = [...entries].sort((a, b) => b.start_time.localeCompare(a.start_time))
  const projects: string[] = []
  const tags: string[] = []
  const seenP = new Set<string>()
  const seenT = new Set<string>()
  for (const e of sorted) {
    if (e.project_id && !seenP.has(e.project_id)) {
      seenP.add(e.project_id)
      projects.push(e.project_id)
    }
    for (const t of e.tag_ids ?? []) {
      if (!seenT.has(t)) {
        seenT.add(t)
        tags.push(t)
      }
    }
  }
  return { projects, tags }
}

/** Inserts a trigger at the caret (used by the «@ Proyecto» / «# Etiquetas» chips). */
export function insertTrigger(text: string, caret: number, trigger: MentionTrigger): { text: string; caret: number } {
  const at = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, at)
  const after = text.slice(at)
  const lead = before && !isSpace(before[before.length - 1]) ? ' ' : ''
  const next = `${before}${lead}${trigger}${after}`
  return { text: next, caret: at + lead.length + 1 }
}
