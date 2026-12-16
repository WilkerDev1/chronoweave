// node --test apps/web/src/features/journal/dayThread.test.mjs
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

const T = await import('./dayThread.ts')
const { wallToUtc } = await import('../../lib/time.ts')

const MAD = 'Europe/Madrid'
const NY = 'America/New_York'
const DAY = '2026-12-16'
const H = 3_600_000
const MIN = 60_000
/** Local wall time on DAY (or `day`) in `tz` as epoch ms. */
const at = (hh, mm = 0, day = DAY, tz = MAD) => wallToUtc(day, hh * 60 + mm, tz)
const iso = (t) => new Date(t).toISOString()

let seq = 0
/** Logged entry made of segments [[start, end|null], …] in epoch ms. */
function entry(segs, extra = {}) {
  const id = extra.id ?? `e${String(++seq).padStart(3, '0')}`
  const open = segs.some(([, b]) => b == null)
  return {
    id,
    description: id,
    notes: '',
    tag_ids: [],
    kind: 'logged',
    state: open ? 'running' : 'completed',
    segments: segs.map(([a, b]) => ({ started_at: iso(a), ended_at: b == null ? null : iso(b) })),
    start_time: iso(segs[0][0]),
    end_time: open ? null : iso(segs[segs.length - 1][1]),
    created_at: iso(segs[0][0]),
    updated_at: iso(segs[0][0]),
    attachments: [],
    ...extra,
  }
}

function layoutOf(entries, { day = DAY, tz = MAD, now = at(23, 0, day, tz) } = {}) {
  const slices = T.sliceByDay(entries, tz, now).get(day) ?? []
  return T.layoutDay(slices, T.dayFrame(day, tz))
}
const laneOf = (layout, id) => layout.segments.find((s) => s.entryId === id).lane

test('09–11 and 10–12 form two threads and 3 h of unique time', () => {
  const a = entry([[at(9), at(11)]], { id: 'a' })
  const b = entry([[at(10), at(12)]], { id: 'b' })
  const l = layoutOf([a, b])
  assert.equal(l.uniqueMs, 3 * H)
  assert.equal(l.peak, 2)
  assert.equal(laneOf(l, 'a'), 0)
  assert.equal(laneOf(l, 'b'), 1)
  // 09–10 a alone (full), 10–11 both (top + bottom), 11–12 b alone (full).
  const shape = l.pieces.map((p) => [l.segments[p.seg].entryId, p.slot, (p.start - at(9)) / H, (p.end - at(9)) / H])
  assert.deepEqual(shape, [
    ['a', 'full', 0, 1],
    ['a', 'top', 1, 2],
    ['b', 'bottom', 1, 2],
    ['b', 'full', 2, 3],
  ])
  assert.equal(l.overflows.length, 0)
  // No duration is inflated: drawn time per segment equals its real length.
  for (const s of l.segments) {
    const drawn = l.pieces.filter((p) => p.seg === s.index).reduce((n, p) => n + p.end - p.start, 0)
    assert.equal(drawn, s.end - s.start)
  }
})

test('12–13 reuses the first free lane; touching endpoints share it', () => {
  const l = layoutOf([
    entry([[at(9), at(11)]], { id: 'a' }),
    entry([[at(10), at(12)]], { id: 'b' }),
    entry([[at(12), at(13)]], { id: 'c' }),
    entry([[at(11), at(11, 30)]], { id: 'd' }),
  ])
  assert.equal(laneOf(l, 'c'), 0)
  // d starts exactly when a ends: same lane as a, not a third lane.
  assert.equal(laneOf(l, 'd'), 0)
  assert.equal(l.peak, 2)
  assert.equal(l.uniqueMs, 4 * H)
  // b ends at 12:00 where c starts: [a,b) intervals never overlap.
  assert.ok(!l.segments.find((s) => s.entryId === 'c').overlaps.length)
})

test('a pause is a gap: it neither draws nor counts', () => {
  const e = entry([
    [at(9), at(10)],
    [at(10, 30), at(11)],
  ])
  const l = layoutOf([e])
  assert.equal(l.uniqueMs, 1.5 * H)
  assert.equal(l.segments.length, 2)
  assert.ok(l.pieces.every((p) => p.slot === 'full'))
  assert.deepEqual(T.resolveTap(l, T.fracOf(l.frame, at(10, 15)), 'top', 0.001), [])
  const [[, rows]] = T.journalDays([e], MAD, at(23))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ms, 1.5 * H)
})

test('plans, deleted and zero-length entries are excluded from the thread', () => {
  const plan = entry([[at(8), at(9)]], { kind: 'planned' })
  const gone = entry([[at(8), at(9)]], { deleted_at: iso(at(9)) })
  const zero = entry([[at(8), at(8)]])
  assert.equal(T.sliceByDay([plan, gone, zero], MAD, at(23)).size, 0)
  // Plans and empty entries still keep a row on their start day.
  const days = T.journalDays([plan, zero], MAD, at(23))
  assert.equal(days.length, 1)
  assert.equal(days[0][1].length, 2)
  assert.ok(days[0][1].every((r) => r.ms === 0))
})

