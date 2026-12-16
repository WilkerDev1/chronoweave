// node --test apps/web/src/features/deck/pomodoro.test.mjs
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

const P = await import('./pomodoro.ts')

const T0 = Date.parse('2026-12-15T16:00:00Z')
const MIN = 60_000
const cfg = P.presetConfig(P.PRESETS[0]) // 25/5, long 20, every 4

function entry(segments, state) {
  const segs = segments.map(([a, b]) => ({ started_at: new Date(a).toISOString(), ended_at: b == null ? null : new Date(b).toISOString() }))
  return {
    id: 'e1',
    description: '',
    notes: '',
    tag_ids: [],
    kind: 'logged',
    state,
    segments: segs,
    start_time: segs[0].started_at,
    end_time: state === 'completed' ? segs[segs.length - 1].ended_at : null,
    created_at: segs[0].started_at,
    updated_at: segs[0].started_at,
    attachments: [],
  }
}

test('presets: 25/5, 50/10, 45/15 with a 20 min long break every 4 blocks', () => {
  assert.deepEqual(
    P.PRESETS.map((p) => p.label),
    ['25/5', '50/10', '45/15'],
  )
  assert.deepEqual(cfg, { focus_seconds: 1500, short_seconds: 300, long_seconds: 1200, cycles_per_long_break: 4 })
  assert.equal(P.presetIdOf(P.presetConfig(P.PRESETS[1])), '50-10')
  assert.equal(P.presetIdOf({ focus_seconds: 60, short_seconds: 60, long_seconds: 60 }), 'custom')
})

test('parseMinutes / validateCustom: positive whole minutes only', () => {
  assert.equal(P.parseMinutes('25'), 25)
  assert.equal(P.parseMinutes(' 7 '), 7)
  for (const bad of ['0', '-1', '2.5', '25m', '', 'abc', '601', '1e2']) assert.equal(P.parseMinutes(bad), null, bad)
  const ok = P.validateCustom({ focus: '30', short: '6', long: '18' })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.config, { focus_seconds: 1800, short_seconds: 360, long_seconds: 1080, cycles_per_long_break: 4 })
  const bad = P.validateCustom({ focus: '0', short: '5', long: 'x' })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.focus && bad.errors.long && !bad.errors.short)
})

test('breakAfter: short after blocks 1–3, long after the 4th', () => {
  assert.deepEqual(
    [1, 2, 3, 4].map((n) => P.breakAfter(n, 4)),
    ['short_break', 'short_break', 'short_break', 'long_break'],
  )
})

test('ready view without a session uses the chosen config', () => {
  const v = P.pomodoroView(null, null, T0, cfg)
  assert.equal(v.state, 'ready')
  assert.equal(v.remainingMs, 25 * MIN)
  assert.equal(v.fraction, 1)
  assert.equal(v.ordinal, 1)
  assert.equal(v.nextBreak, 'short_break')
  assert.equal(P.fmtCountdown(v.remainingMs), '25:00')
})

test('focus remaining = target − elapsedMs(entry); pausing freezes it', () => {
  const s = P.localStartFocus(null, cfg, 'e1', T0, 'b1')
  const running = entry([[T0, null]], 'running')
  const v = P.pomodoroView(s, running, T0 + 10 * MIN, cfg)
  assert.equal(v.state, 'focus')
  assert.equal(v.remainingMs, 15 * MIN)
  assert.equal(v.fraction, 0.6)
  assert.equal(v.ordinal, 1)
  // Paused at +10 min, read at +40 min: still 15 min left.
  const paused = entry([[T0, T0 + 10 * MIN]], 'paused')
  const vp = P.pomodoroView(s, paused, T0 + 40 * MIN, cfg)
  assert.equal(vp.state, 'focus_paused')
  assert.equal(vp.remainingMs, 15 * MIN)
  // Resumed at +40: pauses are not counted, done at +55.
  const resumed = entry([[T0, T0 + 10 * MIN], [T0 + 40 * MIN, null]], 'running')
  assert.equal(P.pomodoroView(s, resumed, T0 + 54 * MIN, cfg).remainingMs, 1 * MIN)
  assert.equal(P.pomodoroView(s, resumed, T0 + 55 * MIN, cfg).state, 'focus_done')
  assert.equal(P.pomodoroView(s, resumed, T0 + 99 * MIN, cfg).remainingMs, 0)
})

