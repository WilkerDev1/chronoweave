// Persisted UI state of the Pomodoro tab: chosen durations and what the next
// block is about. The focus title is separate from the Express draft, so it
// carries over from block to block without leaking into the free-timer bar.

import { useSyncExternalStore } from 'react'
import { storage } from '../../lib/storage'
import { getState, onSignOut } from '../../lib/store'
import type { Assignment } from '../../components/AssignPicker'
import { cycleConfig, normalizeConfig, presetIdOf, type PomodoroConfig } from './pomodoro'

const CONFIG_KEY = 'deck.pomodoro.config'
/** The user's last own durations, so cycling the presets never loses them. */
const CUSTOM_KEY = 'deck.pomodoro.custom'

const subs = new Set<() => void>()
const emit = () => subs.forEach((s) => s())
const subscribe = (cb: () => void) => {
  subs.add(cb)
  return () => subs.delete(cb)
}

let config: PomodoroConfig = normalizeConfig(storage.getUi<unknown>(CONFIG_KEY, null))

export function setPomodoroConfig(next: PomodoroConfig) {
  // An explicit choice replaces any duration a goal suggested for the next block.
  suggestion = null
  config = next
  storage.setUi(CONFIG_KEY, next)
  if (presetIdOf(next) === 'custom') storage.setUi(CUSTOM_KEY, next)
  emit()
}
/** One tap on the dial's phase pill: 25/5 → 50/10 → 45/15 → your own durations. */
export function cyclePomodoroConfig() {
  // With a goal's suggestion showing, the first tap just goes back to the user's own durations.
  if (suggestion) {
    clearPomodoroSuggestion()
    return
  }
  // A custom config saved before CUSTOM_KEY existed is kept the first time it is cycled away.
  if (presetIdOf(config) === 'custom') storage.setUi(CUSTOM_KEY, config)
  const custom = storage.getUi<unknown>(CUSTOM_KEY, null)
  setPomodoroConfig(cycleConfig(config, custom ? normalizeConfig(custom) : null))
}
export const usePomodoroConfig = () => useSyncExternalStore(subscribe, () => config)

// ---------------------------------------------------------------------------
// Transient focus duration suggested by a goal («Pomodoro» on a goal card,
// «Completar con X min»). In memory only: it applies to the next block and is
// never written over the user's saved durations or presets.

export interface PomodoroSuggestion {
  focus_seconds: number
  /** Goal that suggested it, for the «Sugerido por …» note. */
  goalId?: string
  goalName?: string
}

let suggestion: PomodoroSuggestion | null = null

export function setPomodoroSuggestion(next: PomodoroSuggestion | null) {
  const clean = next && Number.isFinite(next.focus_seconds) && next.focus_seconds >= 60 ? { ...next, focus_seconds: Math.round(next.focus_seconds / 60) * 60 } : null
  if (JSON.stringify(clean) === JSON.stringify(suggestion)) return
  suggestion = clean
  emit()
}
export const clearPomodoroSuggestion = () => setPomodoroSuggestion(null)
export const getPomodoroSuggestion = () => suggestion
export const usePomodoroSuggestion = () => useSyncExternalStore(subscribe, () => suggestion)

/** The durations the next block uses: the saved config, with a goal's focus length when one is pending. */
export function effectivePomodoroConfig(cfg: PomodoroConfig, s: PomodoroSuggestion | null): PomodoroConfig {
  return s && s.focus_seconds !== cfg.focus_seconds ? { ...cfg, focus_seconds: s.focus_seconds } : cfg
}

// ---------------------------------------------------------------------------

export interface PomodoroDraft extends Assignment {
  description: string
}

const EMPTY: PomodoroDraft = { description: '', project_id: null, task_id: null, tag_ids: [] }
const draftKey = () => `pomodoro:${getState().user?.id ?? 'local'}`

let draft: PomodoroDraft = EMPTY
let owner: string | null = null

export function getPomodoroDraft(): PomodoroDraft {
  const key = draftKey()
  if (owner === key) return draft
  owner = key
  draft = EMPTY
  try {
    const d = JSON.parse(storage.getDraft(key) ?? 'null') as Partial<PomodoroDraft> | null
    if (d)
      draft = {
        description: typeof d.description === 'string' ? d.description : '',
        project_id: typeof d.project_id === 'string' ? d.project_id : null,
        task_id: typeof d.task_id === 'string' ? d.task_id : null,
        tag_ids: Array.isArray(d.tag_ids) ? d.tag_ids.filter((x): x is string => typeof x === 'string') : [],
      }
  } catch {
    /* damaged draft: start empty */
  }
  return draft
}

export function setPomodoroDraft(next: PomodoroDraft) {
  const cur = getPomodoroDraft()
  const clean: PomodoroDraft = { description: next.description, project_id: next.project_id ?? null, task_id: next.task_id ?? null, tag_ids: next.tag_ids }
  if (JSON.stringify(cur) === JSON.stringify(clean)) return
  draft = clean
  const keep = clean.description || clean.project_id || clean.tag_ids.length
  storage.setDraft(draftKey(), keep ? JSON.stringify(clean) : null)
  emit()
}

export const clearPomodoroDraft = () => setPomodoroDraft(EMPTY)
export const usePomodoroDraft = () => useSyncExternalStore(subscribe, getPomodoroDraft)

onSignOut(() => {
  suggestion = null
  draft = EMPTY
  owner = null
  emit()
})
