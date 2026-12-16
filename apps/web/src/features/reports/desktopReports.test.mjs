// node --test apps/web/src/features/reports/desktopReports.test.mjs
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

const D = await import('./desktopReports.ts')
const { buildReport, NO_PROJECT } = await import('../../lib/analytics.ts')
const { startOfDay, endOfDay } = await import('../../lib/time.ts')

const MIN = 60_000
const HOUR = 60 * MIN
const iso = (ms) => new Date(ms).toISOString()

/** Completed entry from absolute [startMs, endMs] segments. */
function entry(id, segs, extra = {}) {
  const segments = segs.map(([a, b]) => ({ started_at: iso(a), ended_at: iso(b) }))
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
    created_at: segments[0].started_at,
    updated_at: segments[0].started_at,
    attachments: [],
    ...extra,
  }
}

const NOW = Date.parse('2026-12-31T00:00:00Z')

// ---------------------------------------------------------------- description

test('description filter is a case-insensitive substring match', () => {
  const list = [
    entry('a', [[0, HOUR]], { description: 'Revisión de Informe' }),
    entry('b', [[0, HOUR]], { description: 'informe semanal' }),
    entry('c', [[0, HOUR]], { description: 'Llamada' }),
    entry('d', [[0, HOUR]], { description: '' }),
  ]
  assert.deepEqual(
    D.filterByDescription(list, 'INFORME').map((e) => e.id),
    ['a', 'b'],
  )
  assert.deepEqual(
    D.filterByDescription(list, '  revisión ').map((e) => e.id),
    ['a'],
  )
  assert.equal(D.filterByDescription(list, '').length, 4, 'empty query keeps everything')
  assert.equal(D.filterByDescription(list, '   ').length, 4, 'blank query keeps everything')
  assert.equal(D.filterByDescription(list, 'xyz').length, 0)
})

test('description filter feeds buildReport: total only counts matching entries', () => {
  const tz = 'UTC'
  const t = Date.parse('2026-12-14T09:00:00Z')
  const list = [
    entry('a', [[t, t + HOUR]], { description: 'Informe' }),
    entry('b', [[t + 2 * HOUR, t + 4 * HOUR]], { description: 'Diseño' }),
  ]
  const opts = { fromKey: '2026-12-14', toKey: '2026-12-20', tz, focusMins: 30, projectIds: [], tagIds: [], now: NOW }
  assert.equal(buildReport(D.filterByDescription(list, 'inf'), opts).totalLogged, HOUR)
  assert.equal(buildReport(D.filterByDescription(list, ''), opts).totalLogged, 3 * HOUR)
})

// ---------------------------------------------------------------- Detallado

const names = {
  project: (id) => ({ p1: 'Alfa', p2: 'beta' })[id] ?? 'Sin proyecto',
  tag: (id) => ({ t1: 'urgente', t2: 'cliente' })[id] ?? 'Etiqueta',
}

test('detail rows clip to the range, skip plans and reconcile with «Total registrado»', () => {
  const tz = 'UTC'
  const fromKey = '2026-12-14'
  const toKey = '2026-12-20'
  const from = startOfDay(fromKey, tz)
  const to = endOfDay(toKey, tz)
  const list = [
    // Starts the previous Sunday at 23:00: only the hour after midnight counts.
    entry('edge', [[from - HOUR, from + HOUR]], { project_id: 'p1' }),
    entry('mid', [[from + 10 * HOUR, from + 11 * HOUR], [from + 12 * HOUR, from + 12.5 * HOUR]], { project_id: 'p2', tag_ids: ['t1'] }),
    // Overlaps «mid»: counted in full (non-unique total), like buildReport.
    entry('over', [[from + 10.5 * HOUR, from + 11.5 * HOUR]]),
    entry('plan', [[from + 14 * HOUR, from + 16 * HOUR]], { kind: 'planned' }),
  ]
  const rows = D.detailRows(list, { from, to, projectIds: [], tagIds: [], now: NOW })
  assert.deepEqual(rows.map((r) => r.id).sort(), ['edge', 'mid', 'over'])
  const edge = rows.find((r) => r.id === 'edge')
  assert.equal(edge.ms, HOUR)
  assert.equal(edge.start, from)
  const report = buildReport(list, { fromKey, toKey, tz, focusMins: 30, projectIds: [], tagIds: [], now: NOW })
  assert.equal(D.sumRows(rows), report.totalLogged)
  assert.equal(D.sumRows(rows), 1 * HOUR + 1.5 * HOUR + 1 * HOUR)

  const tagged = D.detailRows(list, { from, to, projectIds: [], tagIds: ['t1'], now: NOW })
  assert.deepEqual(tagged.map((r) => r.id), ['mid'])
})

