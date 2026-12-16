// node --test apps/web/src/lib/scope.test.mjs
// Goal scopes (Metas × Proyectos × Etiquetas): Rust/TS parity, unique-time
// progress, live progress, offline goal state, wear snapshot and the
// navigation intent bus. Same loader trick as timer.test.mjs.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.{1,2}\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      try {
        return next(`${specifier}.ts`, context)
      } catch {
        /* fall through */
      }
    }
    return next(specifier, context)
  },
})

const mem = new Map()
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => void mem.set(k, String(v)),
  removeItem: (k) => void mem.delete(k),
}

const S = await import('./scope.ts')
const A = await import('./analytics.ts')
const G = await import('./goalState.ts')
const N = await import('./navigation.ts')
const W = await import('./wearBridge.ts')
const { normalizeGoals } = await import('./normalize.ts')
const { localBackend } = await import('./localBackend.ts')

const TABLE = JSON.parse(readFileSync(new URL('../../../../crates/tracker-core/tests/fixtures/goal_scope_parity.json', import.meta.url), 'utf8'))

const MIN = 60_000
const HOUR = 60 * MIN
const iso = (ms) => new Date(ms).toISOString()
const P = '11111111-1111-4111-8111-111111111111'
const Q = '22222222-2222-4222-8222-222222222222'
const T = '33333333-3333-4333-8333-333333333333'
const TA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

let seq = 0
function logged(fromMs, toMs, extra = {}) {
  const state = toMs == null ? 'running' : 'completed'
  return {
    id: `e${++seq}`,
    description: '',
    notes: '',
    project_id: null,
    task_id: null,
    tag_ids: [],
    kind: 'logged',
    state,
    segments: [{ started_at: iso(fromMs), ended_at: toMs == null ? null : iso(toMs) }],
    start_time: iso(fromMs),
    end_time: toMs == null ? null : iso(toMs),
    created_at: iso(fromMs),
    updated_at: iso(fromMs),
    attachments: [],
    ...extra,
  }
}

const goal = (scope, filter, extra = {}) => ({
  id: 'g1',
  name: 'Meta',
  target_seconds: 2 * 3600,
  period: 'daily',
  scope,
  ...(filter !== undefined ? { filter } : {}),
  archived: false,
  updated_at: iso(0),
  ...extra,
})

const catalog = {
  clients: [],
  projects: [
    { id: P, name: 'Tesis', color: '#315F4B', icon: '📚', pinned: false, archived: false },
    { id: Q, name: 'Casa', color: '#943B20', pinned: false, archived: false },
  ],
  tasks: [{ id: T, project_id: P, name: 'Capítulo 1', completed: false, archived: false }],
  tags: [
    { id: TA, name: 'deep', color: '#5A4FCF', icon: 'bolt', archived: false },
    { id: TB, name: 'lectura', archived: false },
  ],
  quick_activities: [],
}
const lk = {
  project: (id) => catalog.projects.find((p) => p.id === id),
  task: (id) => catalog.tasks.find((t) => t.id === id),
  tag: (id) => catalog.tags.find((t) => t.id === id),
}

// --------------------------------------------------------------- Rust parity

test('normalizeGoalScope follows the shared Rust parity table', () => {
  assert.ok(TABLE.normalize.length >= 10)
  for (const c of TABLE.normalize) {
    const r = S.normalizeGoalScope(c.filter)
    assert.deepEqual(r.scope, c.scope, JSON.stringify(c))
    assert.deepEqual(r.filter, c.filter_out, JSON.stringify(c))
    // normalizeGoal is idempotent and keeps scope/filter in step.
    const g = S.normalizeGoal(goal({ type: 'all' }, c.filter))
    assert.deepEqual(g.scope, c.scope)
    assert.deepEqual(g.filter ?? null, c.filter_out)
    assert.deepEqual(S.normalizeGoal(g), g)
  }
})

test('goalMatchesEntry follows the shared Rust parity table', () => {
  for (const c of TABLE.matches) {
    assert.equal(S.goalMatchesEntry(c.goal, c.entry), c.expected, JSON.stringify(c))
  }
  // Legacy single scopes never grow a filter; malformed scopes read as all time.
  for (const scope of [{ type: 'all' }, { type: 'project', id: P }, { type: 'task', id: T }, { type: 'tag', id: TA }]) {
    const g = S.normalizeGoal(goal(scope))
    assert.deepEqual(g.scope, scope)
    assert.equal('filter' in g, false)
  }
  assert.deepEqual(S.effectiveGoalFilter({ scope: 'all' }), { project_id: null, task_id: null, tag_ids: [], tag_match: 'any' })
})

