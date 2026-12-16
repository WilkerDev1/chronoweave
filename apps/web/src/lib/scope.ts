// Goal scopes (Metas × Proyectos × Etiquetas): the single source of truth for
// what counts toward a goal, how it is named and how to start working on it.
//
// Mirrors `tracker-core::models::{GoalFilter, Goal::normalize_scope,
// Goal::matches_entry}` exactly (see the parity table in scope.test.mjs):
//  * a goal one `GoalScope` can describe (all / one project / one task / one
//    tag) carries no `filter`;
//  * a combined one (several tags, project + tags, task + tags) carries the
//    `filter` — the source of truth — and a fallback `scope` older clients
//    still parse: the task, else the project, else the first tag.

import { swatchKey, type ProjectColor } from './colors'
import type { Goal, GoalFilter, GoalScope, Project, Tag, Task, TagMatch, TimeEntry, Uuid } from './types'

/** Catalog lookups the helpers need (a `Lookup` from lookup.ts satisfies it). */
export interface ScopeLookup {
  project: (id?: string | null) => Project | undefined
  task: (id?: string | null) => Task | undefined
  tag: (id: string) => Tag | undefined
}

/** A filter with every field explicit (the canonical in-memory form). */
export interface ResolvedFilter {
  project_id: Uuid | null
  task_id: Uuid | null
  tag_ids: Uuid[]
  tag_match: TagMatch
}

type GoalLike = Pick<Goal, 'scope'> & { filter?: GoalFilter | null }
export type ScopeSource = GoalLike | GoalFilter

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const idOf = (v: unknown): Uuid | null => (typeof v === 'string' && v ? v : null)

/** Canonical filter: duplicate tags dropped, `tag_match` only meaningful with 2+ tags. */
export function canonicalFilter(f: GoalFilter | null | undefined): ResolvedFilter {
  const raw = isRec(f) ? f : {}
  const tags: Uuid[] = []
  if (Array.isArray(raw.tag_ids)) for (const t of raw.tag_ids) if (typeof t === 'string' && t && !tags.includes(t)) tags.push(t)
  return {
    project_id: idOf(raw.project_id),
    task_id: idOf(raw.task_id),
    tag_ids: tags,
    tag_match: tags.length >= 2 && raw.tag_match === 'all' ? 'all' : 'any',
  }
}

/** The filter equivalent to a single scope (anything malformed reads as all time). */
export function scopeToFilter(scope: GoalScope | null | undefined): ResolvedFilter {
  const s = isRec(scope) ? scope : { type: 'all' }
  const id = idOf((s as { id?: unknown }).id)
  return {
    project_id: s.type === 'project' ? id : null,
    task_id: s.type === 'task' ? id : null,
    tag_ids: s.type === 'tag' && id ? [id] : [],
    tag_match: 'any',
  }
}

function isGoalLike(x: ScopeSource): x is GoalLike {
  return isRec(x) && 'scope' in x
}

/** What counts toward the goal: `filter` when present, else `scope` (Rust `Goal::effective_filter`). */
export function effectiveGoalFilter(goal: GoalLike): ResolvedFilter {
  return isRec(goal.filter) ? canonicalFilter(goal.filter) : scopeToFilter(goal.scope)
}

/** Accepts a goal or a bare filter (e.g. the one a form is editing). */
export function resolveFilter(x: ScopeSource | null | undefined): ResolvedFilter {
  if (!x) return canonicalFilter(null)
  return isGoalLike(x) ? effectiveGoalFilter(x) : canonicalFilter(x)
}

/** Wire form of a filter: omits null / empty / default fields (like serde). */
export function compactFilter(f: ResolvedFilter): GoalFilter {
  return {
    ...(f.project_id ? { project_id: f.project_id } : {}),
    ...(f.task_id ? { task_id: f.task_id } : {}),
    ...(f.tag_ids.length ? { tag_ids: [...f.tag_ids] } : {}),
    ...(f.tag_match === 'all' ? { tag_match: 'all' as const } : {}),
  }
}

/**
 * `{ scope, filter }` for a filter (Rust `GoalFilter::to_scope`): a single
 * scope collapses (`filter: null`); a combined one keeps the filter and a
 * fallback scope — task, else project, else first tag.
 */
export function normalizeGoalScope(filter: GoalFilter | null | undefined): { scope: GoalScope; filter: GoalFilter | null } {
  const f = canonicalFilter(filter)
  const tags = f.tag_ids
  if (!f.project_id && !f.task_id && tags.length === 0) return { scope: { type: 'all' }, filter: null }
  if (f.project_id && !f.task_id && tags.length === 0) return { scope: { type: 'project', id: f.project_id }, filter: null }
  if (f.task_id && tags.length === 0) return { scope: { type: 'task', id: f.task_id }, filter: null }
  if (!f.project_id && !f.task_id && tags.length === 1) return { scope: { type: 'tag', id: tags[0] }, filter: null }
  const scope: GoalScope = f.task_id
    ? { type: 'task', id: f.task_id }
    : f.project_id
      ? { type: 'project', id: f.project_id }
      : { type: 'tag', id: tags[0] }
  return { scope, filter: compactFilter(f) }
}