test('triple overlap keeps two threads and summarises the rest', () => {
  const l = layoutOf([
    entry([[at(9), at(12)]], { id: 'a' }),
    entry([[at(10), at(12)]], { id: 'b' }),
    entry([[at(10, 30), at(11)]], { id: 'c' }),
  ])
  assert.equal(l.peak, 3)
  assert.deepEqual(
    l.segments.map((s) => s.lane),
    [0, 1, 2],
  )
  assert.equal(l.overflows.length, 1)
  const o = l.overflows[0]
  assert.equal(o.extra, 1)
  assert.equal(o.start, at(10, 30))
  assert.equal(o.end, at(11))
  assert.deepEqual(o.segs.map((i) => l.segments[i].entryId), ['a', 'b', 'c'])
  // The third lane is never drawn, and nothing reaches beyond two threads.
  assert.ok(!l.pieces.some((p) => l.segments[p.seg].entryId === 'c'))
  assert.equal(l.uniqueMs, 3 * H)
})

test('a one-minute segment keeps its true length and is reachable by tap', () => {
  const tiny = entry([[at(14), at(14, 1)]], { id: 'tiny' })
  const big = entry([[at(14, 1), at(16)]], { id: 'big' })
  const l = layoutOf([tiny, big])
  const t = l.segments.find((s) => s.entryId === 'tiny')
  assert.equal(t.end - t.start, MIN)
  assert.equal(l.uniqueMs, 2 * H)
  // A tap on the big segment near the tiny one offers both.
  const tol = 12 / 700
  const hits = T.resolveTap(l, T.fracOf(l.frame, at(14, 3)), 'top', tol).map((i) => l.segments[i].entryId)
  assert.deepEqual(hits, ['big', 'tiny'])
  // Far from it, the big segment alone.
  assert.deepEqual(
    T.resolveTap(l, T.fracOf(l.frame, at(15, 30)), 'top', tol).map((i) => l.segments[i].entryId),
    ['big'],
  )
})

test('a tap on simultaneous threads resolves by lane', () => {
  const l = layoutOf([entry([[at(9), at(11)]], { id: 'a' }), entry([[at(10), at(12)]], { id: 'b' })])
  const f = T.fracOf(l.frame, at(10, 30))
  assert.deepEqual(T.resolveTap(l, f, 'top', 0.001).map((i) => l.segments[i].entryId), ['a'])
  assert.deepEqual(T.resolveTap(l, f, 'bottom', 0.001).map((i) => l.segments[i].entryId), ['b'])
})

test('midnight splits an entry into one row per day with the same ID', () => {
  const e = entry([[at(22, 0, '2026-12-15'), at(1, 30, '2026-12-16')]], { id: 'night' })
  const byDay = T.sliceByDay([e], MAD, at(23))
  assert.deepEqual([...byDay.keys()].sort(), ['2026-12-15', '2026-12-16'])
  assert.equal(byDay.get('2026-12-15')[0].end, at(0, 0, '2026-12-16'))
  const days = T.journalDays([e], MAD, at(23))
  assert.deepEqual(
    days.map(([k, rows]) => [k, rows[0].entry.id, rows[0].ms / MIN, rows[0].clipped]),
    [
      ['2026-12-16', 'night', 90, true],
      ['2026-12-15', 'night', 120, true],
    ],
  )
  const prev = T.layoutDay(byDay.get('2026-12-15'), T.dayFrame('2026-12-15', MAD))
  assert.equal(prev.pieces[0].to, 1)
  const next = T.layoutDay(byDay.get('2026-12-16'), T.dayFrame('2026-12-16', MAD))
  assert.equal(next.pieces[0].from, 0)
})

test('a 23 h spring-forward day stays proportional and marks the skipped hour', () => {
  const day = '2026-03-08'
  const f = T.dayFrame(day, NY)
  assert.equal(f.length, 23 * H)
  assert.equal(f.shift.kind, 'skip')
  assert.equal(f.shift.minutes, 60)
  assert.equal(f.shift.at, at(3, 0, day, NY))
  assert.ok(Math.abs(f.shift.frac - 2 / 23) < 1e-9)
  // 01:00–04:00 wall clock is only two real hours.
  const e = entry([[at(1, 0, day, NY), at(4, 0, day, NY)]])
  const l = layoutOf([e], { day, tz: NY, now: at(23, 0, day, NY) })
  assert.equal(l.uniqueMs, 2 * H)
  assert.ok(Math.abs(l.pieces[0].to - l.pieces[0].from - 2 / 23) < 1e-9)
})