test('goalScopeBody always sends a filter object; applyGoalPatch mirrors the server PATCH', () => {
  assert.deepEqual(S.goalScopeBody({ project_id: P }), { scope: { type: 'project', id: P }, filter: { project_id: P } })
  assert.deepEqual(S.goalScopeBody(null), { scope: { type: 'all' }, filter: {} })
  const combined = S.normalizeGoal(goal({ type: 'all' }, { project_id: P, tag_ids: [TA] }))
  // Same scope without filter (older client): the combined filter stays.
  const renamed = S.applyGoalPatch(combined, { name: 'Otra', scope: { type: 'project', id: P } })
  assert.equal(renamed.name, 'Otra')
  assert.deepEqual(renamed.filter, { project_id: P, tag_ids: [TA] })
  // A different scope replaces everything.
  const moved = S.applyGoalPatch(combined, { scope: { type: 'project', id: Q } })
  assert.deepEqual([moved.scope, 'filter' in moved], [{ type: 'project', id: Q }, false])
  // An explicit filter wins; `{}` clears to all time.
  const cleared = S.applyGoalPatch(combined, { filter: {} })
  assert.deepEqual([cleared.scope, 'filter' in cleared], [{ type: 'all' }, false])
})

// ------------------------------------------------------- unique-time progress

test('computeGoalProgress counts overlapping matching timers once (Rust parity)', () => {
  const tz = 'UTC'
  const day = Date.parse('2026-03-05T00:00:00Z')
  const now = day + 12 * HOUR
  const entries = [
    logged(day + 9 * HOUR, day + 10 * HOUR, { project_id: P }),
    logged(day + 9 * HOUR, day + 10 * HOUR),
    logged(day + 9.5 * HOUR, day + 10.5 * HOUR, { project_id: P }),
  ]
  assert.equal(A.computeGoalProgress(goal({ type: 'all' }), entries, tz, 1, now).actual_seconds, 5400)
  assert.equal(A.computeGoalProgress(goal({ type: 'project', id: P }), entries, tz, 1, now).actual_seconds, 5400)
  const apart = [logged(day + 8 * HOUR, day + 9 * HOUR), logged(day + 10 * HOUR, day + 11 * HOUR)]
  assert.equal(A.computeGoalProgress(goal({ type: 'all' }), apart, tz, 1, now).actual_seconds, 7200)
  // Combined filters, same numbers as tracker-core `goal_progress_honours_combined_filters`.
  const tagged = [
    logged(day + 8 * HOUR, day + 9 * HOUR, { project_id: P, tag_ids: [TA] }),
    logged(day + 9 * HOUR, day + 10 * HOUR, { project_id: P, tag_ids: [TA, TB] }),
    logged(day + 10 * HOUR, day + 11 * HOUR, { project_id: Q, tag_ids: [TA, TB] }),
    logged(day + 11 * HOUR, day + 12 * HOUR, { project_id: P }),
  ]
  const at = day + 13 * HOUR
  const pa = S.normalizeGoal(goal({ type: 'all' }, { project_id: P, tag_ids: [TA] }))
  assert.equal(A.computeGoalProgress(pa, tagged, tz, 1, at).actual_seconds, 7200)
  const any = S.normalizeGoal(goal({ type: 'all' }, { tag_ids: [TA, TB] }))
  assert.equal(A.computeGoalProgress(any, tagged, tz, 1, at).actual_seconds, 3 * 3600)
  const all = S.normalizeGoal(goal({ type: 'all' }, { tag_ids: [TA, TB], tag_match: 'all' }))
  assert.equal(A.computeGoalProgress(all, tagged, tz, 1, at).actual_seconds, 7200)
})

