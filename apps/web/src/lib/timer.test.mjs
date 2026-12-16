// node --test apps/web/src/lib/timer.test.mjs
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

// The local backend persists to localStorage: an in-memory stand-in.
const mem = new Map()
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => void mem.set(k, String(v)),
  removeItem: (k) => void mem.delete(k),
}

const T = await import('./timer.ts')
const { localBackend } = await import('./localBackend.ts')

const MIN = 60_000
const t0 = Date.parse('2026-12-15T09:00:00.000Z')
const at = (ms) => new Date(ms).toISOString()

function entry(segments, state) {
  const segs = segments.map(([a, b]) => ({ started_at: at(a), ended_at: b == null ? null : at(b) }))
  return {
    id: 'e1',
    description: 'Escribir',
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

// ---------------------------------------------------------------- ghost timers

const R = await import('./reconcile.ts')
const withId = (e, id, extra = {}) => ({ ...e, id, ...extra })

test('full refresh prunes active entries the server no longer lists (stopped + deleted elsewhere)', () => {
  const ghost = withId(entry([[t0, null]], 'running'), 'ghost')
  const pausedGhost = withId(entry([[t0, t0 + 5 * MIN]], 'paused'), 'paused-ghost')
  const live = withId(entry([[t0 + MIN, null]], 'running'), 'live')
  const done = withId(entry([[t0, t0 + 10 * MIN]], 'completed'), 'done')
  const tmp = withId(entry([[t0 + 2 * MIN, null]], 'running'), 'tmp-1', { _pending: true })
  const cache = { ghost, 'paused-ghost': pausedGhost, live, done, 'tmp-1': tmp }
  const fresh = { ...live, description: 'Desde el servidor' }

  const out = R.reconcileActiveEntries(cache, [fresh], new Set(['tmp-1']))
  assert.deepEqual(Object.keys(out).sort(), ['done', 'live', 'tmp-1'])
  assert.equal(out.live.description, 'Desde el servidor')
  // Without anything backing it, an optimistic timer the server never saw also goes.
  assert.equal(R.reconcileActiveEntries(cache, [fresh]).hasOwnProperty('tmp-1'), false)
})

test('range load drops an active ghost the server did not return; keeps live timers and optimistic work', () => {
  const now = t0 + 60 * MIN
  const from = t0 - 60 * MIN
  const to = t0 + 120 * MIN
  const ghost = withId(entry([[t0, null]], 'running'), 'ghost')
  const live = withId(entry([[t0 + MIN, null]], 'running'), 'live')
  const pending = withId(entry([[t0 + 2 * MIN, null]], 'running'), 'tmp-2', { _pending: true })
  const outside = withId(entry([[t0 - 5 * 60 * MIN, null]], 'paused'), 'old')
  outside.segments[0].ended_at = at(t0 - 4 * 60 * MIN)
  const staleRunning = withId(entry([[t0, null]], 'running'), 'stopped-elsewhere')
  const serverCopy = withId(entry([[t0, t0 + 20 * MIN]], 'completed'), 'stopped-elsewhere')
  const deleted = withId(entry([[t0, t0 + 5 * MIN]], 'completed'), 'gone', { deleted_at: at(t0 + 30 * MIN) })
  const cache = { ghost, live, 'tmp-2': pending, old: outside, 'stopped-elsewhere': staleRunning, gone: { ...deleted, deleted_at: null } }

  const out = R.reconcileRange(cache, [serverCopy, deleted], from, to, [live], new Set(), now)
  assert.equal(out.ghost, undefined, 'the ghost is pruned')
  assert.equal(out.gone, undefined, 'a deleted entry is removed')
  assert.equal(out['stopped-elsewhere'].state, 'completed', 'the server copy overwrites the stale running one')
  assert.ok(out.live, 'a timer the server still lists stays')
  assert.ok(out['tmp-2'], 'an optimistic create stays')
  assert.ok(out.old, 'entries outside the window are untouched')
})

// ---------------------------------------------------------------- stopTimer(at)

test('stop at an explicit instant closes the open segment there', () => {
  const e = entry([[t0, t0 + 10 * MIN], [t0 + 20 * MIN, null]], 'running')
  const now = at(t0 + 40 * MIN)
  const done = T.localStop(e, now, at(t0 + 35 * MIN))
  assert.equal(done.state, 'completed')
  assert.equal(done.end_time, at(t0 + 35 * MIN))
  assert.equal(done.segments.length, 2, 'the pause gap is kept')
  assert.equal(T.elapsedMs(done), 25 * MIN)
  // Clamped like the server: never in the future, never before the open segment.
  assert.equal(T.localStop(e, now, at(t0 + 90 * MIN)).end_time, now)
  assert.equal(T.localStop(e, now, at(t0 + 15 * MIN)).end_time, at(t0 + 20 * MIN))
  // Without `at`: now.
  assert.equal(T.localStop(e, now).end_time, now)
})

test('stop time validation: future, before the open segment, paused, invalid', () => {
  const now = t0 + 40 * MIN
  const running = entry([[t0, t0 + 10 * MIN], [t0 + 20 * MIN, null]], 'running')
  assert.equal(T.stopAtError(running, at(t0 + 35 * MIN), now), null)
  assert.equal(T.stopAtError(running, at(now + 500), now), null, 'tolerates 1 s of skew')
  assert.match(T.stopAtError(running, at(now + 5 * MIN), now), /futuro/)
  assert.match(T.stopAtError(running, at(t0 + 20 * MIN), now), /posterior/)
  assert.match(T.stopAtError(running, at(t0 + 5 * MIN), now), /posterior/)
  assert.match(T.stopAtError(running, 'ayer', now), /válida/)
  const paused = entry([[t0, t0 + 10 * MIN]], 'paused')
  assert.equal(T.stopAtError(paused, at(t0 + 30 * MIN), now), null)
  assert.match(T.stopAtError(paused, at(t0 + 5 * MIN), now), /pausa/)
  const done = entry([[t0, t0 + 10 * MIN]], 'completed')
  assert.match(T.stopAtError(done, at(t0 + 30 * MIN), now), /detenido/)
})

// ------------------------------------------------------ multi-segment updates

test('editing start or end of a completed multi-segment entry keeps the pauses', () => {
  const e = entry(
    [
      [t0, t0 + 10 * MIN],
      [t0 + 20 * MIN, t0 + 30 * MIN],
      [t0 + 45 * MIN, t0 + 60 * MIN],
    ],
    'completed',
  )
  assert.equal(T.elapsedMs(e), 35 * MIN)

  const earlier = T.applyTimePatch(e, { start_time: at(t0 - 5 * MIN) })
  assert.equal(earlier.segments.length, 3)
  assert.equal(earlier.segments[0].started_at, at(t0 - 5 * MIN))
  assert.deepEqual(earlier.segments.slice(1), e.segments.slice(1))
  assert.equal(earlier.start_time, at(t0 - 5 * MIN))
  assert.equal(T.elapsedMs(earlier), 40 * MIN)

  const later = T.applyTimePatch(e, { end_time: at(t0 + 50 * MIN) })
  assert.equal(later.segments.length, 3)
  assert.deepEqual(later.segments.slice(0, 2), e.segments.slice(0, 2))
  assert.equal(later.segments[2].ended_at, at(t0 + 50 * MIN))
  assert.equal(later.end_time, at(t0 + 50 * MIN))
  assert.equal(T.elapsedMs(later), 25 * MIN)

  const both = T.applyTimePatch(e, { start_time: at(t0 + 2 * MIN), end_time: at(t0 + 70 * MIN) })
  assert.equal(both.segments.length, 3, 'never collapsed into one segment')
  assert.equal(T.elapsedMs(both), 43 * MIN)

  // What the server rejects is rejected here too.
  assert.equal(T.applyTimePatch(e, { start_time: at(t0 + 10 * MIN) }), null, 'start past the first segment end')
  assert.equal(T.applyTimePatch(e, { end_time: at(t0 + 45 * MIN) }), null, 'end before the last segment start')
  assert.equal(T.applyTimePatch(e, {}), e)
})

test('single segments are replaced; active timers move only their start', () => {
  const one = entry([[t0, t0 + 10 * MIN]], 'completed')
  const moved = T.applyTimePatch(one, { start_time: at(t0 + 60 * MIN), end_time: at(t0 + 90 * MIN) })
  assert.deepEqual(moved.segments, [{ started_at: at(t0 + 60 * MIN), ended_at: at(t0 + 90 * MIN) }])
  assert.equal(T.applyTimePatch(one, { start_time: at(t0 + 60 * MIN), end_time: at(t0 + 30 * MIN) }), null)

  const now = t0 + 40 * MIN
  const run = entry([[t0, t0 + 10 * MIN], [t0 + 20 * MIN, null]], 'running')
  const r = T.applyTimePatch(run, { start_time: at(t0 - 5 * MIN) }, now)
  assert.equal(r.segments[0].started_at, at(t0 - 5 * MIN))
  assert.equal(r.segments[1].ended_at, null)
  assert.equal(r.end_time, null)
  assert.equal(T.applyTimePatch(run, { end_time: at(t0 + 30 * MIN) }, now), null, 'active timers have no editable end')
})

// -------------------------------------------------------------------- pomodoro

function session(over = {}) {
  return {
    id: 's1',
    block_id: 'b1',
    cycle_index: 1,
    cycles_per_long_break: 4,
    phase: 'focus',
    entry_id: 'e1',
    focus_seconds: 25 * 60,
    short_seconds: 5 * 60,
    long_seconds: 20 * 60,
    due_at: at(t0 + 25 * MIN),
    paused: false,
    remaining_seconds: 25 * 60,
    version: 1,
    updated_at: at(t0),
    ...over,
  }
}

test('remaining time is derived from the entry segments, pauses excluded', () => {
  const s = session()
  const run = entry([[t0, t0 + 10 * MIN], [t0 + 20 * MIN, null]], 'running')
  // 10 min worked + 5 min in the open segment at t0+25.
  assert.equal(T.pomodoroRemainingMs(s, run, t0 + 25 * MIN), 10 * MIN)
  assert.equal(T.pomodoroFocusDueMs(s, run), t0 + 35 * MIN)
  assert.equal(T.pomodoroRemainingMs(s, run, t0 + 99 * MIN), 0, 'never negative')
  assert.equal(T.pomodoroProgress(s, run, t0 + 25 * MIN), 0.6)
  // Without the entry (another device): due_at, else the paused snapshot.
  assert.equal(T.pomodoroRemainingMs(s, null, t0 + 20 * MIN), 5 * MIN)
  assert.equal(T.pomodoroRemainingMs(session({ paused: true, due_at: null, remaining_seconds: 600 }), null, t0), 10 * MIN)
})

test('the session follows its entry: pause, resume, early stop, discard, completion', () => {
  let s = session()
  let e = entry([[t0, null]], 'running')
  s = T.pomodoroSyncEntry(s, e, t0)
  assert.equal(s.due_at, at(t0 + 25 * MIN))
  assert.equal(T.pomodoroSyncEntry(s, e, t0 + MIN), s, 'unchanged → same object')

  e = T.localPause(e, at(t0 + 10 * MIN))
  s = T.pomodoroSyncEntry(s, e, t0 + 10 * MIN)
  assert.equal(s.paused, true)
  assert.equal(s.due_at, null)
  assert.equal(s.remaining_seconds, 15 * 60)

  e = T.localResume(e, at(t0 + 20 * MIN))
  s = T.pomodoroSyncEntry(s, e, t0 + 20 * MIN)
  assert.equal(s.paused, false)
  assert.equal(s.due_at, at(t0 + 35 * MIN))

  const early = T.pomodoroSyncEntry(s, T.localStop(e, at(t0 + 30 * MIN)), t0 + 30 * MIN)
  assert.equal(early.phase, 'idle')
  assert.equal(early.cycle_index, 1, 'an early stop counts no cycle')
  assert.equal(T.pomodoroBreakReady(early), false)
  assert.equal(T.pomodoroStartBreak(early, t0 + 31 * MIN), null)

  const discarded = T.pomodoroSyncEntry(s, { ...e, deleted_at: at(t0 + 30 * MIN) }, t0 + 30 * MIN)
  assert.equal(discarded.phase, 'idle')
  assert.equal(discarded.remaining_seconds, 25 * 60)

  const full = T.pomodoroSyncEntry(s, T.localStop(e, at(t0 + 35 * MIN)), t0 + 35 * MIN)
  assert.equal(T.pomodoroBreakReady(full), true)
  assert.equal(full.cycle_index, 2)
  assert.ok(full.version > s.version)
})

test('due resolution stops the same entry exactly at due and advances once', () => {
  const s = session()
  const e = entry([[t0, t0 + 10 * MIN], [t0 + 20 * MIN, null]], 'running')
  assert.equal(T.pomodoroResolveDue(s, e, t0 + 20 * MIN), null, 'not due yet')
  const r = T.pomodoroResolveDue(session({ due_at: at(t0 + 35 * MIN) }), e, t0 + 50 * MIN)
  assert.equal(r.entry.id, 'e1')
  assert.equal(r.entry.state, 'completed')
  assert.equal(r.entry.end_time, at(t0 + 35 * MIN), 'closed at the due time, not when the device woke')
  assert.equal(T.elapsedMs(r.entry), 25 * MIN)
  assert.equal(r.session.phase, 'idle')
  assert.equal(r.session.cycle_index, 2)
  assert.equal(T.pomodoroResolveDue(r.session, r.entry, t0 + 60 * MIN), null, 'exactly once')
  // A paused block never expires.
  assert.equal(T.pomodoroResolveDue(session({ paused: true, due_at: null }), e, t0 + 99 * MIN), null)
})

test('four blocks: short breaks, then a long one, wrapping the cycle', () => {
  let s = session({ phase: 'idle', due_at: null, remaining_seconds: 25 * 60 })
  for (let block = 1; block <= 4; block++) {
    s = { ...s, phase: 'focus', cycle_index: s.cycle_index }
    assert.equal(T.pomodoroBreakPhase(s), block === 4 ? 'long_break' : 'short_break', `before block ${block}`)
    s = T.pomodoroCompleteFocus(s, t0)
    assert.equal(s.cycle_index, block === 4 ? 1 : block + 1)
    const brk = T.pomodoroStartBreak(s, t0)
    assert.equal(brk.phase, block === 4 ? 'long_break' : 'short_break')
    assert.equal(brk.due_at, at(t0 + (block === 4 ? 20 : 5) * MIN))
    const due = T.pomodoroResolveDue(brk, null, t0 + 30 * MIN)
    assert.equal(due.entry, null, 'breaks are never logged')
    s = due.session
    assert.equal(s.phase, 'idle')
    assert.equal(s.remaining_seconds, 25 * 60)
  }
  assert.equal(s.cycle_index, 1)
  // Skip and reset.
  const ready = T.pomodoroCompleteFocus({ ...s, phase: 'focus', cycle_index: 3 }, t0)
  assert.equal(T.pomodoroSkipBreak(ready, t0).remaining_seconds, 25 * 60)
  assert.equal(T.pomodoroSkipBreak(session(), t0), null, 'cannot skip a focus block')
  const reset = T.pomodoroReset(ready, t0)
  assert.equal(reset.cycle_index, 1)
  assert.equal(reset.phase, 'idle')
  assert.equal(T.pomodoroReset(reset, t0), reset)
})

// ----------------------------------------------- local-only backend lifecycle

const req = (method, path, body) => localBackend.request(method, path, { body })

test('local backend: stop with {at}, and multi-segment PATCH keeps pauses', async () => {
  localBackend.reset()
  const start = new Date(Date.now() - 30 * MIN).toISOString()
  const e = await req('POST', '/timers/start', { description: 'Redondear', started_at: start })
  assert.equal(e.start_time, start)
  const stopAt = new Date(Date.parse(start) + 20 * MIN).toISOString()
  const done = await req('POST', `/timers/${e.id}/stop`, { at: stopAt })
  assert.equal(done.end_time, stopAt)

  const r = await req('POST', '/timers/start', { description: 'Pausas', started_at: start })
  await req('POST', `/timers/${r.id}/pause`)
  await req('POST', `/timers/${r.id}/resume`)
  const stopped = await req('POST', `/timers/${r.id}/stop`)
  assert.equal(stopped.segments.length, 2)
  const newStart = new Date(Date.parse(start) - 10 * MIN).toISOString()
  const patched = await req('PATCH', `/entries/${r.id}`, { start_time: newStart })
  assert.equal(patched.segments.length, 2)
  assert.equal(patched.segments[0].started_at, newStart)
  assert.equal(patched.segments[1].started_at, stopped.segments[1].started_at)
})

test('local backend: Pomodoro start is idempotent, exclusive per device and closes on wake', async () => {
  localBackend.reset()
  assert.deepEqual(await req('GET', '/pomodoro'), { session: null })
  const body = { block_id: 'blk-1', focus_seconds: 1500, short_seconds: 300, long_seconds: 1200, entry: { description: 'Tesis' } }
  const first = await req('POST', '/pomodoro/start', body)
  assert.equal(first.session.phase, 'focus')
  assert.equal(first.session.entry_id, first.started.id)
  assert.equal(first.started.description, 'Tesis')
  const retry = await req('POST', '/pomodoro/start', body)
  assert.equal(retry.session.id, first.session.id)
  assert.equal((await req('GET', '/timers')).length, 1)
  await assert.rejects(req('POST', '/pomodoro/start', { ...body, block_id: 'blk-2' }), (e) => e.status === 409)

  // Pause freezes, resume recomputes due from the segments.
  await req('POST', `/timers/${first.started.id}/pause`)
  const paused = (await req('GET', '/pomodoro')).session
  assert.equal(paused.paused, true)
  assert.equal(paused.due_at, null)
  await req('POST', `/timers/${first.started.id}/resume`)
  assert.equal((await req('GET', '/pomodoro')).session.paused, false)
  // Early stop cancels the block without counting it.
  await req('POST', `/timers/${first.started.id}/stop`)
  const cancelled = (await req('GET', '/pomodoro')).session
  assert.equal(cancelled.phase, 'idle')
  assert.equal(cancelled.cycle_index, 1)
  await assert.rejects(req('POST', '/pomodoro/break'), (e) => e.status === 409)

  // A block that expired while the page was closed is closed at its due time.
  const started = new Date(Date.now() - 30 * MIN).toISOString()
  const late = await req('POST', '/pomodoro/start', { ...body, block_id: 'blk-3', entry: { description: 'Tarde', started_at: started } })
  const woke = (await req('GET', '/pomodoro')).session
  assert.equal(woke.phase, 'idle')
  assert.equal(woke.remaining_seconds, 0, 'break ready')
  assert.equal(woke.cycle_index, 2)
  const closed = await req('GET', `/entries/${late.started.id}`)
  assert.equal(closed.state, 'completed')
  assert.equal(Date.parse(closed.end_time) - Date.parse(started), 25 * MIN)
  assert.equal((await req('GET', '/timers')).length, 0)

  // Break (not logged), skip, reset.
  const entriesBefore = (await req('GET', '/entries')).length
  const brk = (await req('POST', '/pomodoro/break')).session
  assert.equal(brk.phase, 'short_break')
  assert.equal((await req('GET', '/entries')).length, entriesBefore, 'breaks create no entries')
  const skipped = (await req('POST', '/pomodoro/skip')).session
  assert.equal(skipped.phase, 'idle')
  assert.equal(skipped.cycle_index, 2)
  const reset = (await req('POST', '/pomodoro/reset')).session
  assert.equal(reset.cycle_index, 1)
  assert.equal((await req('GET', '/entries')).length, entriesBefore, 'reset keeps logged entries')

  // Deleting the running focus entry cancels the block.
  const del = await req('POST', '/pomodoro/start', { ...body, block_id: 'blk-4' })
  await req('DELETE', `/entries/${del.started.id}`)
  const after = (await req('GET', '/pomodoro')).session
  assert.equal(after.phase, 'idle')
  assert.equal(after.cycle_index, 1)
})

// --------------------------------------------------------------------------
// «Dividir aquí» and report evidence (local backend mirrors the server)
// --------------------------------------------------------------------------

test('splitSegments keeps pauses and previewSplit sums each half', () => {
  // 09:00–10:00, pause, 10:30–11:00.
  const e = entry([[t0, t0 + 60 * MIN], [t0 + 90 * MIN, t0 + 120 * MIN]], 'completed')
  const inside = T.splitSegments(e, at(t0 + 100 * MIN))
  assert.deepEqual(inside.before.map((s) => [s.started_at, s.ended_at]), [
    [at(t0), at(t0 + 60 * MIN)],
    [at(t0 + 90 * MIN), at(t0 + 100 * MIN)],
  ])
  assert.deepEqual(inside.after.map((s) => [s.started_at, s.ended_at]), [[at(t0 + 100 * MIN), at(t0 + 120 * MIN)]])
  assert.deepEqual(T.previewSplit(e, at(t0 + 100 * MIN)), { firstMs: 70 * MIN, secondMs: 20 * MIN })
  // In the pause: whole segments move, nothing is cut.
  assert.deepEqual(T.previewSplit(e, at(t0 + 75 * MIN)), { firstMs: 60 * MIN, secondMs: 30 * MIN })
  // Edges, running timers and bad input are refused with a reason.
  assert.ok(T.splitAtError(e, at(t0)))
  assert.ok(T.splitAtError(e, at(t0 + 120 * MIN)))
  assert.ok(T.splitAtError(e, 'nope'))
  assert.equal(T.splitAtError(e, at(t0 + 30 * MIN)), null)
  assert.ok(T.splitAtError(entry([[t0, null]], 'running'), at(t0 + MIN)))
  assert.equal(T.previewSplit(e, at(t0)), null)
})

test('local backend: split, tag badges and paginated report evidence', async () => {
  localBackend.reset()
  const req = (m, p, o = {}) => localBackend.request(m, p, o)
  // Badges: one emoji or a Material key; two emojis are refused.
  const tag = await req('POST', '/tags', { body: { name: 'Remoto', icon: '👩🏽‍💻' } })
  assert.equal(tag.icon, '👩🏽‍💻')
  const kept = await req('PATCH', `/tags/${tag.id}`, { body: { name: 'Remote' } })
  assert.equal(kept.icon, '👩🏽‍💻')
  await assert.rejects(req('PATCH', `/tags/${tag.id}`, { body: { icon: '🎯🎯' } }), (e) => e.status === 422 && e.field === 'icon')
  assert.equal((await req('PATCH', `/tags/${tag.id}`, { body: { icon: null } })).icon, null)

  const day = '2026-12-14'
  const base = Date.parse(`${day}T00:00:00.000Z`)
  const mk = (id, startMin, project_id, files, tag_ids = []) => ({
    id,
    description: id,
    notes: `notes ${id}`,
    project_id,
    task_id: null,
    tag_ids,
    quick_activity_id: null,
    kind: 'logged',
    state: 'completed',
    segments: [{ started_at: at(base + startMin * MIN), ended_at: at(base + (startMin + 60) * MIN) }],
    start_time: at(base + startMin * MIN),
    end_time: at(base + (startMin + 60) * MIN),
    created_at: at(base),
    updated_at: at(base),
    attachments: Array.from({ length: files }, (_, i) => ({ id: `${id}-a${i}`, entry_id: id, name: `f${i}.png`, content_type: 'image/png', size_bytes: 10 + i, created_at: at(base) })),
  })
  await req('PUT', '/settings', { body: { timezone: 'UTC' } })
  await req('POST', '/backup/restore', {
    body: {
      entries: [mk('e-a', 60, 'p1', 3, [tag.id]), mk('e-b', 180, null, 2), mk('e-c', 300, 'p2', 9), { ...mk('e-d', 400, 'p1', 2), deleted_at: at(base) }],
      settings: { timezone: 'UTC' },
    },
  })
  const page = (q) => req('GET', '/reports/attachments', { query: { from: day, to: day, ...q } })
  const p1 = await page({})
  assert.equal(p1.items.length, 12)
  assert.equal(p1.items[0].entry_id, 'e-c')
  assert.equal(p1.items[0].id, 'e-c-a8', 'attachment id DESC within an entry')
  assert.equal(p1.items[0].mime_type, 'image/png')
  const p2 = await page({ cursor: p1.next_cursor })
  assert.equal(p2.items.length, 2)
  assert.equal(p2.next_cursor, null)
  assert.deepEqual(new Set([...p1.items, ...p2.items].map((i) => i.id)).size, 14)
  assert.equal((await page({ include_unassigned: true })).items.length, 2)
  assert.equal((await page({ project_ids: 'p1,__none__' })).items.length, 5)
  assert.equal((await page({ tag_ids: tag.id })).items.length, 3)
  assert.equal((await page({ limit: 500 })).items.length, 14)
  await assert.rejects(page({ cursor: 'bad' }), (e) => e.status === 422 && e.field === 'cursor')

  // Split: original keeps notes and files, the new entry gets the rest.
  const split = await req('POST', '/entries/e-a/split', { body: { split_at: at(base + 80 * MIN) } })
  assert.equal(split.first.id, 'e-a')
  assert.equal(split.first.end_time, at(base + 80 * MIN))
  assert.equal(split.first.attachments.length, 3)
  assert.equal(split.first.notes, 'notes e-a')
  assert.equal(split.second.start_time, at(base + 80 * MIN))
  assert.equal(split.second.end_time, at(base + 120 * MIN))
  assert.equal(split.second.notes, '')
  assert.deepEqual(split.second.attachments, [])
  assert.deepEqual(split.second.tag_ids, [tag.id])
  assert.notEqual(split.second.id, 'e-a')
  await assert.rejects(req('POST', '/entries/e-a/split', { body: { split_at: at(base) } }), (e) => e.status === 422 && e.field === 'split_at')
})

// ---------------------------------------------------------------------------
// Offline outbox durability (Fable audit C1)
// ---------------------------------------------------------------------------

const O = await import('./outbox.ts')
const { storage: S } = await import('./storage.ts')
const { ApiError: AE, NetworkError: NE } = await import('./errors.ts')

const tid = (n) => `tmp-0000000${n}-0000-4000-8000-00000000000${n}`
const TID1 = tid(1)
const TID2 = tid(2)
const TID3 = tid(3)
const TID4 = tid(4)
const TID5 = tid(5)

function resetOutbox() {
  S.setOutbox([])
  S.setIdMap({})
}

/** Fake server: records what it received; `reply(op)` returns or throws. */
function fakeServer(reply) {
  const sent = []
  return {
    sent,
    send: async (op) => {
      sent.push({ method: op.method, path: op.path, body: op.body })
      return reply(op)
    },
  }
}

test('outbox: START succeeds, a rejected op is dropped, the queued STOP goes out with the server id', async () => {
  resetOutbox()
  O.enqueueOp({ method: 'POST', path: '/timers/start', body: { description: 'Leer', started_at: at(t0) }, tempId: TID1, label: 'Iniciar' })
  O.enqueueOp({ method: 'PATCH', path: `/entries/${TID1}`, body: { tag_ids: ['bad'] }, label: 'Guardar' })
  O.enqueueOp({ method: 'POST', path: `/timers/${TID1}/stop`, body: { at: at(t0 + 10 * MIN) }, label: 'Detener' })
  const srv = fakeServer((op) => {
    if (op.path === '/timers/start') return { started: { id: 'srv-1' }, stopped: [] }
    if (op.method === 'PATCH') throw new AE(422, 'Etiqueta inválida', 'validation_failed', 'tag_ids')
    return { id: 'srv-1' }
  })
  const drops = []
  const res = await O.flushQueue({ send: srv.send, onDrop: (op, reason) => drops.push([op.label, reason]) })
  assert.equal(res.done, true)
  assert.deepEqual(drops, [['Guardar', 'rejected']])
  assert.deepEqual(
    srv.sent.map((s) => `${s.method} ${s.path}`),
    ['POST /timers/start', 'PATCH /entries/srv-1', 'POST /timers/srv-1/stop'],
  )
  assert.ok(srv.sent.every((s) => !s.path.includes('tmp-')), 'a raw tmp-* path never reaches the server')
  assert.deepEqual(S.getOutbox(), [])
  assert.equal(S.getIdMap()[TID1], 'srv-1')
  // A change made later from a screen still holding the tmp id is remapped when queued.
  const late = O.enqueueOp({ method: 'POST', path: `/timers/${TID1}/resume`, label: 'Reanudar' })
  assert.equal(late.path, '/timers/srv-1/resume')
})

test('outbox: the id map and remapped ops are on disk before the next op is sent (reload-safe)', async () => {
  resetOutbox()
  O.enqueueOp({ method: 'POST', path: '/timers/start', body: {}, tempId: TID2, label: 'Iniciar' })
  O.enqueueOp({ method: 'POST', path: `/timers/${TID2}/stop`, body: { at: at(t0) }, label: 'Detener' })
  // START reaches the server, then the network drops before STOP.
  const srv = fakeServer((op) => {
    if (op.path === '/timers/start') return { started: { id: 'srv-2' } }
    throw new NE()
  })
  const res = await O.flushQueue({ send: srv.send })
  assert.equal(res.done, false)
  const disk = S.getOutbox()
  assert.equal(disk.length, 1)
  assert.equal(disk[0].path, '/timers/srv-2/stop')
  assert.equal(disk[0].attempts, 1)
  assert.equal(S.getIdMap()[TID2], 'srv-2')
})

test('outbox: 503, 429, 408 and network errors keep the op; other 4xx drop it', async () => {
  for (const err of [new AE(503, 'caído'), new AE(500, 'x'), new AE(429, 'lento'), new AE(408, 'timeout'), new NE(), new TypeError('Failed to fetch')]) {
    resetOutbox()
    const op = O.enqueueOp({ method: 'POST', path: '/timers/srv-9/pause', body: { at: at(t0) }, label: 'Pausar' })
    const res = await O.flushQueue({
      send: async () => {
        throw err
      },
    })
    assert.equal(res.done, false, `${err.message} must not finish the queue`)
    assert.equal(res.blockedBy, err)
    assert.deepEqual(S.getOutbox().map((o) => o.id), [op.id], `${err.message} must keep the op`)
  }
  for (const err of [new AE(404, 'no existe'), new AE(409, 'conflicto'), new AE(422, 'inválido')]) {
    resetOutbox()
    O.enqueueOp({ method: 'POST', path: '/timers/srv-9/pause', label: 'Pausar' })
    let dropped = null
    const res = await O.flushQueue({
      send: async () => {
        throw err
      },
      onDrop: (op, reason, e) => (dropped = [reason, e.status]),
    })
    assert.equal(res.done, true)
    assert.deepEqual(dropped, ['rejected', err.status])
    assert.deepEqual(S.getOutbox(), [])
  }
})

test('outbox: an op enqueued while the flush awaits the server is not lost', async () => {
  resetOutbox()
  O.enqueueOp({ method: 'POST', path: '/timers/start', body: {}, tempId: TID3, label: 'Iniciar' })
  let release
  const gate = new Promise((r) => (release = r))
  const sent = []
  const flushing = O.flushQueue({
    send: async (op) => {
      sent.push(`${op.method} ${op.path}`)
      if (op.path === '/timers/start') {
        await gate
        return { started: { id: 'srv-3' } }
      }
      return {}
    },
  })
  // While START is on its way, the user edits and stops the queued timer.
  O.enqueueOp({ method: 'PATCH', path: `/entries/${TID3}`, body: { description: 'Escribir' }, label: 'Guardar' })
  O.enqueueOp({ method: 'POST', path: `/timers/${TID3}/stop`, body: { at: at(t0) }, label: 'Detener' })
  release()
  const res = await flushing
  assert.equal(res.done, true)
  assert.deepEqual(sent, ['POST /timers/start', 'PATCH /entries/srv-3', 'POST /timers/srv-3/stop'])
  assert.deepEqual(S.getOutbox(), [])
})

test('outbox: ops on a create that was rejected are dropped as orphans, never sent with tmp-*', async () => {
  resetOutbox()
  O.enqueueOp({ method: 'POST', path: '/timers/start', body: {}, tempId: TID4, label: 'Iniciar' })
  O.enqueueOp({ method: 'POST', path: `/timers/${TID4}/stop`, label: 'Detener' })
  const srv = fakeServer(() => {
    throw new AE(422, 'Proyecto archivado')
  })
  const drops = []
  const res = await O.flushQueue({ send: srv.send, onDrop: (op, reason) => drops.push(reason) })
  assert.equal(res.done, true)
  assert.deepEqual(drops, ['rejected', 'orphan'])
  assert.deepEqual(srv.sent.map((s) => s.path), ['/timers/start'])
})

test('outbox: an op waiting on a create still in flight stays queued; a create jumps ahead of its dependants', async () => {
  resetOutbox()
  O.enqueueOp({ method: 'PATCH', path: `/entries/${TID5}`, body: { description: 'x' }, label: 'Guardar' })
  let res = await O.flushQueue({ send: async () => ({}), inFlight: (t) => t === TID5 })
  assert.equal(res.done, false)
  assert.equal(res.blockedBy.code, O.WAITING_ON_CREATE)
  assert.equal(S.getOutbox().length, 1)
  // The in-flight start failed offline and is queued now: it goes first.
  O.enqueueOp({ method: 'POST', path: '/timers/start', body: {}, tempId: TID5, label: 'Iniciar' })
  assert.deepEqual(S.getOutbox().map((o) => o.label), ['Iniciar', 'Guardar'])
  const sent = []
  res = await O.flushQueue({
    send: async (op) => {
      sent.push(op.path)
      return op.tempId ? { started: { id: 'srv-5' } } : {}
    },
  })
  assert.equal(res.done, true)
  assert.deepEqual(sent, ['/timers/start', '/entries/srv-5'])
})

test('outbox: a guard can skip a stale replay (Pomodoro block changed meanwhile)', async () => {
  resetOutbox()
  O.enqueueOp({ method: 'POST', path: '/pomodoro/skip', body: { at: at(t0), block_id: 'old' }, label: 'Omitir descanso' })
  const drops = []
  const sent = []
  const res = await O.flushQueue({
    send: async (op) => sent.push(op.path),
    guard: (op) => op.body.block_id === 'new',
    onDrop: (_op, reason) => drops.push(reason),
  })
  assert.equal(res.done, true)
  assert.deepEqual(sent, [])
  assert.deepEqual(drops, ['stale'])
})

test('live notification: primary timer, count and an effective start that excludes pauses', async () => {
  const N = await import('./notifications.ts')
  const now = t0 + 60 * MIN
  const paused = { ...entry([[t0, t0 + 10 * MIN]], 'paused'), id: 'p1', description: 'Pausado' }
  // Ran 20 min, paused 10, running again for 15: 35 min elapsed.
  const running = { ...entry([[t0 + 5 * MIN, t0 + 25 * MIN], [t0 + 45 * MIN, null]], 'running'), id: 'r1', description: '  Deep Work  ' }
  const st = N.buildTimerNotificationState([paused, running], true, now, T.elapsedMs, (t) => t.description.trim() || null)
  assert.equal(st.running_count, 2)
  assert.equal(st.primary_entry_id, 'r1')
  assert.equal(st.primary_title, 'Deep Work')
  assert.equal(st.paused, false)
  assert.equal(st.effective_start_epoch_ms, now - 35 * MIN)
  const onlyPaused = N.buildTimerNotificationState([paused], false, now, T.elapsedMs, () => null)
  assert.deepEqual([onlyPaused.primary_entry_id, onlyPaused.paused, onlyPaused.enabled, onlyPaused.effective_start_epoch_ms], ['p1', true, false, now - 10 * MIN])
  const none = N.buildTimerNotificationState([], true, now, T.elapsedMs, () => null)
  assert.deepEqual(none, { enabled: true, running_count: 0, primary_entry_id: null, primary_title: null, effective_start_epoch_ms: null, paused: false })
})

test('outbox: words like «tmp-file» in a description are text, not temp ids', async () => {
  resetOutbox()
  assert.deepEqual(O.tmpIdsIn('{"description":"borrar tmp-file y tmp-2"}'), [])
  assert.deepEqual(O.tmpIdsIn(`/timers/${TID1}/stop`), [TID1])
  assert.deepEqual(O.tmpIdsIn('tmp-lzx8q2k1abc9def0mq'), ['tmp-lzx8q2k1abc9def0mq'])
  O.enqueueOp({ method: 'PATCH', path: '/entries/srv-7', body: { description: 'limpiar tmp-cache' }, label: 'Guardar' })
  const sent = []
  const res = await O.flushQueue({ send: async (op) => sent.push(op.body.description) })
  assert.equal(res.done, true)
  assert.deepEqual(sent, ['limpiar tmp-cache'])
})

// ---------------------------------------------------------------------------
// Wear bridge: BT-only optimistic snapshot, tmp-* hints and zero-tap watch pairing
// ---------------------------------------------------------------------------

const W = await import('./wearBridge.ts')

test('offline wear snapshot mirrors phone timers, catalog, goals and accent, marked stale', () => {
  const now = new Date(2026, 11, 16, 10, 0, 0).getTime()
  const iso = (ms) => new Date(ms).toISOString()
  const running = {
    id: 'tmp-11111111-2222-4333-8444-555555555555',
    description: '',
    notes: '',
    project_id: 'p1',
    tag_ids: ['t1'],
    quick_activity_id: null,
    kind: 'logged',
    state: 'running',
    // 30 min, a pause, then 15 min still open.
    segments: [
      { started_at: iso(now - 60 * MIN), ended_at: iso(now - 30 * MIN) },
      { started_at: iso(now - 15 * MIN), ended_at: null },
    ],
    start_time: iso(now - 60 * MIN),
    created_at: iso(now),
    updated_at: iso(now),
    attachments: [],
    _pending: true,
  }
  const paused = { ...running, id: 'srv-paused', description: 'Leer', project_id: null, tag_ids: [], state: 'paused', segments: [{ started_at: iso(now - 10 * MIN), ended_at: iso(now - 5 * MIN) }], _pending: false }
  const yesterday = { ...paused, id: 'old', state: 'completed', segments: [{ started_at: iso(now - 26 * 60 * MIN), ended_at: iso(now - 25 * 60 * MIN) }] }
  const planned = { ...paused, id: 'plan', kind: 'planned', state: 'completed' }
  const catalog = {
    clients: [],
    tasks: [],
    projects: [
      { id: 'p1', name: 'Tesis', color: '#315F4B', icon: '📚', pinned: false, archived: false },
      { id: 'p2', name: 'archivado', color: '#000000', pinned: false, archived: true },
    ],
    tags: [{ id: 't1', name: 'foco', color: null, archived: false }],
    quick_activities: [
      { id: 'q2', name: 'B', description: '', tag_ids: [], color: '#111111', sort_order: 2, pinned_to_wear: true, archived: false },
      { id: 'q1', name: 'A', description: '', tag_ids: [], color: '#222222', icon: '☕', sort_order: 1, pinned_to_wear: true, archived: false },
      { id: 'q3', name: 'C', description: '', tag_ids: [], color: '#333333', sort_order: 0, pinned_to_wear: false, archived: false },
    ],
  }
  const snap = W.buildOfflineWearSnapshot({
    now,
    timers: [running, paused],
    entries: [paused, yesterday, planned],
    catalog,
    goals: [{ id: 'g1', name: 'Diaria', target_seconds: 7200, period: 'daily', scope: 'all', archived: false }],
    progress: { g1: { goal_id: 'g1', actual_seconds: 3600, target_seconds: 7200, pacing_status: 'behind' } },
    pomodoro: null,
    accentDarkHex: '#a7d0b3',
    pendingOps: 2,
    idMap: { 'tmp-aaaaaaaa-0000-4000-8000-000000000000': 'srv-1' },
    pendingRefs: [running.id],
  })
  assert.equal(snap.stale, true)
  assert.equal(snap.pending_phone_actions, 2)
  assert.equal(snap.server_time_ms, now)
  assert.equal(snap.accent_dark_hex, '#A7D0B3')
  assert.equal(snap.daily_goal_target_ms, 7_200_000)
  const [r, p] = snap.active_timers
  assert.equal(r.entry_id, running.id)
  assert.equal(r.name, 'Tesis') // no description: the project name, like the server
  assert.equal(r.color, '#315F4B')
  assert.equal(r.icon, '📚')
  assert.equal(r.state, 'running')
  assert.equal(r.elapsed_ms, 45 * MIN)
  assert.equal(r.accumulated_ms, 30 * MIN)
  assert.equal(r.running_since_ms, now - 15 * MIN)
  assert.equal(p.name, 'Leer')
  assert.equal(p.state, 'paused')
  assert.equal(p.elapsed_ms, 5 * MIN)
  assert.equal(p.running_since_ms, undefined)
  // Today only, logged only, each entry once: 45 + 5 min.
  assert.equal(snap.today_total_ms, 50 * MIN)
  assert.deepEqual(snap.quick_activities.map((q) => q.id), ['q1', 'q2'])
  assert.deepEqual(snap.projects.map((x) => x.id), ['p1'])
  assert.deepEqual(snap.tags.map((x) => x.name), ['foco'])
  assert.deepEqual(snap.goals_summary, [{ id: 'g1', name: 'Diaria', actual_ms: 3_600_000, target_ms: 7_200_000, pacing: 'behind', period: 'day', scope: { type: 'all' } }])
  assert.deepEqual(snap.phone_id_aliases, { 'tmp-aaaaaaaa-0000-4000-8000-000000000000': 'srv-1' })
  assert.deepEqual(snap.phone_pending_refs, [running.id])
  assert.ok(JSON.stringify(snap).length < 4096)
})

test('phone id hints: only tmp-* aliases, pending minus already-resolved', () => {
  const h = W.phoneIdHints({ 'tmp-a': 'real-a', 'tmp-b': 'tmp-c', other: 'x' }, ['tmp-a', 'tmp-d', 'tmp-d', 'srv-e'])
  assert.deepEqual(h.phone_id_aliases, { 'tmp-a': 'real-a' })
  assert.deepEqual(h.phone_pending_refs, ['tmp-d'])
})

function pairerHarness() {
  const h = {
    account: { userId: 'u1', serverUrl: 'https://chrono.example' },
    online: true,
    watches: [{ id: 'w1', display_name: 'Galaxy', is_nearby: true, has_app: true }],
    codes: 0,
    pushes: [],
    reached: 1,
    codeError: null,
    snapshots: 0,
    toasts: [],
    record: null,
    clock: 1_000_000,
  }
  h.pairer = W.createWatchAutoPairer({
    account: () => h.account,
    listWatches: async () => h.watches,
    createPairCode: async () => {
      if (h.codeError) throw h.codeError
      h.codes++
      return { code: String(100000 + h.codes), expires_at: new Date(h.clock + 5 * MIN).toISOString() }
    },
    pushPairConfig: async (url, code, ttl) => {
      h.pushes.push({ url, code, ttl })
      return { reached: h.reached }
    },
    pushSnapshot: async () => void h.snapshots++,
    notify: (m) => h.toasts.push(m),
    online: () => h.online,
    read: () => h.record,
    write: (r) => void (h.record = r),
    now: () => h.clock,
  })
  return h
}

test('auto-pair: first sign-in pairs the watch once, then only when account, server or watch change', async () => {
  const h = pairerHarness()
  assert.equal(await h.pairer.run(), 'paired')
  assert.deepEqual(h.pushes, [{ url: 'https://chrono.example', code: '100001', ttl: 5 * MIN }])
  assert.deepEqual(h.record, { user_id: 'u1', server_url: 'https://chrono.example', watch_ids: ['w1'], at: h.clock })
  assert.equal(h.snapshots, 1)
  assert.deepEqual(h.toasts, ['Reloj vinculado automáticamente a tu cuenta'])

  // App restart with the same account: nothing is minted.
  assert.equal(await h.pairer.run(), 'already')
  assert.equal(h.codes, 1)

  // Another account on this phone → the watch follows it.
  h.account = { userId: 'u2', serverUrl: 'https://chrono.example' }
  assert.equal(await h.pairer.run(), 'paired')
  assert.equal(h.record.user_id, 'u2')
  // Another server URL → paired again.
  h.account = { userId: 'u2', serverUrl: 'https://tracker.lan' }
  assert.equal(await h.pairer.run(), 'paired')
  // A second watch appears → paired, both remembered.
  h.watches = [...h.watches, { id: 'w2', display_name: 'Pixel', is_nearby: false, has_app: true }]
  assert.equal(await h.pairer.run(), 'paired')
  assert.deepEqual(h.record.watch_ids, ['w1', 'w2'])
  assert.equal(h.codes, 4)
})

test('auto-pair: no watch, local/offline sessions and concurrent calls never mint extra codes', async () => {
  const h = pairerHarness()
  h.watches = [{ id: 'w0', display_name: 'Sin app', is_nearby: true, has_app: false }]
  assert.equal(await h.pairer.run(), 'no-watch')
  h.account = null
  assert.equal(await h.pairer.run(), 'skipped')
  h.account = { userId: 'u1', serverUrl: 'https://chrono.example' }
  h.online = false
  assert.equal(await h.pairer.run(), 'skipped')
  assert.equal(h.codes, 0)

  h.online = true
  h.watches = [{ id: 'w1', display_name: 'Galaxy', is_nearby: true, has_app: true }]
  const [a, b, c] = await Promise.all([h.pairer.run(), h.pairer.run(), h.pairer.run()])
  assert.deepEqual([a, b, c], ['paired', 'paired', 'paired'])
  assert.equal(h.codes, 1)
})

test('auto-pair: a failure backs off 60 s and never throws; sign-out forgets the pairing', async () => {
  const h = pairerHarness()
  h.codeError = new Error('network')
  assert.equal(await h.pairer.run(), 'failed')
  h.codeError = null
  assert.equal(await h.pairer.run(), 'backoff')
  h.clock += W.AUTOPAIR_RETRY_MS
  h.reached = 0 // the watch was out of reach
  assert.equal(await h.pairer.run(), 'failed')
  assert.equal(h.record, null)
  assert.deepEqual(h.toasts, [])
  h.clock += W.AUTOPAIR_RETRY_MS
  h.reached = 1
  assert.equal(await h.pairer.run(), 'paired')

  // Account switch while the code was being minted: the code is dropped, nothing recorded.
  h.pairer.reset()
  assert.equal(h.record, null)
  const slow = pairerHarness()
  slow.account = { userId: 'u1', serverUrl: 'https://chrono.example' }
  const orig = slow.account
  const run = slow.pairer.run()
  slow.account = { ...orig, userId: 'u9' }
  assert.equal(await run, 'skipped')
  assert.equal(slow.pushes.length, 0)
})

test('auto-pair record round-trips through localStorage and tolerates garbage', () => {
  W.writeAutoPairRecord({ user_id: 'u', server_url: 'https://s', watch_ids: ['w'], at: 5 })
  assert.deepEqual(W.readAutoPairRecord(), { user_id: 'u', server_url: 'https://s', watch_ids: ['w'], at: 5 })
  localStorage.setItem(W.AUTOPAIR_KEY, '{nope')
  assert.equal(W.readAutoPairRecord(), null)
  W.writeAutoPairRecord(null)
  assert.equal(localStorage.getItem(W.AUTOPAIR_KEY), null)
})
