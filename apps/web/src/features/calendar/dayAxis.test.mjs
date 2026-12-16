// node --test apps/web/src/features/calendar/dayAxis.test.mjs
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

const { buildDayAxis } = await import('./dayAxis.ts')
const { wallToUtc, endOfDay, startOfDay, fmtTime } = await import('../../lib/time.ts')

const NY = 'America/New_York'
const SPRING = '2026-03-08' // 02:00 → 03:00, 23 h
const FALL = '2026-11-01' // 02:00 → 01:00, 25 h
const utc = (iso) => Date.parse(iso)

/** Every quarter hour of the day maps to the axis and back, in order. */
function roundTrip(axis, day, tz) {
  let last = -1
  for (let t = startOfDay(day, tz); t < endOfDay(day, tz); t += 15 * 60_000) {
    const p = axis.pos(t, day)
    assert.ok(p > last && p < axis.total, `${day} ${fmtTime(t, tz)} at ${p}`)
    assert.equal(axis.at(day, p), t, `${day} ${fmtTime(t, tz)}`)
    last = p
  }
}

test('ordinary days: 24 rows, position = wall-clock minutes', () => {
  const day = '2026-12-15'
  const a = buildDayAxis([day], 'America/Santo_Domingo')
  assert.equal(a.total, 1440)
  assert.equal(a.pos(wallToUtc(day, 9 * 60 + 30, 'America/Santo_Domingo'), day), 570)
  assert.deepEqual(a.missing(day), [])
  roundTrip(a, day, 'America/Santo_Domingo')
  // Neighbouring days fall outside the axis.
  assert.ok(a.pos(startOfDay(day, 'America/Santo_Domingo') - 60_000, day) < 0)
  assert.equal(a.pos(endOfDay(day, 'America/Santo_Domingo'), day), 1440)
})

test('23-hour day: the skipped hour has no row and nothing is created inside it', () => {
  const a = buildDayAxis([SPRING], NY)
  assert.equal(a.total, 23 * 60)
  assert.deepEqual(a.rows.map((r) => r.hour).slice(0, 4), [0, 1, 3, 4])
  assert.equal(a.pos(utc('2026-03-08T07:00:00Z'), SPRING), 120) // 03:00 EDT right after 01:59
  roundTrip(a, SPRING, NY)
  assert.equal(fmtTime(a.at(SPRING, a.total - 15), NY), '23:45')
})

test('25-hour day: the repeated hour gets its own row', () => {
  const a = buildDayAxis([FALL], NY)
  assert.equal(a.total, 25 * 60)
  assert.deepEqual(a.rows.slice(0, 4), [{ hour: 0, occ: 0 }, { hour: 1, occ: 0 }, { hour: 1, occ: 1 }, { hour: 2, occ: 0 }])
  assert.equal(a.pos(utc('2026-11-01T05:30:00Z'), FALL), 90) // first 01:30
  assert.equal(a.pos(utc('2026-11-01T06:30:00Z'), FALL), 150) // second 01:30
  roundTrip(a, FALL, NY)
})

test('a week with a change keeps one shared axis', () => {
  const spring = buildDayAxis(['2026-03-07', SPRING, '2026-03-09'], NY)
  assert.equal(spring.total, 1440)
  assert.deepEqual(spring.missing(SPRING), [2])
  assert.deepEqual(spring.missing('2026-03-09'), [])
  for (const d of ['2026-03-07', SPRING, '2026-03-09']) roundTrip(spring, d, NY)
  // A tap on the missing hour resolves to the first instant after it.
  assert.equal(fmtTime(spring.at(SPRING, 2 * 60 + 15), NY), '03:00')

  const fall = buildDayAxis(['2026-10-31', FALL], NY)
  assert.equal(fall.total, 25 * 60)
  assert.deepEqual(fall.missing('2026-10-31'), [2])
  for (const d of ['2026-10-31', FALL]) roundTrip(fall, d, NY)
})

test('changes at midnight and of half an hour', () => {
  // Cairo 2026-04-24: 00:00 → 01:00. Lord Howe 2026-04-05: 02:00 → 01:30.
  const cairo = buildDayAxis(['2026-04-24'], 'Africa/Cairo')
  assert.equal(cairo.total, 23 * 60)
  roundTrip(cairo, '2026-04-24', 'Africa/Cairo')
  const howe = buildDayAxis(['2026-04-05'], 'Australia/Lord_Howe')
  roundTrip(howe, '2026-04-05', 'Australia/Lord_Howe')
})