test('liveGoalProgress ticks with running timers without double counting', () => {
  const tz = 'UTC'
  const day = Date.parse('2026-03-05T00:00:00Z')
  const progressAt = day + 10 * HOUR
  const g = goal({ type: 'project', id: P })
  // Two timers on the project, both running since 9:00 → base at 10:00 = 1 h unique.
  const t1 = logged(day + 9 * HOUR, null, { project_id: P })
  const t2 = logged(day + 9 * HOUR, null, { project_id: P })
  const other = logged(day + 9 * HOUR, null, { project_id: Q })
  const base = A.computeGoalProgress(g, [t1, t2, other], tz, 1, progressAt)
  assert.equal(base.actual_seconds, 3600)
  // Half an hour later: +30 min (not +60, and the other project adds nothing).
  const now = progressAt + 30 * MIN
  const live = A.liveGoalProgress(g, base, [t1, t2, other], tz, 1, now, progressAt)
  assert.equal(live.actual_seconds, 5400)
  assert.equal(live.remaining_seconds, 1800)
  // Same answer as recomputing everything at `now`.
  assert.equal(A.computeGoalProgress(g, [t1, t2, other], tz, 1, now).actual_seconds, 5400)
  // Reaching the target turns it «met» and extends the streak once.
  const met = A.liveGoalProgress(g, base, [t1, t2], tz, 1, progressAt + HOUR, progressAt)
  assert.equal(met.pacing_status, 'met')
  assert.equal(met.current_streak, base.current_streak + 1)
  // No running timer, nothing new: the base comes back untouched.
  assert.equal(A.liveGoalProgress(g, base, [], tz, 1, progressAt, progressAt), base)
  // Paused timers add nothing.
  const paused = { ...t1, state: 'paused', segments: [{ started_at: t1.start_time, ended_at: iso(progressAt) }] }
  assert.equal(A.liveGoalProgress(g, base, [paused], tz, 1, now, progressAt).actual_seconds, 3600)
  // A base from another period (yesterday) is ignored: computed from what is given.
  const tomorrow = day + 24 * HOUR + HOUR
  const fresh = A.liveGoalProgress(g, base, [logged(day + 24 * HOUR, null, { project_id: P })], tz, 1, tomorrow, progressAt)
  assert.equal(fresh.actual_seconds, 3600)
  // No base (goal created offline): computed from the entries.
  assert.equal(A.liveGoalProgress(g, undefined, [t1, t2], tz, 1, now).actual_seconds, 5400)
})

// -------------------------------------------------------------- presentation

test('describeScope names every kind of scope', () => {
  assert.equal(S.describeScope(goal({ type: 'all' }), lk).label, 'Todo el tiempo registrado')
  assert.equal(S.describeScope(goal({ type: 'all' }), lk).compact, 'Todo')
  assert.equal(S.describeScope(goal({ type: 'project', id: P }), lk).label, 'Proyecto · Tesis')
  assert.equal(S.describeScope(goal({ type: 'task', id: T }), lk).label, 'Tarea · Capítulo 1 (Tesis)')
  assert.equal(S.describeScope(goal({ type: 'tag', id: TA }), lk).short, '#deep')
  const d = S.describeScope({ project_id: P, tag_ids: [TA, TB], tag_match: 'all' }, lk)
  assert.equal(d.kind, 'combined')
  assert.equal(d.label, 'Tesis · #deep y #lectura')
  assert.equal(d.short, 'Tesis · #deep +1')
  assert.equal(d.compact, 'Tesis +2')
  assert.match(d.aria, /proyecto Tesis con todas las etiquetas deep, lectura/)
  assert.deepEqual(d.parts, ['Tesis', '#deep', '#lectura'])
  assert.equal(S.describeScope({ tag_ids: [TA, TB] }, lk).label, '#deep o #lectura')
  assert.equal(S.describeScope({ project_id: 'gone' }, lk).short, 'Proyecto eliminado')
})

test('scopeIdentity inherits project (via task) then tag identity', () => {
  assert.deepEqual(S.scopeIdentity({ task_id: T, tag_ids: [TA] }, lk), { icon: '📚', color: '#315F4B', swatch: S.scopeIdentity(goal({ type: 'project', id: P }), lk).swatch, source: 'project' })
  const tag = S.scopeIdentity({ tag_ids: [TA, TB] }, lk)
  assert.equal(tag.source, 'tag')
  assert.equal(tag.icon, 'bolt')
  assert.equal(tag.color, '#5A4FCF')
  assert.deepEqual(S.scopeIdentity({ tag_ids: [TB] }, lk), { icon: null, color: null, swatch: 'slate', source: 'tag' })
  assert.deepEqual(S.scopeIdentity(goal({ type: 'all' }), lk), { icon: null, color: null, swatch: 'slate', source: 'none' })
})

