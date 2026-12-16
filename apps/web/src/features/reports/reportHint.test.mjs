// node --test apps/web/src/features/reports/reportHint.test.mjs
// Node ≥ 23.6 strips TypeScript types natively; the hook maps extensionless imports to .ts.
import assert from 'node:assert/strict'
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

const H = await import('./reportHint.ts')

const T0 = Date.parse('2026-12-14T00:00:00Z')
const MIN = 60_000
const iso = (ms) => new Date(ms).toISOString()

/** Completed logged entry; `segs` are [startMin, endMin] offsets from T0 (pauses between them). */
function entry(id, segs, extra = {}) {
  const segments = segs.map(([a, b]) => ({ started_at: iso(T0 + a * MIN), ended_at: iso(T0 + b * MIN) }))
  return {
    id,
    description: '',
    notes: '',
    project_id: null,
    task_id: null,
    tag_ids: [],
    kind: 'logged',
    state: 'completed',
    segments,
    start_time: segments[0].started_at,
    end_time: segments[segments.length - 1].ended_at,
    created_at: iso(T0),
    updated_at: iso(T0),
    attachments: [],
    ...extra,
  }
}

const scope = { from: T0, to: T0 + 7 * 24 * 60 * MIN, projectIds: [], tagIds: [], now: T0 + 8 * 24 * 60 * MIN }

test('15 % exactly does not trigger «Clasificar» (strictly greater)', () => {
  // 5:00 unassigned of 33:20 total = 15.000 %.
  assert.equal(H.shouldClassify(300_000, 2_000_000), false)
})

test('4:59 unassigned never triggers, even above 15 %', () => {
  assert.equal(H.shouldClassify(299_000, 1_868_750), false) // 16 %
  assert.equal(H.shouldClassify(299_999, 600_000), false) // 50 %
})

test('5:00 and 16 % trigger «Clasificar»', () => {
  assert.equal(H.shouldClassify(300_000, 1_875_000), true) // 16 %
})

test('comparison happens before rounding: one ms over 15 % wins', () => {
  assert.equal(H.shouldClassify(300_001, 2_000_000), true)
})

test('no logged time: no hint at all', () => {
  assert.equal(H.pickReportHint(0, 0, null), null)
  assert.equal(H.deriveReportHint([], 0, 0, scope), null)
})

test('priority: classify beats the longest block; otherwise the longest block shows', () => {
  const longest = { entryId: 'a', start: T0, ms: 90 * MIN }
  assert.deepEqual(H.pickReportHint(1_875_000, 300_000, longest), { kind: 'classify', ms: 300_000 })
  assert.deepEqual(H.pickReportHint(2_000_000, 300_000, longest), { kind: 'longest', ms: 90 * MIN, entryId: 'a', start: T0 })
})

test('longest block excludes pauses and is clipped to the range', () => {
  // 60 min, pause, 40 min: the longest continuous segment is 60, not 100.
  const paused = entry('p', [
    [60, 120],
    [130, 170],
  ])
  // Starts 30 min before the range: only 45 of its 75 min count.
  const crossing = entry('c', [[-30, 45]])
  const b = H.longestBlock([paused, crossing], scope)
  assert.equal(b.entryId, 'p')
  assert.equal(b.ms, 60 * MIN)
  const only = H.longestBlock([crossing], scope)
  assert.equal(only.ms, 45 * MIN)
  assert.equal(only.start, T0)
})

test('longest block tie goes to the most recent start', () => {
  const early = entry('early', [[0, 30]])
  const late = entry('late', [[300, 330]])
  assert.equal(H.longestBlock([late, early], scope).entryId, 'late')
  assert.equal(H.longestBlock([early, late], scope).entryId, 'late')
})