test('stopping a focus block early returns to ready without advancing the cycle', () => {
  const s = P.localStartFocus(null, cfg, 'e1', T0, 'b1')
  const stopped = entry([[T0, T0 + 5 * MIN]], 'completed')
  const v = P.pomodoroView(s, stopped, T0 + 6 * MIN, cfg)
  assert.equal(v.state, 'ready')
  const aborted = P.localAbortFocus(s, T0 + 6 * MIN)
  assert.equal(aborted.phase, 'idle')
  assert.equal(aborted.cycle_index, 1)
  // Not a break offer: remaining_seconds is the focus length again.
  assert.equal(aborted.remaining_seconds, cfg.focus_seconds)
  assert.equal(P.pomodoroView(aborted, null, T0 + 7 * MIN, cfg).state, 'ready')
})

test('full local cycle (store semantics): 1-based blocks, break ready = idle + 0 s, long after the 4th', () => {
  let s = null
  let t = T0
  const seen = []
  for (let block = 1; block <= 4; block++) {
    s = P.localStartFocus(s, cfg, `e${block}`, t, `b${block}`)
    assert.equal(s.cycle_index, block)
    assert.equal(P.blockOrdinal(s), block)
    assert.equal(P.pomodoroView(s, null, t, cfg).ordinal, block)
    t += 25 * MIN
    s = P.localCompleteFocus(s, t)
    // Completing again is a no-op (not in focus any more).
    assert.equal(P.localCompleteFocus(s, t), s)
    assert.equal(s.phase, 'idle')
    assert.equal(s.remaining_seconds, 0)
    assert.equal(s.cycle_index, block === 4 ? 1 : block + 1)
    const offer = P.pomodoroView(s, null, t, cfg)
    assert.equal(offer.state, 'break_offer')
    assert.equal(offer.ordinal, block)
    seen.push(offer.phase)
    s = P.localStartBreak(s, t)
    const breakMs = (s.phase === 'long_break' ? 20 : 5) * MIN
    assert.equal(P.pomodoroView(s, null, t + 1000, cfg).state, 'break')
    t += breakMs
    assert.equal(P.pomodoroView(s, null, t, cfg).state, 'break_done')
    s = P.localEndBreak(s, t)
    assert.equal(s.phase, 'idle')
    assert.equal(P.pomodoroView(s, null, t, cfg).state, 'ready')
  }
  assert.deepEqual(seen, ['short_break', 'short_break', 'short_break', 'long_break'])
  // After the set, the next block is 1/4 again.
  assert.equal(P.pomodoroView(s, null, t, cfg).ordinal, 1)
})

test('break pause keeps the remaining seconds; skip goes straight to ready', () => {
  let s = P.localCompleteFocus(P.localStartFocus(null, cfg, 'e1', T0, 'b1'), T0 + 25 * MIN)
  // Skipping the offered break settles to ready without starting it.
  assert.equal(P.pomodoroView(P.localEndBreak(s, T0 + 25 * MIN), null, T0 + 26 * MIN, cfg).state, 'ready')
  s = P.localStartBreak(s, T0 + 25 * MIN)
  s = P.localPauseBreak(s, T0 + 27 * MIN)
  const v = P.pomodoroView(s, null, T0 + 60 * MIN, cfg)
  assert.equal(v.state, 'break_paused')
  assert.equal(v.remainingMs, 3 * MIN)
  s = P.localStartBreak(s, T0 + 60 * MIN)
  assert.equal(P.pomodoroView(s, null, T0 + 62 * MIN, cfg).remainingMs, 1 * MIN)
  assert.equal(P.localEndBreak(s, T0 + 62 * MIN).phase, 'idle')
})

test('server session without a local entry trusts due_at', () => {
  const s = { ...P.localStartFocus(null, cfg, 'remote', T0, 'b1') }
  assert.equal(P.pomodoroView(s, undefined, T0 + 20 * MIN, cfg).remainingMs, 5 * MIN)
  assert.equal(P.pomodoroView(s, undefined, T0 + 26 * MIN, cfg).state, 'focus_done')
})

test('fmtCountdown, ringDash and ringTone', () => {
  assert.equal(P.fmtCountdown(0), '00:00')
  assert.equal(P.fmtCountdown(299_001), '05:00')
  assert.equal(P.fmtCountdown(65 * MIN), '1:05:00')
  const r = P.ringDash(100, 0.25)
  assert.ok(Math.abs(r.length - 2 * Math.PI * 100) < 1e-9)
  assert.ok(Math.abs(r.offset - r.length * 0.75) < 1e-9)
  assert.equal(P.ringDash(10, NaN).offset, 2 * Math.PI * 10)
  assert.equal(P.ringTone('focus'), 'primary')
  assert.equal(P.ringTone('break'), 'secondary')
  assert.equal(P.ringTone('focus_paused'), 'tertiary')
  assert.equal(P.ringTone('ready'), 'neutral')
})