test('scopeToAssignment turns a goal into timer fields that count toward it', () => {
  const g = S.normalizeGoal(goal({ type: 'all' }, { task_id: T, tag_ids: [TA, TB], tag_match: 'all' }, { name: ' Escribir tesis ' }))
  const a = S.scopeToAssignment(g, lk)
  assert.deepEqual(a, { description: 'Escribir tesis', project_id: P, task_id: T, tag_ids: [TA, TB] })
  const entry = { project_id: a.project_id, task_id: a.task_id, tag_ids: a.tag_ids }
  assert.equal(S.goalMatchesEntry(g, entry), true)
  assert.deepEqual(S.scopeToAssignment(goal({ type: 'all' }), lk), { description: '', project_id: null, task_id: null, tag_ids: [] })
  // Deleted references are dropped instead of failing the start.
  assert.deepEqual(S.scopeToAssignment({ project_id: 'gone', tag_ids: [TA, 'gone-tag'] }, lk), { description: '', project_id: null, task_id: null, tag_ids: [TA] })
})

test('normalizeGoals sanitises filters from the server or the cache', () => {
  const list = normalizeGoals([
    goal({ type: 'all' }, { project_id: P, tag_ids: [TA, TA, 7] }),
    goal({ type: 'tag', id: TA }, null, { id: 'g2' }),
    goal({ type: 'project', id: P }, 'nope', { id: 'g3' }),
    { id: 'bad', name: 'x' },
  ])
  assert.equal(list.length, 3)
  assert.deepEqual(list[0].scope, { type: 'project', id: P })
  assert.deepEqual(list[0].filter, { project_id: P, tag_ids: [TA] })
  assert.equal('filter' in list[1], false)
  assert.equal('filter' in list[2], false)
})

// ------------------------------------------------------ offline goal state

test('offline saveGoal state: temp insert, server id adoption (ids + refs) and delete cleanup', () => {
  const tmpGoal = 'tmp-goal-1'
  const tmpProject = 'tmp-project-1'
  const body = { name: 'Tesis + deep', target_seconds: 3600, period: 'weekly', scope: { type: 'all' }, filter: { project_id: tmpProject, tag_ids: [TA, 'tmp-tag-1'] } }
  const g = G.optimisticGoal(tmpGoal, body, iso(0))
  assert.equal(g.id, tmpGoal)
  assert.deepEqual(g.scope, { type: 'project', id: tmpProject })
  assert.equal(g._pending, true)
  let goals = G.upsertGoal([goal({ type: 'tag', id: TA }, undefined, { id: 'other' })], g)
  assert.deepEqual(goals.map((x) => x.id), ['other', tmpGoal])
  let progress = { [tmpGoal]: { goal_id: tmpGoal, actual_seconds: 60 }, other: { goal_id: 'other', actual_seconds: 1 } }

  // The project created offline gets its id: scope and filter follow.
  goals = G.remapGoalIds(goals, tmpProject, 'srv-project')
  assert.deepEqual(goals[1].scope, { type: 'project', id: 'srv-project' })
  assert.equal(goals[1].filter.project_id, 'srv-project')
  goals = G.remapGoalIds(goals, 'tmp-tag-1', 'srv-tag')
  assert.deepEqual(goals[1].filter.tag_ids, [TA, 'srv-tag'])
  // Then the goal itself; its progress moves along.
  goals = G.remapGoalIds(goals, tmpGoal, 'srv-goal')
  progress = G.remapProgressIds(progress, tmpGoal, 'srv-goal')
  assert.equal(goals[1].id, 'srv-goal')
  assert.equal(progress['srv-goal'].goal_id, 'srv-goal')
  assert.equal(tmpGoal in progress, false)
  // Unrelated ids leave the array untouched (no re-render).
  assert.equal(G.remapGoalIds(goals, 'tmp-x', 'y'), goals)
  // The server answer replaces the optimistic copy.
  const server = { ...goals[1], revision: 1 }
  delete server._pending
  goals = G.upsertGoal(goals, server, tmpGoal)
  assert.equal(goals.filter((x) => x.id === 'srv-goal').length, 1)

  // Deleting prunes the stale progress too.
  const after = G.withoutGoal(goals, progress, 'srv-goal')
  assert.deepEqual(after.goals.map((x) => x.id), ['other'])
  assert.deepEqual(Object.keys(after.progress), ['other'])
  assert.equal(G.withoutGoal(after.goals, after.progress, 'nope').progress, after.progress)

  // PATCH optimistic copy follows the server rules.
  const patched = G.patchedGoal(server, { filter: { project_id: 'srv-project' } })
  assert.deepEqual([patched.scope, 'filter' in patched], [{ type: 'project', id: 'srv-project' }, false])
})

