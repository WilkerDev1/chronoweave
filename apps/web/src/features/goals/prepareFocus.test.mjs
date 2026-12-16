// node --test apps/web/src/features/goals/prepareFocus.test.mjs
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

const F = await import('./prepareFocus.ts')

const goal = (over = {}) => ({
  id: 'g1',
  name: ' Escritura ',
  target_seconds: 3600,
  period: 'daily',
  scope: { type: 'all' },
  archived: false,
  updated_at: '2026-12-16T00:00:00Z',
  ...over,
})
const progress = (remaining, over = {}) => ({
  goal_id: 'g1',
  period_start: '2026-12-16',
  period_end: '2026-12-16',
  actual_seconds: 6000 - remaining,
  target_seconds: 6000,
  progress_ratio: (6000 - remaining) / 6000,
  remaining_seconds: remaining,
  expected_seconds: 0,
  pacing_status: 'behind',
  current_streak: 0,
  best_streak: 0,
  ...over,
})

const catalog = {
  project: (id) => (id === 'p1' ? { id } : undefined),
  task: (id) => (id === 't1' ? { id, project_id: 'p1' } : undefined),
  tag: (id) => (id === 'x' ? { id } : undefined),
}

function harness(over = {}) {
  const log = []
  const config = { focus_seconds: 1500, short_seconds: 300, long_seconds: 900, cycles_per_long_break: 4 }
  const deps = {
    config,
    setConfig: (c) => log.push(['config', c]),
    setDraft: (d) => log.push(['draft', d]),
    setUi: (k, v) => log.push(['ui', k, v]),
    open: () => log.push(['open']),
    catalog,
    pomodoroState: 'ready',
    today: '2026-12-16',
    ...over,
  }
  return { log, deps }
}

test('299/300/1081/5400/5401 s → hidden/5/19/90/hidden', () => {
  assert.equal(F.focusMinutes(299), null)
  assert.equal(F.focusMinutes(300), 5)
  assert.equal(F.focusMinutes(1081), 19)
  assert.equal(F.focusMinutes(5400), 90)
  assert.equal(F.focusMinutes(5401), null)
})

test('residual seconds round up and stay within 5…90', () => {
  assert.equal(F.focusMinutes(301), 6)
  assert.equal(F.focusMinutes(5399), 90)
  assert.equal(F.focusMinutes(Number.NaN), null)
})

test('only active daily or weekly goals with current progress', () => {
  assert.equal(F.goalFocusMinutes(goal(), progress(1081)), 19)
  assert.equal(F.goalFocusMinutes(goal({ period: 'weekly' }), progress(1081)), 19)
  assert.equal(F.goalFocusMinutes(goal({ period: 'monthly' }), progress(1081)), null)
  assert.equal(F.goalFocusMinutes(goal({ period: 'custom' }), progress(1081)), null)
  assert.equal(F.goalFocusMinutes(goal({ archived: true }), progress(1081)), null)
  assert.equal(F.goalFocusMinutes(goal(), undefined), null)
  assert.equal(F.goalFocusMinutes(goal(), progress(1081, { goal_id: 'other' })), null)
  // Progress of a past period is not current.
  assert.equal(F.goalFocusMinutes(goal(), progress(1081, { period_start: '2026-12-15', period_end: '2026-12-15' }), '2026-12-16'), null)
})

test('a met goal (nothing or overtime left) offers nothing', () => {
  assert.equal(F.goalFocusMinutes(goal(), progress(0)), null)
  assert.equal(F.goalFocusMinutes(goal(), progress(-600)), null)
})

test('four scopes: all free, project, task + its project, tag only', () => {
  assert.deepEqual(F.focusAssignment(goal(), catalog), { description: 'Escritura', project_id: null, task_id: null, tag_ids: [] })
  assert.deepEqual(F.focusAssignment(goal({ scope: { type: 'project', id: 'p1' } }), catalog), { description: 'Escritura', project_id: 'p1', task_id: null, tag_ids: [] })
  assert.deepEqual(F.focusAssignment(goal({ scope: { type: 'task', id: 't1' } }), catalog), { description: 'Escritura', project_id: 'p1', task_id: 't1', tag_ids: [] })
  assert.deepEqual(F.focusAssignment(goal({ scope: { type: 'tag', id: 'x' } }), catalog), { description: 'Escritura', project_id: null, task_id: null, tag_ids: ['x'] })
  assert.equal(F.focusAssignment(goal({ scope: { type: 'project', id: 'gone' } }), catalog), null)
  assert.equal(F.focusAssignment(goal({ scope: { type: 'task', id: 'gone' } }), catalog), null)
  assert.equal(F.focusAssignment(goal({ scope: { type: 'tag', id: 'gone' } }), catalog), null)
})

test('prepare keeps breaks and cycles, stores the draft, the tab and opens Timers in order', () => {
  const { log, deps } = harness()
  const r = F.prepareFocus(goal({ scope: { type: 'task', id: 't1' } }), progress(1081), deps)
  assert.equal(r.ok, true)
  assert.equal(r.minutes, 19)
  assert.deepEqual(log, [
    ['config', { focus_seconds: 19 * 60, short_seconds: 300, long_seconds: 900, cycles_per_long_break: 4 }],
    ['draft', { description: 'Escritura', project_id: 'p1', task_id: 't1', tag_ids: [] }],
    ['ui', 'deck.tab', 'pomodoro'],
    ['open'],
  ])
})

test('a running or paused Pomodoro blocks without writing anything', () => {
  for (const state of ['focus', 'focus_paused', 'break', 'break_paused', 'focus_done', 'break_offer']) {
    const { log, deps } = harness({ pomodoroState: state })
    const r = F.prepareFocus(goal(), progress(1081), deps)
    assert.equal(r.ok, false, state)
    assert.equal(r.reason, 'session')
    assert.deepEqual(log, [])
  }
  for (const state of ['ready', 'break_done', null]) assert.equal(F.pomodoroBusy(state), false)
})

test('monthly, completed and missing-scope goals block without writing', () => {
  const cases = [
    [goal({ period: 'monthly' }), progress(1081), 'ineligible'],
    [goal(), progress(0), 'ineligible'],
    [goal(), progress(299), 'ineligible'],
    [goal({ scope: { type: 'project', id: 'gone' } }), progress(1081), 'scope'],
  ]
  for (const [g, p, reason] of cases) {
    const { log, deps } = harness()
    const r = F.prepareFocus(g, p, deps)
    assert.equal(r.ok, false)
    assert.equal(r.reason, reason)
    assert.deepEqual(log, [])
  }
})