test('longest block honours report filters, deleted and planned entries', () => {
  const tagged = entry('t', [[0, 20]], { tag_ids: ['x'] })
  const big = entry('big', [[100, 400]])
  const planned = entry('plan', [[500, 1000]], { kind: 'planned' })
  const gone = entry('gone', [[600, 1200]], { deleted_at: iso(T0) })
  assert.equal(H.longestBlock([tagged, big, planned, gone], scope).entryId, 'big')
  assert.equal(H.longestBlock([tagged, big, planned, gone], { ...scope, tagIds: ['x'] }).entryId, 't')
})

test('unassigned IDs are unique, logged, in range and filtered', () => {
  const a = entry('a', [[0, 10]])
  const b = entry('b', [[20, 30]], { project_id: 'p1' })
  const out = entry('out', [[-100, -50]])
  const plan = entry('plan', [[40, 50]], { kind: 'planned' })
  assert.deepEqual(H.unassignedEntryIds([a, a, b, out, plan], scope), ['a'])
})

test('groups trim and ignore case; empty descriptions read «Sin descripción»', () => {
  const es = [
    entry('1', [[0, 10]], { description: ' Correo ' }),
    entry('2', [[20, 50]], { description: 'correo' }),
    entry('3', [[60, 65]], { description: '   ' }),
    entry('4', [[-10, 5]], { description: '' }),
  ]
  const g = H.groupUnassigned(es, ['1', '2', '3', '4', '2'], scope)
  assert.equal(g.length, 2)
  assert.equal(g[0].label, 'Correo')
  assert.deepEqual(g[0].ids, ['1', '2'])
  assert.equal(g[0].ms, 40 * MIN)
  assert.equal(g[0].crosses, false)
  assert.equal(g[1].label, H.NO_DESCRIPTION)
  assert.equal(g[1].ms, 10 * MIN)
  assert.equal(g[1].crosses, true)
})

test('assignment revalidation skips deleted, reclassified and incompatible tasks', () => {
  const taskProject = (id) => ({ t1: 'p1', t2: 'p2' })[id]
  assert.equal(H.assignBlocker(undefined, 'p1', taskProject), 'missing')
  assert.equal(H.assignBlocker({ kind: 'logged', deleted_at: iso(T0), project_id: null, task_id: null }, 'p1', taskProject), 'missing')
  assert.equal(H.assignBlocker({ kind: 'logged', project_id: 'p9', task_id: null }, 'p1', taskProject), 'reclassified')
  assert.equal(H.assignBlocker({ kind: 'logged', project_id: null, task_id: 't2' }, 'p1', taskProject), 'task')
  assert.equal(H.assignBlocker({ kind: 'logged', project_id: null, task_id: 't1' }, 'p1', taskProject), null)
  assert.equal(H.assignBlocker({ kind: 'logged', project_id: null, task_id: null }, 'p1', taskProject), null)
})

test('undo reverts only entries still holding the assigned project', () => {
  assert.equal(H.canRevert({ project_id: 'p1' }, 'p1'), true)
  assert.equal(H.canRevert({ project_id: 'p2' }, 'p1'), false)
  assert.equal(H.canRevert({ project_id: 'p1', deleted_at: iso(T0) }, 'p1'), false)
  assert.equal(H.canRevert(undefined, 'p1'), false)
})

test('summary distinguishes confirmed, pending and failed', () => {
  assert.equal(H.summaryText({ confirmed: ['a', 'b'], queued: ['c'], failed: ['d'], skipped: [] }), '3 asignadas · 1 pendiente sin conexión · 1 fallida')
  assert.equal(H.summaryText({ confirmed: ['a'], queued: [], failed: [], skipped: ['x', 'y'] }), '1 asignada · 2 omitidas')
})

test('85 % keeps the donut, 86 % switches to the bar, no sum draws nothing', () => {
  assert.equal(H.prefersBar([85, 15]), false)
  assert.equal(H.prefersBar([86, 14]), true)
  assert.equal(H.prefersBar([100]), true)
  assert.equal(H.prefersBar([0, 0]), false)
  assert.equal(H.prefersBar([]), false)
})