test('sorting is deterministic: chosen column then ID as tie-break', () => {
  const base = { projectId: null, taskId: null, tagIds: [], start: 0, end: 0, running: false }
  const rows = [
    { ...base, id: 'c', description: 'b', ms: 2 * HOUR, projectId: 'p2', start: 300 },
    { ...base, id: 'a', description: 'B', ms: HOUR, projectId: 'p1', start: 100, tagIds: ['t1'] },
    { ...base, id: 'b', description: 'a', ms: HOUR, projectId: null, start: 200, tagIds: ['t2'] },
    { ...base, id: 'd', description: 'á', ms: 3 * HOUR, projectId: 'p1', start: 100 },
  ]
  const ids = (key, dir) => D.sortRows(rows, key, dir, names).map((r) => r.id)
  assert.deepEqual(ids('duration', 'asc'), ['a', 'b', 'c', 'd'])
  // Descending keeps the ID tie-break ascending.
  assert.deepEqual(ids('duration', 'desc'), ['d', 'c', 'a', 'b'])
  // Accent- and case-insensitive collation: «a» == «á», «b» == «B».
  assert.deepEqual(ids('description', 'asc'), ['b', 'd', 'a', 'c'])
  assert.deepEqual(ids('project', 'asc'), ['a', 'd', 'c', 'b'])
  assert.deepEqual(ids('start', 'asc'), ['a', 'd', 'b', 'c'])
  assert.deepEqual(ids('tags', 'asc'), ['c', 'd', 'b', 'a'])
  // The input is not mutated.
  assert.deepEqual(rows.map((r) => r.id), ['c', 'a', 'b', 'd'])
})

// ---------------------------------------------------------------- Matriz semanal

test('matrix splits at local midnight and its footer matches «Total registrado»', () => {
  const tz = 'America/Santo_Domingo' // UTC-4, no DST
  const fromKey = '2026-12-14' // Monday
  const toKey = '2026-12-20'
  const mon = startOfDay(fromKey, tz)
  const list = [
    // Monday 22:30 → Tuesday 01:15 local: 1:30 Monday + 1:15 Tuesday.
    entry('night', [[mon + 22.5 * HOUR, mon + 25.25 * HOUR]], { project_id: 'p1' }),
    entry('noproj', [[mon + 48 * HOUR + 9 * HOUR, mon + 48 * HOUR + 9 * HOUR + 20 * MIN + 1234]]),
    entry('plan', [[mon + 8 * HOUR, mon + 12 * HOUR]], { kind: 'planned', project_id: 'p1' }),
    entry('p2', [[mon + 3 * 24 * HOUR + 8 * HOUR, mon + 3 * 24 * HOUR + 10 * HOUR]], { project_id: 'p2' }),
  ]
  const scope = { fromKey, toKey, tz, weekStart: 1, projectIds: [], tagIds: [], now: NOW }
  const weeks = D.weeklyMatrices(list, scope)
  assert.equal(weeks.length, 1)
  const [w] = weeks
  assert.equal(w.weekStart, '2026-12-14')
  assert.ok(w.days.every((d) => d.inRange))
  const p1 = w.rows.find((r) => r.projectId === 'p1')
  assert.equal(p1.cells[0], 1.5 * HOUR)
  assert.equal(p1.cells[1], 1.25 * HOUR)
  assert.equal(p1.total, 2.75 * HOUR, 'the plan on p1 is excluded')
  // «Sin proyecto» row exists and sorts last; seconds are not rounded away.
  assert.equal(w.rows.at(-1).projectId, NO_PROJECT)
  assert.equal(w.rows.at(-1).cells[2], 20 * MIN + 1234)
  // Footer = sum of rows per day = «Total registrado».
  const report = buildReport(list, { fromKey, toKey, tz, focusMins: 30, projectIds: [], tagIds: [], now: NOW })
  assert.equal(w.total, report.totalLogged)
  for (let i = 0; i < 7; i++) assert.equal(w.totals[i], w.rows.reduce((acc, r) => acc + r.cells[i], 0))
  // And the detail sum reconciles too.
  const rows = D.detailRows(list, { from: startOfDay(fromKey, tz), to: endOfDay(toKey, tz), projectIds: [], tagIds: [], now: NOW })
  assert.equal(D.sumRows(rows), w.total)
})

