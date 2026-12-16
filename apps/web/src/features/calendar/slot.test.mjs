// node --test apps/web/src/features/calendar/slot.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

const { fitSlot, resizeSlot, clampSlot } = await import('./slot.ts')

const H = (h, m = 0) => h * 60 + m

test('free day: snaps down to the quarter hour, 60 min', () => {
  assert.deepEqual(fitSlot(H(15, 7), [], 1440), { start: H(15), end: H(16) })
  assert.deepEqual(fitSlot(H(9, 59), [], 1440), { start: H(9, 45), end: H(10, 45) })
})

test('never crosses the end or the start of the day', () => {
  assert.deepEqual(fitSlot(H(23, 50), [], 1440), { start: H(23, 45), end: 1440 })
  assert.deepEqual(fitSlot(H(23, 59), [], 1440), { start: H(23, 45), end: 1440 })
  assert.deepEqual(fitSlot(-30, [], 1440), { start: 0, end: 60 })
  assert.deepEqual(fitSlot(H(22, 40), [], 1380), { start: H(22, 30), end: 1380 })
})

test('stops at the next entry', () => {
  assert.deepEqual(fitSlot(H(9, 20), [{ start: H(9, 50), end: H(11) }], 1440), { start: H(9, 15), end: H(9, 50) })
})

test('fills a 15–60 min gap between two entries exactly', () => {
  const busy = [
    { start: H(8), end: H(10, 10) },
    { start: H(10, 40), end: H(12) },
  ]
  assert.deepEqual(fitSlot(H(10, 12), busy, 1440), { start: H(10, 10), end: H(10, 40) })
  const hour = [
    { start: H(8), end: H(10) },
    { start: H(11), end: H(12) },
  ]
  assert.deepEqual(fitSlot(H(10, 50), hour, 1440), { start: H(10), end: H(11) })
})

test('long gap: default length from the tap, starting no earlier than the gap', () => {
  const busy = [
    { start: H(8), end: H(9, 10) },
    { start: H(13), end: H(14) },
  ]
  assert.deepEqual(fitSlot(H(9, 12), busy, 1440), { start: H(9, 10), end: H(10, 10) })
  assert.deepEqual(fitSlot(H(11), busy, 1440), { start: H(11), end: H(12) })
})

test('near the end of a long gap keeps a full quarter hour', () => {
  const busy = [{ start: H(11, 50), end: H(13) }]
  assert.deepEqual(fitSlot(H(11, 46), busy, 1440), { start: H(11, 35), end: H(11, 50) })
})

test('tiny gap or a tap inside an entry falls back to the plain default', () => {
  const busy = [
    { start: H(8), end: H(10) },
    { start: H(10, 5), end: H(12) },
  ]
  assert.deepEqual(fitSlot(H(10, 2), busy, 1440), { start: H(10), end: H(11) })
  assert.deepEqual(fitSlot(H(9), [{ start: H(8, 59), end: H(9, 1) }], 1440), { start: H(9), end: H(10) })
})

test('resize snaps to 15 min, keeps 15 min and stays within the day', () => {
  const s = { start: H(10), end: H(11) }
  assert.deepEqual(resizeSlot(s, 'start', H(9, 22), 1440), { start: H(9, 15), end: H(11) })
  assert.deepEqual(resizeSlot(s, 'start', H(11, 30), 1440), { start: H(10, 45), end: H(11) })
  assert.deepEqual(resizeSlot(s, 'start', -90, 1440), { start: 0, end: H(11) })
  assert.deepEqual(resizeSlot(s, 'end', H(9), 1440), { start: H(10), end: H(10, 15) })
  assert.deepEqual(resizeSlot(s, 'end', H(26), 1440), { start: H(10), end: 1440 })
  assert.deepEqual(clampSlot(1430, 1500, 1440), { start: 1425, end: 1440 })
})