/** A goal with `scope` and `filter` in step (Rust `Goal::normalize_scope`). */
export function normalizeGoal<T extends GoalLike>(goal: T): T {
  const { scope, filter } = normalizeGoalScope(compactFilter(effectiveGoalFilter(goal)))
  const out = { ...goal, scope } as T & { filter?: GoalFilter | null }
  if (filter) out.filter = filter
  else delete out.filter
  return out
}

/** Whether an entry matches a resolved filter. */
export function filterMatchesEntry(f: ResolvedFilter, e: Pick<TimeEntry, 'project_id' | 'task_id' | 'tag_ids'>): boolean {
  if (f.project_id && e.project_id !== f.project_id) return false
  if (f.task_id && e.task_id !== f.task_id) return false
  if (!f.tag_ids.length) return true
  const has = e.tag_ids ?? []
  return f.tag_match === 'all' ? f.tag_ids.every((t) => has.includes(t)) : f.tag_ids.some((t) => has.includes(t))
}

/** Rust `Goal::matches_entry`. */
export function goalMatchesEntry(goal: GoalLike, e: Pick<TimeEntry, 'project_id' | 'task_id' | 'tag_ids'>): boolean {
  return filterMatchesEntry(effectiveGoalFilter(goal), e)
}

/** Whether a goal needs its `filter` (more than one `GoalScope` can say). */
export function isCombinedScope(x: ScopeSource | null | undefined): boolean {
  return normalizeGoalScope(compactFilter(resolveFilter(x))).filter !== null
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

export type ScopeKind = 'all' | 'project' | 'task' | 'tag' | 'combined'

export interface ScopeDescription {
  kind: ScopeKind
  /** Form / detail label: «Todo el tiempo registrado», «Proyecto · Tesis», «Tesis · #deep o #lectura». */
  label: string
  /** Compact chip text: «Todo el tiempo», «Tesis», «#deep», «Tesis · #deep +1». */
  short: string
  /** Tightest form (Deck strip): «Todo», «Tesis», «#deep», «Tesis +2». */
  compact: string
  /** Screen-reader sentence: «Cuenta el tiempo de Tesis con la etiqueta deep». */
  aria: string
  /** Named pieces, in order: project, task, `#tags`. */
  parts: string[]
}

function names(f: ResolvedFilter, lk: ScopeLookup) {
  const task = f.task_id ? lk.task(f.task_id) : undefined
  const projectId = f.project_id ?? task?.project_id ?? null
  const project = projectId ? lk.project(projectId) : undefined
  return {
    project: f.project_id ? (project?.name ?? 'Proyecto eliminado') : null,
    /** The task's project, named only for context when the filter has no project. */
    taskProject: !f.project_id && project ? project.name : null,
    task: f.task_id ? (task?.name ?? 'Tarea eliminada') : null,
    tags: f.tag_ids.map((id) => lk.tag(id)?.name ?? 'Etiqueta'),
  }
}

function joinTags(tags: string[], match: TagMatch): string {
  const hashed = tags.map((t) => `#${t}`)
  if (hashed.length <= 1) return hashed.join('')
  const glue = match === 'all' ? ' y ' : ' o '
  return `${hashed.slice(0, -1).join(', ')}${glue}${hashed[hashed.length - 1]}`
}

/** Names a goal's (or a filter's) scope; replaces the per-screen scope label helpers. */
export function describeScope(x: ScopeSource | null | undefined, lk: ScopeLookup): ScopeDescription {
  const f = resolveFilter(x)
  const n = names(f, lk)
  const parts = [n.project, n.task, ...n.tags.map((t) => `#${t}`)].filter((p): p is string => !!p)
  const tagText = joinTags(n.tags, f.tag_match)
  const kind: ScopeKind = isCombinedScope(f)
    ? 'combined'
    : f.task_id
      ? 'task'
      : f.project_id
        ? 'project'
        : f.tag_ids.length
          ? 'tag'
          : 'all'
  const tagAria =
    n.tags.length === 0
      ? ''
      : n.tags.length === 1
        ? `con la etiqueta ${n.tags[0]}`
        : `con ${f.tag_match === 'all' ? 'todas' : 'alguna de'} las etiquetas ${n.tags.join(', ')}`
  switch (kind) {
    case 'all':
      return { kind, label: 'Todo el tiempo registrado', short: 'Todo el tiempo', compact: 'Todo', aria: 'Cuenta todo el tiempo registrado', parts }
    case 'project':
      return { kind, label: `Proyecto · ${n.project}`, short: n.project!, compact: n.project!, aria: `Cuenta el tiempo del proyecto ${n.project}`, parts }
    case 'task': {
      const where = n.taskProject ? ` (${n.taskProject})` : ''
      return { kind, label: `Tarea · ${n.task}${where}`, short: n.task!, compact: n.task!, aria: `Cuenta el tiempo de la tarea ${n.task}${where}`, parts }
    }
    case 'tag':
      return { kind, label: `Etiqueta · ${n.tags[0]}`, short: `#${n.tags[0]}`, compact: `#${n.tags[0]}`, aria: `Cuenta el tiempo ${tagAria}`, parts }
    default: {
      const head = n.task ?? n.project
      const label = head ? `${head} · ${tagText}` : tagText
      const firstTag = `#${n.tags[0] ?? ''}`
      const short = head
        ? `${head} · ${firstTag}${n.tags.length > 1 ? ` +${n.tags.length - 1}` : ''}`
        : `${firstTag} +${n.tags.length - 1}`
      const compact = head ? `${head} +${n.tags.length}` : `${firstTag} +${n.tags.length - 1}`
      const subject = n.task ? `de la tarea ${n.task}` : n.project ? `del proyecto ${n.project}` : ''
      const aria = ['Cuenta el tiempo', subject, tagAria].filter(Boolean).join(' ')
      return { kind, label, short, compact, aria, parts }
    }
  }
}

export interface ScopeIdentity {
  /** Badge (emoji or Material icon key) inherited from the project, else the first tag. */
  icon: string | null
  /** Hex color inherited the same way; null when nothing names one. */
  color: string | null
  /** Project swatch for `--cw-project-*` tokens (`slate` without a color). */
  swatch: ProjectColor
  /** Where the identity came from. */
  source: 'project' | 'tag' | 'none'
}

/** Visual identity of a scope: the (task's) project's icon and color, else the first tag's. */
export function scopeIdentity(x: ScopeSource | null | undefined, lk: ScopeLookup): ScopeIdentity {
  const f = resolveFilter(x)
  const projectId = f.project_id ?? (f.task_id ? (lk.task(f.task_id)?.project_id ?? null) : null)
  const project = projectId ? lk.project(projectId) : undefined
  if (project) {
    return { icon: project.icon || null, color: project.color || null, swatch: swatchKey(project.color), source: 'project' }
  }
  for (const id of f.tag_ids) {
    const tag = lk.tag(id)
    if (!tag) continue
    const color = tag.color?.trim() ? tag.color : null
    return { icon: tag.icon || null, color, swatch: color ? swatchKey(color) : 'slate', source: 'tag' }
  }
  return { icon: null, color: null, swatch: 'slate', source: 'none' }
}

export interface ScopeAssignment {
  description: string
  project_id: Uuid | null
  task_id: Uuid | null
  tag_ids: Uuid[]
}

/**
 * Timer / Pomodoro fields that make new time count toward the goal (1-tap
 * launch): the task brings its project, and every tag is applied (an entry with
 * all of them matches both `any` and `all`). Deleted references are dropped.
 * The description is the goal's name (empty for a bare filter or an all-time goal).
 */
export function scopeToAssignment(x: ScopeSource | null | undefined, lk: ScopeLookup): ScopeAssignment {
  const f = resolveFilter(x)
  const task = f.task_id ? lk.task(f.task_id) : undefined
  const projectId = task?.project_id ?? f.project_id
  const project = projectId ? lk.project(projectId) : undefined
  const goalName = x && isGoalLike(x) ? ((x as { name?: unknown }).name as string | undefined) : undefined
  const scoped = !!(task || project || f.tag_ids.length)
  return {
    description: scoped && typeof goalName === 'string' ? goalName.trim() : '',
    project_id: project ? project.id : null,
    task_id: task && (!f.project_id || task.project_id === f.project_id) ? task.id : null,
    tag_ids: f.tag_ids.filter((id) => !!lk.tag(id)),
  }
}

/** Ids a scope references, for catalog checks and prioritised pickers. */
export function scopeRefs(x: ScopeSource | null | undefined): { project_id: Uuid | null; task_id: Uuid | null; tag_ids: Uuid[] } {
  const f = resolveFilter(x)
  return { project_id: f.project_id, task_id: f.task_id, tag_ids: f.tag_ids }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * `{ scope, filter }` to send when saving a goal from a filter the user picked.
 * `filter` is always an object (`{}` = all time) so the server never keeps an
 * older combined filter by mistake (an omitted `filter` with the same `scope`
 * means «unchanged» for older clients); the server collapses it as needed.
 */
export function goalScopeBody(filter: GoalFilter | null | undefined): { scope: GoalScope; filter: GoalFilter } {
  const f = canonicalFilter(filter)
  return { scope: normalizeGoalScope(compactFilter(f)).scope, filter: compactFilter(f) }
}

/**
 * Scope part of a goal PATCH, exactly as the server applies it
 * (`apply_goal_scope_patch`): an explicit `filter` wins; a `scope` alone that
 * differs from the stored one replaces everything; the same `scope` without
 * `filter` keeps the combined filter. The result is normalized.
 */
export function applyGoalPatch<T extends GoalLike>(goal: T, patch: { scope?: GoalScope; filter?: GoalFilter | null } & Record<string, unknown>): T {
  const { scope, filter, ...rest } = patch
  let next = { ...goal, ...rest } as T
  if (isRec(filter)) next = { ...next, filter }
  else if (isRec(scope) && JSON.stringify(scopeToFilter(scope)) !== JSON.stringify(scopeToFilter(goal.scope))) {
    next = { ...next, scope }
    delete (next as { filter?: unknown }).filter
  }
  return normalizeGoal(next)
}
