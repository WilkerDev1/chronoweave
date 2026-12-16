// node --test apps/web/src/features/calendar/desktop.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { isoWeek, relativeWeek, relativeDay, fmtShortSpan, placePopover, goalsFit } = await import('./desktop.ts')

test('ISO week numbers, including year boundaries', () => {
  assert.equal(isoWeek('2026-12-16'), 51)
  assert.equal(isoWeek('2026-01-01'), 1)
  assert.equal(isoWeek('2021-01-03'), 53)
  assert.equal(isoWeek('2024-12-30'), 1)
  assert.equal(isoWeek('2020-12-31'), 53)
})

test('relative week and day labels', () => {
  assert.equal(relativeWeek('2026-12-14', '2026-12-14'), 'Esta semana')
  assert.equal(relativeWeek('2026-12-07', '2026-12-14'), 'Semana pasada')
  assert.equal(relativeWeek('2026-12-21', '2026-12-14'), 'Próxima semana')
  assert.equal(relativeWeek('2026-11-30', '2026-12-14'), null)
  assert.equal(relativeDay('2026-12-15', '2026-12-16'), 'Ayer')
  assert.equal(relativeDay('2026-12-16', '2026-12-16'), 'Hoy')
})

test('short span labels', () => {
  assert.equal(fmtShortSpan(75 * 60_000), '1h 15m')
  assert.equal(fmtShortSpan(45 * 60_000 + 59_000), '45m')
  assert.equal(fmtShortSpan(2 * 3_600_000), '2h')
  assert.equal(fmtShortSpan(-5), '0m')
})

test('popover sits 8px beside the block, flips when clipped and stays 12px inside', () => {
  const vp = { w: 1440, h: 900 }
  const size = { w: 352, h: 420 }
  const a = placePopover({ left: 400, top: 200, right: 500, bottom: 260 }, size, vp)
  assert.deepEqual([a.left, a.top, a.side], [508, 200, 'end'])
  const b = placePopover({ left: 1200, top: 200, right: 1300, bottom: 260 }, size, vp)
  assert.deepEqual([b.left, b.side], [1200 - 8 - 352, 'start'])
  const c = placePopover({ left: 400, top: 800, right: 500, bottom: 860 }, size, vp)
  assert.equal(c.top, 900 - 12 - 420)
  const d = placePopover({ left: 10, top: -40, right: 1430, bottom: 60 }, size, vp)
  assert.equal(d.top, 12)
  assert.ok(d.left >= 12 && d.left + 352 <= 1440 - 12)
  const tall = placePopover({ left: 400, top: 300, right: 500, bottom: 360 }, { w: 352, h: 2000 }, vp)
  assert.equal(tall.maxHeight, 876)
  assert.equal(tall.top, 12)
})

test('goals panel needs 728px left for axis and days', () => {
  assert.equal(goalsFit(1440 - 216 - 64), true)
  assert.equal(goalsFit(1180 - 88 - 48), false)
  assert.equal(goalsFit(728 + 336), true)
})
