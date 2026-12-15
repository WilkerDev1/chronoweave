// node --test apps/web/src/components/dials/dialMath.test.mjs
// Node ≥ 23.6 strips TypeScript types natively. The source uses bundler-style
// extensionless imports, so a tiny synchronous resolve hook maps them to .ts.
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

const M = await import('./dialMath.ts')
const T = await import('../../lib/time.ts')

const PI = Math.PI
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`)
const SD = 'America/Santo_Domingo'
const NY = 'America/New_York'

test('angleAt: clockwise from 12 o’clock, θ = atan2(x − cx, cy − y)', () => {
  close(M.angleAt(100, 0, 100, 100), 0) // 12
  close(M.angleAt(200, 100, 100, 100), PI / 2) // 3
  close(M.angleAt(100, 200, 100, 100), PI) // 6
  close(M.angleAt(0, 100, 100, 100), (3 * PI) / 2) // 9
  const a = M.angleAt(99.999, 0, 100, 100)
  assert.ok(a > 1.99 * PI && a < 2 * PI, 'just left of 12 stays below 2π')
})

test('clientToSvg applies the inverse screen CTM', () => {
  // Screen CTM: scale 2, translate (10, 20) → inverse scale .5, translate (−5, −10).
  const svg = { getScreenCTM: () => ({ inverse: () => ({ a: 0.5, b: 0, c: 0, d: 0.5, e: -5, f: -10 }) }) }
  assert.deepEqual(M.clientToSvg(svg, 210, 220), { x: 100, y: 100 })
  assert.equal(M.clientToSvg({ getScreenCTM: () => null }, 1, 1), null)
  assert.equal(M.clientToSvg(null, 1, 1), null)
})

test('normalizeDelta maps to (−π, π]', () => {
  close(M.normalizeDelta(0), 0)
  close(M.normalizeDelta(PI), PI)
  close(M.normalizeDelta(-PI), PI)
  close(M.normalizeDelta((3 * PI) / 2), -PI / 2)
  close(M.normalizeDelta((-3 * PI) / 2), PI / 2)
  close(M.normalizeDelta(5 * PI), PI)
  close(M.normalizeDelta(-2 * PI + 0.1), 0.1)
  for (let d = -20; d <= 20; d += 0.37) {
    const n = M.normalizeDelta(d)
    assert.ok(n > -PI && n <= PI + 1e-12)
  }
})

test('pointAt / valueToAngle / chordDistance round-trip', () => {
  const p = M.pointAt(150, 150, 100, PI / 2)
  close(p.x, 250)
  close(p.y, 150)
  close(M.angleAt(p.x, p.y, 150, 150), PI / 2)
  close(M.valueToAngle(180, 720), PI / 2)
  close(M.valueToAngle(-180, 720), (3 * PI) / 2)
  close(M.valueToAngle(1440, 1440), 0)
  close(M.chordDistance(100, 0, PI), 200)
  close(M.chordDistance(100, 0.1, 2 * PI - 0.1), 2 * 100 * Math.sin(0.1))
  assert.match(M.arcPath(100, 100, 50, 0, PI / 2), /^M 100 50 A 50 50 0 0 1 150 100$/)
  assert.match(M.arcPath(100, 100, 50, 0, (3 * PI) / 2), / 0 1 1 /)
})

test('accumulator crosses 12 o’clock with zero jumps (forward and back)', () => {
  const deg = (d) => (d * PI) / 180
  // 24 h dial, 1440 min per turn. Start at 23:50 (350°) and drag to 00:20 (5°).
  let acc = M.beginAccumulator(1430, deg(357.5))
  const path = [359, 1, 3, 5]
  const seen = []
  for (const d of path) {
    acc = M.stepAccumulator(acc, deg(d), 1440, -Infinity, Infinity)
    seen.push(acc.raw)
  }
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] - seen[i - 1] < 10, 'no jump')
  close(acc.raw, 1430 + (7.5 / 360) * 1440)
  assert.equal(M.formatLocal('2026-12-15', M.snapValue(acc.raw, 1430, 5)), '2026-12-16T00:20')
  // Back across 12 the other way.
  for (const d of [3, 359, 350]) acc = M.stepAccumulator(acc, deg(d), 1440, -Infinity, Infinity)
  close(acc.raw, (350 / 360) * 1440) // 23:20, same day, no lap lost or gained
})

test('accumulator accumulates multiple laps continuously', () => {
  let acc = M.beginAccumulator(0, 0)
  for (let i = 1; i <= 4 * 36; i++) acc = M.stepAccumulator(acc, ((i * 10) % 360) * (PI / 180), 36000, 0, 1e9)
  close(acc.raw, 4 * 36000, 1e-6) // four full laps of the goal dial = 40 h
})

test('accumulator clamps at zero and responds immediately on reversal', () => {
  const deg = (d) => (d * PI) / 180
  let acc = M.beginAccumulator(600, 0) // 10 min on a 10 h dial
  for (const d of [-10, -20, -30, -40]) acc = M.stepAccumulator(acc, deg((d + 360) % 360), 36000, 0, 1e9)
  assert.equal(acc.raw, 0)
  acc = M.stepAccumulator(acc, deg(320 + 1), 36000, 0, 1e9)
  close(acc.raw, 100) // 1° = 100 s, no hidden negative backlog
})

test('snapValue keeps the untouched initial value, then snaps to 5/15 min', () => {
  assert.equal(M.snapValue(607, 607, 5), 607) // 10:07 pressed but not moved
  assert.equal(M.snapValue(609.4, 607, 5), 607) // < half a step away
  assert.equal(M.snapValue(609.6, 607, 5), 610)
  assert.equal(M.snapValue(616, 607, 15), 615)
  assert.equal(M.snapValue(623, 607, 15), 630)
  assert.equal(M.snapValue(-8, 30, 15, 0, 100), 0)
  assert.equal(M.tapTarget(600, PI, 720, 5, -Infinity, Infinity), 360 + 720 * 0) // nearest 6 o'clock from 10:00 on 12 h dial
  assert.equal(M.tapTarget(1430, (10 / 1440) * 2 * PI, 1440, 5, -Infinity, Infinity), 1450) // 23:50 tap 00:10 → next day
})

test('keyDelta follows slider semantics', () => {
  const s = { unit: 1, step: 15, page: 60 }
  assert.equal(M.keyDelta('ArrowRight', false, s), 1)
  assert.equal(M.keyDelta('ArrowDown', false, s), -1)
  assert.equal(M.keyDelta('ArrowUp', true, s), 15)
  assert.equal(M.keyDelta('ArrowLeft', true, s), -15)
  assert.equal(M.keyDelta('PageUp', false, s), 60)
  assert.equal(M.keyDelta('PageDown', true, s), -60)
  assert.equal(M.keyDelta('Enter', false, s), null)
})

test('civil helpers: parse, format, offsets and midnight crossing', () => {
  assert.deepEqual(M.parseLocal('2026-12-15T23:50'), { key: '2026-12-15', minutes: 1430 })
  assert.deepEqual(M.parseLocal('2026-12-15T09:05:30'), { key: '2026-12-15', minutes: 545 })
  assert.equal(M.parseLocal(''), null)
  assert.equal(M.parseLocal('2026-12-15T25:00'), null)
  assert.equal(M.formatLocal('2026-12-15', 1460), '2026-12-16T00:20')
  assert.equal(M.formatLocal('2026-12-15', -30), '2026-12-14T23:30')
  assert.equal(M.formatLocal('2026-12-31', 1440), '2027-01-01T00:00')
  assert.equal(M.civilOffset('2026-12-15', '2026-12-16T00:20'), 1460)
  assert.equal(M.addCivilMinutes('2026-12-15T23:50', 30), '2026-12-16T00:20')
  assert.equal(M.addCivilMinutes('2028-02-28T23:30', 60), '2028-02-29T00:30')
  assert.equal(M.dayOffset('2026-12-15T23:50', '2026-12-16T00:20'), 1)
  assert.equal(M.dayOffset('2026-12-15T08:00', '2026-12-15T09:00'), 0)
})

test('durationMs: 23:50 → 00:20 in Santo Domingo is exactly 30 min', () => {
  assert.equal(M.durationMs('2026-12-15T23:50', '2026-12-16T00:20', SD), 30 * 60_000)
  assert.deepEqual(M.validateRange('2026-12-15T23:50', '2026-12-16T00:20', SD), [])
  assert.deepEqual(M.splitDuration(30 * 60_000), { h: 0, m: 30 })
  assert.equal(M.splitDuration(-1), null)
})

test('durationMs uses real instants across DST (skipped and repeated hours)', () => {
  // Spring forward 2026-03-08: 02:00 → 03:00 EDT. 01:30 → 03:30 is one real hour.
  assert.equal(M.durationMs('2026-03-08T01:30', '2026-03-08T03:30', NY), 60 * 60_000)
  // Fall back 2026-11-01: 01:00–02:00 happens twice. 00:30 → 02:30 is three real hours.
  assert.equal(M.durationMs('2026-11-01T00:30', '2026-11-01T02:30', NY), 3 * 60 * 60_000)
  // Santo Domingo has no DST: a civil day is 24 h.
  assert.equal(M.durationMs('2026-03-08T00:00', '2026-03-09T00:00', SD), 24 * 60 * 60_000)
})

test('wallStatus and validateRange flag skipped/repeated hours and inverted ranges', () => {
  assert.equal(M.wallStatus('2026-03-08T02:30', NY), 'skipped')
  assert.equal(M.wallStatus('2026-11-01T01:30', NY), 'repeated')
  assert.equal(M.wallStatus('2026-11-01T03:30', NY), 'ok')
  assert.equal(M.wallStatus('2026-12-15T10:00', SD), 'ok')

  const skipped = M.validateRange('2026-03-08T01:00', '2026-03-08T02:30', NY)
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0].level, 'error')
  assert.equal(skipped[0].field, 'end')

  const repeated = M.validateRange('2026-11-01T01:30', '2026-11-01T03:00', NY)
  assert.deepEqual(repeated.map((i) => [i.level, i.field]), [['note', 'start']])

  const inverted = M.validateRange('2026-12-15T10:00', '2026-12-15T09:00', SD)
  assert.deepEqual(inverted.map((i) => [i.level, i.field]), [['error', 'range']])
  assert.equal(M.validateRange('2026-12-15T10:00', '2026-12-15T10:00', SD)[0].field, 'range')

  // Active entries: end is "now" and not validated as a wall time.
  assert.deepEqual(M.validateRange('2026-12-15T09:00', '2026-12-15T10:00', SD, true), [])
  assert.equal(M.validateRange('2026-12-15T11:00', '2026-12-15T10:00', SD, true)[0].field, 'start')
  assert.equal(M.validateRange('', '2026-12-15T10:00', SD)[0].field, 'start')
})

test('goal laps: 1 lap = 10 h, exact multiples keep the ring full', () => {
  assert.equal(M.GOAL_LAP_SECONDS, 36000)
  assert.deepEqual(M.goalLaps(0), { laps: 0, fullTurns: 0, residual: 0, fullRing: false, angle: 0 })
  const ten = M.goalLaps(10 * 3600)
  assert.equal(ten.fullTurns, 1)
  assert.equal(ten.fullRing, true)
  assert.equal(ten.laps, 1)
  const twentyFive = M.goalLaps(25 * 3600)
  assert.equal(twentyFive.laps, 2.5)
  assert.equal(twentyFive.fullTurns, 2)
  assert.equal(twentyFive.residual, 5 * 3600)
  assert.equal(twentyFive.fullRing, false)
  close(twentyFive.angle, PI)
  const forty = M.goalLaps(40 * 3600)
  assert.equal(forty.fullTurns, 4)
  assert.equal(forty.fullRing, true)
  assert.equal(forty.angle, 0)
  const five = M.goalLaps(5 * 3600)
  assert.equal(five.fullTurns, 0)
  close(five.angle, PI)
  assert.equal(M.fmtLaps(2), '×2 vueltas')
  assert.equal(M.fmtLaps(4), '×4 vueltas')
  assert.equal(M.fmtLaps(2.5), '×2,5 vueltas')
  assert.equal(M.fmtLaps(1), '×1 vuelta')
})

test('periodDays uses real civil calendars (leap Feb, 31-day months, custom)', () => {
  assert.equal(M.periodDays('daily', '', '', SD), 1)
  assert.equal(M.periodDays('weekly', '', '', SD), 7)
  assert.equal(M.periodDays('monthly', '2028-02-10', '', SD), 29) // leap year
  assert.equal(M.periodDays('monthly', '2027-02-10', '', SD), 28)
  assert.equal(M.periodDays('monthly', '2026-12-15', '', SD), 31)
  assert.equal(M.periodDays('monthly', '2026-04-01', '', SD), 30)
  assert.equal(M.periodDays('monthly', '2100-02-01', '', SD), 28) // century, not leap
  assert.equal(M.periodDays('monthly', '2000-02-01', '', SD), 29)
  const thisMonth = M.daysInMonth(T.todayKey(SD))
  assert.equal(M.periodDays('monthly', '', '', SD), thisMonth)
  assert.equal(M.periodDays('custom', '2026-12-01', '2026-12-15', SD), 15)
  assert.equal(M.periodDays('custom', '2028-02-28', '2028-03-01', SD), 3)
  assert.equal(M.periodDays('custom', '2026-12-15', '2026-12-15', SD), 1)
  assert.equal(M.periodDays('custom', '2026-12-15', '2026-12-01', SD), null)
  assert.equal(M.periodDays('custom', '', '2026-12-01', SD), null)
})

test('daily pacing: 20 h weekly ≈ 2 h 51 min / día; rounding only for display', () => {
  assert.equal(M.fmtPace(20 * 3600, 7), '≈ 2 h 51 min / día')
  close(M.dailyPaceSeconds(20 * 3600, 7), (20 * 3600) / 7)
  assert.equal(M.fmtPace(29 * 3600, 29), '≈ 1 h / día')
  assert.equal(M.fmtPace(10 * 3600, 1), '≈ 10 h / día')
  assert.equal(M.fmtPace(3600, null), null)
  assert.equal(M.fmtPace(15 * 60, 1), '≈ 15 min / día')
})

test('splitHM never caps large goals', () => {
  assert.deepEqual(M.splitHM(0), { h: 0, m: 0 })
  assert.deepEqual(M.splitHM(25 * 3600 + 35 * 60), { h: 25, m: 35 })
  assert.deepEqual(M.splitHM(8784 * 3600), { h: 8784, m: 0 })
  assert.deepEqual(M.splitHM(9000 * 3600 + 59 * 60), { h: 9000, m: 59 })
})
