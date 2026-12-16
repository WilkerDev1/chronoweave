// Pure goal-state transitions used by the store (offline creates, server id
// adoption, deletes). Kept free of React and I/O so they are unit-tested.

import { applyGoalPatch, normalizeGoal } from './scope'
import type { Goal, GoalFilter, GoalInput, GoalProgress, GoalScope } from './types'

/** Optimistic local copy of a goal created with `body` (possibly offline). */
export function optimisticGoal(tempId: string, body: GoalInput, nowIso: string): Goal {
  const g = {
    archived: false,
    ...body,
    id: tempId,
    revision: 0,
    updated_at: nowIso,
    _pending: true,
  } as Goal & { _pending: boolean }
  if (!g.filter || typeof g.filter !== 'object') delete g.filter
  return normalizeGoal(g)
}

/** A goal after a PATCH body, as the server will apply it (see `applyGoalPatch`). */
export function patchedGoal(goal: Goal, body: Partial<GoalInput>): Goal {
  return applyGoalPatch(goal, body as Partial<GoalInput> & Record<string, unknown>)
}

/** Inserts or replaces `goal`, dropping a `replaceId` copy (a temp id it supersedes). */
export function upsertGoal(goals: Goal[], goal: Goal, replaceId?: string): Goal[] {
  const rest = goals.filter((g) => g.id !== goal.id && g.id !== replaceId)
  return [...rest, goal]
}

const swap = (id: string | null | undefined, from: string, to: string) => (id === from ? to : id)

function remapScope(scope: GoalScope, from: string, to: string): GoalScope {
  return scope.type !== 'all' && scope.id === from ? { ...scope, id: to } : scope
}

function remapFilter(filter: GoalFilter, from: string, to: string): GoalFilter {
  const out: GoalFilter = { ...filter }
  if (filter.project_id !== undefined) out.project_id = swap(filter.project_id, from, to)
  if (filter.task_id !== undefined) out.task_id = swap(filter.task_id, from, to)
  if (Array.isArray(filter.tag_ids)) out.tag_ids = filter.tag_ids.map((t) => (t === from ? to : t))
  return out
}

/**
 * A record created offline got its server id: goals take it as their own id
 * and wherever they reference it (project / task / tag in `scope` and
 * `filter`). Returns the same array when nothing changed.
 */
export function remapGoalIds(goals: Goal[], from: string, to: string): Goal[] {
  let changed = false
  const out = goals.map((g) => {
    const scope = remapScope(g.scope, from, to)
    const filter = g.filter ? remapFilter(g.filter, from, to) : g.filter
    const id = g.id === from ? to : g.id
    if (id === g.id && scope === g.scope && JSON.stringify(filter) === JSON.stringify(g.filter)) return g
    changed = true
    const next: Goal = { ...g, id, scope }
    if (filter) next.filter = filter
    return next
  })
  return changed ? out : goals
}

/** Progress keyed by goal id, with a temp id's entry moved to the server id. */
export function remapProgressIds(progress: Record<string, GoalProgress>, from: string, to: string): Record<string, GoalProgress> {
  if (!(from in progress)) return progress
  const out = { ...progress }
  out[to] = { ...out[from], goal_id: to }
  delete out[from]
  return out
}

/** State after deleting a goal: the goal and its (now stale) progress go. */
export function withoutGoal(goals: Goal[], progress: Record<string, GoalProgress>, id: string): { goals: Goal[]; progress: Record<string, GoalProgress> } {
  const nextProgress = id in progress ? { ...progress } : progress
  if (nextProgress !== progress) delete nextProgress[id]
  return { goals: goals.filter((g) => g.id !== id), progress: nextProgress }
}
