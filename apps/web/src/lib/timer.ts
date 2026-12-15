// Client mirror of the multi-segment timer state machine (tracker-core models.rs).
// Elapsed time is always derived from server timestamps, never from a ticking
// counter, so reload, sleep and clock wake-ups never drift.
import type { TimeEntry, TimerSegment } from './types'

export function segEnd(seg: TimerSegment, now: number): number {
  return seg.ended_at ? Date.parse(seg.ended_at) : now
}

export function elapsedMs(e: TimeEntry, now = Date.now()): number {
  if (!e.segments?.length) {
    const start = Date.parse(e.start_time)
    const end = e.end_time ? Date.parse(e.end_time) : now
    return Math.max(0, end - start)
  }
  let total = 0
  for (const s of e.segments) total += Math.max(0, segEnd(s, now) - Date.parse(s.started_at))
  return total
}

export const isActive = (e: TimeEntry) => e.state !== 'completed' && !e.deleted_at

export function entryEnd(e: TimeEntry, now = Date.now()): number {
  if (e.end_time) return Date.parse(e.end_time)
  const last = e.segments[e.segments.length - 1]
  return last ? segEnd(last, now) : now
}

export function localPause(e: TimeEntry, nowIso: string): TimeEntry {
  if (e.state !== 'running') return e
  const segments = e.segments.map((s, i) => (i === e.segments.length - 1 && !s.ended_at ? { ...s, ended_at: nowIso } : s))
  return { ...e, state: 'paused', segments, updated_at: nowIso }
}

export function localResume(e: TimeEntry, nowIso: string): TimeEntry {
  if (e.state !== 'paused') return e
  return { ...e, state: 'running', segments: [...e.segments, { started_at: nowIso, ended_at: null }], updated_at: nowIso }
}

export function localStop(e: TimeEntry, nowIso: string): TimeEntry {
  if (e.state === 'completed') return e
  const segments = e.segments.map((s) => (s.ended_at ? s : { ...s, ended_at: nowIso }))
  const end = segments[segments.length - 1]?.ended_at ?? nowIso
  return { ...e, state: 'completed', segments, end_time: end, updated_at: nowIso }
}

/** Union length of a list of [start, end) intervals. */
export function unionMs(intervals: Array<[number, number]>): number {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  let total = 0
  let curS = -Infinity
  let curE = -Infinity
  for (const [s, e] of sorted) {
    if (s > curE) {
      if (curE > curS) total += curE - curS
      curS = s
      curE = e
    } else if (e > curE) curE = e
  }
  if (curE > curS) total += curE - curS
  return total
}

export function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])
  const out: Array<[number, number]> = []
  for (const iv of sorted) {
    const last = out[out.length - 1]
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1])
    else out.push([iv[0], iv[1]])
  }
  return out
}

export function segmentIntervals(e: TimeEntry, now = Date.now()): Array<[number, number]> {
  if (!e.segments?.length) return [[Date.parse(e.start_time), entryEnd(e, now)]]
  return e.segments.map((s) => [Date.parse(s.started_at), segEnd(s, now)] as [number, number])
}