test('local backend validates goal references and normalizes scope ↔ filter like the server', async () => {
  localBackend.reset()
  const req = (m, p, body) => localBackend.request(m, p, { body })
  const p = await req('POST', '/projects', { name: 'Tesis' })
  const q = await req('POST', '/projects', { name: 'Casa' })
  const t = await req('POST', '/tasks', { name: 'Cap 1', project_id: p.id })
  const a = await req('POST', '/tags', { name: 'deep' })
  const b = await req('POST', '/tags', { name: 'lectura' })
  const g = await req('POST', '/goals', { name: 'Combinada', target_seconds: 3600, period: 'daily', scope: { type: 'all' }, filter: { project_id: p.id, tag_ids: [a.id, b.id] } })
  assert.deepEqual(g.scope, { type: 'project', id: p.id })
  assert.deepEqual(g.filter, { project_id: p.id, tag_ids: [a.id, b.id] })
  const single = await req('POST', '/goals', { name: 'Una', target_seconds: 60, period: 'daily', scope: { type: 'all' }, filter: { tag_ids: [b.id] } })
  assert.deepEqual([single.scope, 'filter' in single], [{ type: 'tag', id: b.id }, false])
  await assert.rejects(req('POST', '/goals', { name: 'X', target_seconds: 60, period: 'daily', scope: { type: 'all' }, filter: { tag_ids: [a.id, 'nope'] } }), /Etiqueta desconocida/)
  await assert.rejects(req('POST', '/goals', { name: 'X', target_seconds: 60, period: 'daily', scope: { type: 'all' }, filter: { project_id: q.id, task_id: t.id, tag_ids: [a.id] } }), /no pertenece/)
  // Project + task without tags collapses to the task (its project is implied), as on the server.
  const taskOnly = await req('POST', '/goals', { name: 'T', target_seconds: 60, period: 'daily', scope: { type: 'all' }, filter: { project_id: p.id, task_id: t.id } })
  assert.deepEqual([taskOnly.scope, 'filter' in taskOnly], [{ type: 'task', id: t.id }, false])
  await assert.rejects(req('POST', '/goals', { name: 'X', target_seconds: 60, period: 'daily', scope: { type: 'all' }, filter: { tag_ids: [a.id, a.id] } }), /repetidas/)
  await assert.rejects(req('POST', '/goals', { name: 'X', target_seconds: 60, period: 'daily', scope: { type: 'project', id: 'ghost' } }), /Proyecto desconocido/)
  // PATCH: same scope keeps the filter; another scope drops it.
  const renamed = await req('PATCH', `/goals/${g.id}`, { name: 'Renombrada', scope: { type: 'project', id: p.id } })
  assert.deepEqual(renamed.filter, { project_id: p.id, tag_ids: [a.id, b.id] })
  const moved = await req('PATCH', `/goals/${g.id}`, { scope: { type: 'project', id: q.id } })
  assert.deepEqual([moved.scope, 'filter' in moved], [{ type: 'project', id: q.id }, false])
  // Progress counts unique time for the combined goal.
  await req('PATCH', `/goals/${g.id}`, { filter: { project_id: p.id, tag_ids: [a.id, b.id] } })
  const now = Date.now()
  const mk = (tags) => req('POST', '/entries', { kind: 'logged', project_id: p.id, tag_ids: tags, start_time: iso(now - 40 * MIN), end_time: iso(now - 10 * MIN) })
  await mk([a.id])
  await mk([b.id])
  const progress = await req('GET', '/goals/progress')
  assert.equal(progress.find((x) => x.goal_id === g.id).actual_seconds, 30 * 60)
  localBackend.reset()
})

// ---------------------------------------------------------- wear snapshot