test('a month renders one matrix per week, out-of-range days dimmed and excluded', () => {
  const tz = 'UTC'
  const fromKey = '2026-12-01' // Tuesday
  const toKey = '2026-12-31' // Thursday
  const list = [
    // Monday 30 Nov is outside the range: excluded even though its week is shown.
    entry('nov', [[Date.parse('2026-11-30T10:00:00Z'), Date.parse('2026-11-30T12:00:00Z')]], { project_id: 'p1' }),
    // Crosses midnight from 31 Dec into 1 Jan: only the December part counts.
    entry('nye', [[Date.parse('2026-12-31T23:00:00Z'), Date.parse('2027-01-01T01:00:00Z')]], { project_id: 'p1' }),
    entry('mid', [[Date.parse('2026-12-16T09:00:00Z'), Date.parse('2026-12-16T10:00:00Z')]], { project_id: 'p2' }),
  ]
  const weeks = D.weeklyMatrices(list, { fromKey, toKey, tz, weekStart: 1, projectIds: [], tagIds: [], now: Date.parse('2027-01-05T00:00:00Z') })
  assert.equal(weeks.length, 5)
  assert.equal(weeks[0].weekStart, '2026-11-30')
  assert.equal(weeks[0].days[0].inRange, false)
  assert.equal(weeks[0].days[1].inRange, true)
  assert.equal(weeks[0].total, 0, 'November time is excluded')
  const last = weeks.at(-1)
  assert.equal(last.weekStart, '2026-12-28')
  assert.deepEqual(last.days.map((d) => d.inRange), [true, true, true, true, false, false, false])
  assert.equal(last.totals[3], HOUR)
  assert.equal(last.totals[4], 0)
  const sum = weeks.reduce((acc, w) => acc + w.total, 0)
  const report = buildReport(list, { fromKey, toKey, tz, focusMins: 30, projectIds: [], tagIds: [], now: Date.parse('2027-01-05T00:00:00Z') })
  assert.equal(sum, report.totalLogged)
  assert.equal(sum, 2 * HOUR)
})

test('matrix keeps real instants across a daylight-saving change', () => {
  const tz = 'America/New_York' // 1 Nov 2026: 02:00 EDT → 01:00 EST (25 h day)
  const fromKey = '2026-11-01'
  const toKey = '2026-11-01'
  const start = startOfDay(fromKey, tz)
  const end = endOfDay(fromKey, tz)
  assert.equal(end - start, 25 * HOUR)
  const list = [entry('long', [[start, end]], { project_id: 'p1' })]
  const [w] = D.weeklyMatrices(list, { fromKey, toKey, tz, weekStart: 0, projectIds: [], tagIds: [], now: NOW })
  assert.equal(w.total, 25 * HOUR)
  assert.equal(w.totals[0], 25 * HOUR)
})

test('Sunday-first weeks and ISO week labels', () => {
  assert.equal(D.isoWeek('2026-12-14'), 51)
  assert.equal(D.isoWeek('2026-12-20'), 51)
  assert.equal(D.isoWeek('2027-01-01'), 53)
  assert.equal(D.isoWeek('2026-01-01'), 1)
  assert.equal(D.weekNumberOf('2026-12-13'), 51, 'Sunday-first week 13–19 Dec reads as S51')
  const weeks = D.weeklyMatrices([], { fromKey: '2026-12-14', toKey: '2026-12-20', tz: 'UTC', weekStart: 0, projectIds: [], tagIds: [], now: NOW })
  assert.equal(weeks.length, 2)
  assert.equal(weeks[0].weekStart, '2026-12-13')
  assert.equal(weeks[0].days[0].inRange, false)
})