test('a 25 h fall-back day distinguishes the repeated hour by offset', () => {
  const day = '2026-11-01'
  const f = T.dayFrame(day, NY)
  assert.equal(f.length, 25 * H)
  assert.equal(f.shift.kind, 'repeat')
  assert.equal(f.shift.minutes, -60)
  const first = f.start + 1.5 * H // 01:30 EDT
  const second = f.start + 2.5 * H // 01:30 EST
  assert.ok(T.inRepeatedHour(f, first) && T.inRepeatedHour(f, second))
  assert.ok(!T.inRepeatedHour(f, f.start + 4 * H))
  assert.equal(T.fmtUtcOffset(first, NY), 'UTC−4')
  assert.equal(T.fmtUtcOffset(second, NY), 'UTC−5')
  const e = entry([[f.start + 1 * H, f.start + 3 * H]])
  const l = layoutOf([e], { day, tz: NY, now: f.end })
  assert.equal(l.uniqueMs, 2 * H)
  assert.ok(Math.abs(l.pieces[0].from - 1 / 25) < 1e-9)
  // Ordinary days carry no shift.
  assert.equal(T.dayFrame(DAY, MAD).shift, null)
  assert.equal(T.dayFrame(DAY, MAD).length, 24 * H)
})

test('a running timer closes at now', () => {
  const now = at(15, 20)
  const run = entry([[at(14), null]], { id: 'run' })
  const l = layoutOf([run], { now })
  assert.equal(l.segments[0].end, now)
  assert.equal(l.uniqueMs, 80 * MIN)
  // A paused entry stops at its last pause.
  const paused = entry([[at(9), at(9, 45)]], { id: 'paused', state: 'paused', end_time: null })
  assert.equal(layoutOf([paused], { now }).uniqueMs, 45 * MIN)
})

test('filtered entries give the visible total and the closing target among them', () => {
  const work = entry([[at(9), at(11)]], { id: 'work', project_id: 'p1' })
  const side = entry([[at(10), at(12)]], { id: 'side', project_id: 'p2' })
  const all = T.sliceByDay([work, side], MAD, at(23)).get(DAY)
  assert.equal(T.unionMs(all), 3 * H)
  assert.equal(T.closingTarget(all).entryId, 'side')
  const visible = T.sliceByDay([work, side].filter((e) => e.project_id === 'p1'), MAD, at(23)).get(DAY)
  assert.equal(T.unionMs(visible), 2 * H)
  assert.equal(T.closingTarget(visible).entryId, 'work')
})

test('closing target: latest end, then start, then ID', () => {
  const s = (entryId, a, b) => ({ entryId, day: DAY, start: a, end: b })
  assert.equal(T.closingTarget([s('a', 1, 10), s('b', 2, 10)]).entryId, 'b')
  assert.equal(T.closingTarget([s('b', 2, 10), s('c', 2, 10)]).entryId, 'c')
  assert.equal(T.closingTarget([s('z', 1, 9), s('a', 1, 10)]).entryId, 'a')
  assert.equal(T.closingTarget([]), null)
})

test('rows keep recent-first order within the day', () => {
  const early = entry([[at(8), at(9)]], { id: 'early' })
  const late = entry([[at(17), at(18)]], { id: 'late' })
  const [[, rows]] = T.journalDays([early, late], MAD, at(23))
  assert.deepEqual(rows.map((r) => r.entry.id), ['late', 'early'])
})

test('the marks follow the real length of the day: 96 quarters, 92 in spring, 100 in autumn', () => {
  const count = (day, tz) => {
    const f = T.dayFrame(day, tz)
    const { rest, bars } = T.threadTicks(T.layoutDay([], f), 4)
    assert.equal(bars.length, 0)
    assert.equal(rest[0].frac, 0)
    assert.equal(rest.at(-1).frac, 1)
    return rest.length - 1
  }
  assert.equal(count(DAY, MAD), 96)
  assert.equal(count('2026-03-08', NY), 92)
  assert.equal(count('2026-11-01', NY), 100)
})

test('a mark is lit in [start, end), with the hours taller', () => {
  const l = layoutOf([entry([[at(9), at(10, 30)]], { id: 'a' })])
  const { rest, bars } = T.threadTicks(l, 4)
  assert.equal(bars.length, 1)
  assert.deepEqual(bars[0].ticks.map((t) => Math.round(t.frac * 96)), [36, 37, 38, 39, 40, 41])
  assert.deepEqual(bars[0].ticks.map((t) => t.hour), [true, false, false, false, true, false])
  assert.equal(rest.length + bars[0].ticks.length, 97)
})

test('simultaneous activities light both halves and a tiny stretch keeps a mark of its own', () => {
  const two = layoutOf([entry([[at(9), at(11)]], { id: 'a' }), entry([[at(10), at(12)]], { id: 'b' })])
  const { bars } = T.threadTicks(two, 4)
  const at10 = bars.filter((b) => b.ticks.some((t) => Math.round(t.frac * 96) === 40)).map((b) => b.slot)
  assert.deepEqual(at10.sort(), ['bottom', 'top'])

  const tiny = layoutOf([entry([[at(9, 2), at(9, 5)]], { id: 'tiny' })])
  const one = T.threadTicks(tiny, 4)
  assert.equal(one.bars[0].ticks.length, 1)
  assert.ok(Math.abs(one.bars[0].ticks[0].frac - (9 * 60 + 3.5) / 1440) < 1e-9)
  assert.equal(one.rest.length, 97)
})