test('offline wear snapshot carries combined scopes, prioritises goal catalog and never uses a scoped daily target', () => {
  const now = Date.now()
  const many = Array.from({ length: 14 }, (_, i) => ({ id: `p${i}`, name: `A${String(i).padStart(2, '0')}`, color: '#123456', pinned: false, archived: false }))
  const cat = { ...catalog, projects: [...many, { id: 'pz', name: 'Zeta', color: '#654321', pinned: false, archived: false }] }
  const combined = S.normalizeGoal(goal({ type: 'all' }, { project_id: 'pz', tag_ids: [TA, TB], tag_match: 'all' }, { id: 'gc', name: 'Zeta profunda' }))
  const scopedDaily = goal({ type: 'tag', id: TB }, undefined, { id: 'gd', name: 'Leer' })
  const offlineNew = goal({ type: 'project', id: 'pz' }, undefined, { id: 'tmp-g', name: 'Nueva', period: 'weekly' })
  const running = logged(now - 30 * MIN, null, { project_id: 'pz', tag_ids: [TA, TB] })
  const snap = W.buildOfflineWearSnapshot({
    now,
    timers: [running],
    entries: [],
    catalog: cat,
    goals: [offlineNew, scopedDaily, combined],
    progress: {},
    tz: 'UTC',
    weekStart: 1,
    pendingOps: 1,
    idMap: {},
    pendingRefs: [],
  })
  assert.equal(snap.daily_goal_target_ms, undefined, 'a scoped daily goal is not «today»')
  // Order: daily before weekly; within daily, by name (both scoped).
  assert.deepEqual(snap.goals_summary.map((x) => x.id), ['gd', 'gc', 'tmp-g'])
  const gc = snap.goals_summary[1]
  assert.deepEqual(gc.scope, { type: 'project', id: 'pz' })
  assert.equal(gc.project_id, 'pz')
  assert.deepEqual(gc.tag_ids, [TA, TB])
  assert.equal(gc.tag_match, 'all')
  assert.equal(gc.actual_ms, 30 * MIN, 'computed locally for a goal without server progress')
  assert.equal('tag_ids' in snap.goals_summary[0], false, 'single scopes carry only `scope`')
  assert.equal(snap.goals_summary[2].actual_ms, 30 * MIN)
  // The goal's project claims a Quick Start slot; the list stays alphabetical.
  assert.equal(snap.projects.length, 12)
  assert.ok(snap.projects.some((p) => p.id === 'pz'))
  const names = snap.projects.map((p) => p.name.toLowerCase())
  assert.deepEqual(names, [...names].sort((x, y) => x.localeCompare(y)))
  // An all-time daily goal still fills the target.
  const withAll = W.buildOfflineWearSnapshot({ now, timers: [], entries: [], catalog, goals: [goal({ type: 'all' }, undefined, { id: 'ga' })], progress: {}, pendingOps: 0, idMap: {}, pendingRefs: [] })
  assert.equal(withAll.daily_goal_target_ms, 2 * 3600 * 1000)
  assert.equal(withAll.goals_summary.length, 0, 'no progress and no timezone: nothing to show')
})

// ------------------------------------------------------- navigation intents

test('navigation intents are one-shot, per route, and reach mounted listeners', () => {
  assert.equal(N.consumeNavIntent('reports'), null)
  const stored = N.navigateWithIntent({ route: 'reports', projectIds: [P], tagIds: [TA], from: '2026-12-01', toDate: '2026-12-15' })
  assert.deepEqual(N.peekNavIntent('reports'), stored)
  assert.equal(N.consumeNavIntent('journal'), null, 'other routes see nothing')
  assert.deepEqual(N.consumeNavIntent('reports'), { route: 'reports', projectIds: [P], tagIds: [TA], from: '2026-12-01', toDate: '2026-12-15' })
  assert.equal(N.consumeNavIntent('reports'), null, 'consumed once')

  // A newer intent replaces an unconsumed one for the same route.
  N.navigateWithIntent({ route: 'deck', tab: 'timers' })
  N.navigateWithIntent({ route: 'deck', tab: 'pomodoro', focusTimerId: 'e1' })
  assert.deepEqual(N.consumeNavIntent('deck'), { route: 'deck', tab: 'pomodoro', focusTimerId: 'e1' })

  // Listeners hear stored intents (what `useNavIntent` subscribes to).
  const heard = []
  const off = N.onNavIntent((route) => heard.push([route, N.consumeNavIntent(route)]))
  N.navigateWithIntent({ route: 'goals', createFilter: { project_id: P, tag_ids: [TA] } })
  N.navigateWithIntent({ route: 'calendar', dateKey: '2026-12-16', editEntryId: 'e9' })
  N.navigateWithIntent({ route: 'journal', projectId: null, taskId: T, tagIds: [] })
  off()
  N.navigateWithIntent({ route: 'goals', highlightGoalId: 'g1' })
  assert.deepEqual(heard.map(([r]) => r), ['goals', 'calendar', 'journal'])
  assert.deepEqual(heard[0][1].createFilter, { project_id: P, tag_ids: [TA] })
  assert.equal(heard[2][1].taskId, T)
  assert.deepEqual(N.consumeNavIntent('goals'), { route: 'goals', highlightGoalId: 'g1' })
  N.navigateWithIntent({ route: 'calendar' })
  N.clearNavIntents()
  assert.equal(N.consumeNavIntent('calendar'), null)
  assert.equal(N.NAV_ROUTE_HASH.goals, '#/objetivos')
})