test('finishedTransition: bell only when a running phase reaches zero', () => {
  assert.equal(P.finishedTransition('focus', 'focus_done'), true)
  assert.equal(P.finishedTransition('focus', 'break_offer'), true)
  assert.equal(P.finishedTransition('break', 'break_done'), true)
  assert.equal(P.finishedTransition('break', 'ready'), true)
  assert.equal(P.finishedTransition('focus_paused', 'focus'), false)
  assert.equal(P.finishedTransition('ready', 'focus'), false)
  assert.equal(P.finishedTransition(null, 'focus_done'), false)
  assert.equal(P.finishedTransition('focus_done', 'focus_done'), false)
})

test('focusDueInstant: exact instant the target was reached, pauses excluded', () => {
  const e = entry([[T0, T0 + 10 * MIN], [T0 + 40 * MIN, null]], 'running')
  assert.equal(P.focusDueInstant(e, 25 * MIN, T0 + 50 * MIN), null)
  assert.equal(P.focusDueInstant(e, 25 * MIN, T0 + 70 * MIN), T0 + 55 * MIN)
  assert.equal(P.focusDueInstant(entry([[T0, null]], 'running'), 25 * MIN, T0 + 25 * MIN), T0 + 25 * MIN)
})

test('custom cycles, persisted config and labels', () => {
  const r = P.validateCustom({ focus: '30', short: '6', long: '18', cycles: '3' })
  assert.equal(r.ok && r.config.cycles_per_long_break, 3)
  assert.ok(P.validateCustom({ focus: '30', short: '6', long: '18', cycles: '13' }).errors.cycles)
  assert.deepEqual(P.normalizeConfig(null), cfg)
  assert.deepEqual(P.normalizeConfig({ focus_seconds: 'x' }), cfg)
  assert.deepEqual(P.normalizeConfig(r.config), r.config)
  assert.equal(P.configLabel(r.config), '30/6')
  assert.equal(P.pomodoroView(null, null, T0, r.config).perLong, 3)
})

test('stepValue moves to the neighbouring multiple inside 1…max', () => {
  assert.equal(P.stepValue(25, 1, 5, 600), 30)
  assert.equal(P.stepValue(27, -1, 5, 600), 25)
  assert.equal(P.stepValue(5, -1, 5, 600), 1)
  assert.equal(P.stepValue(1, 1, 5, 600), 5)
  assert.equal(P.stepValue(12, 1, 1, 12), 12)
})

test('the ring fills with elapsed time: a cap when idle, full at the end', () => {
  const ready = P.pomodoroView(null, null, T0, cfg)
  assert.equal(P.ringProgress(ready), P.RING_CAP)
  assert.equal(P.ringProgress({ state: 'focus', fraction: 0.25 }), 0.75)
  assert.equal(P.ringProgress({ state: 'focus_done', fraction: 0 }), 1)
})

test('cleanTitle drops an abandoned @ or # trigger only', () => {
  assert.equal(P.cleanTitle(' QA review @'), 'QA review')
  assert.equal(P.cleanTitle('#'), '')
  assert.equal(P.cleanTitle('C# y correo a@'), 'C# y correo a@')
})

test('the phase pill cycles the presets, then the user’s own durations, and keeps the blocks per long break', () => {
  const start = { ...P.presetConfig(P.PRESETS[0], 6) }
  const own = { focus_seconds: 2400, short_seconds: 420, long_seconds: 1200, cycles_per_long_break: 3 }
  let c = start
  for (const p of P.PRESETS.slice(1)) {
    c = P.cycleConfig(c, own)
    assert.equal(P.presetIdOf(c), p.id)
    assert.equal(c.cycles_per_long_break, 6)
  }
  c = P.cycleConfig(c, own)
  assert.deepEqual(c, { ...own, cycles_per_long_break: 6 })
  assert.deepEqual(P.cycleConfig(c, own), start)
})

test('without own durations the pill only visits the presets', () => {
  const last = P.presetConfig(P.PRESETS.at(-1), 4)
  assert.deepEqual(P.cycleConfig(last, null), P.presetConfig(P.PRESETS[0], 4))
  // A saved "own" value that equals a preset is not an extra stop.
  assert.deepEqual(P.cycleConfig(last, P.presetConfig(P.PRESETS[1], 4)), P.presetConfig(P.PRESETS[0], 4))
})
