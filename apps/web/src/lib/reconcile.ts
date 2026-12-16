// Pure cache reconciliation for the store's refresh paths. Kept apart from the
// store so it can be unit-tested without React or the network.
//
// The bug it guards against: a timer started, stopped and deleted on another
// client stayed `running`/`paused` in `state.entries` (and so in `cw.cache.v1`),
// because neither the full refresh nor a range load ever dropped an active entry.
import { entryEnd, isActive } from './timer'
import type { TimeEntry } from './types'

/**
 * Full refresh: the server's `timers` list is the authoritative set of active
 * entries. Every active entry the cache holds that is not in that list, nor
 * kept alive by local work (`keep`: optimistic timers still backed by the
 * outbox or an in-flight create), is pruned; a completed copy comes back with
 * the next range load. Fresh timers overwrite whatever the cache had.
 */
export function reconcileActiveEntries(
  entries: Record<string, TimeEntry>,
  timers: readonly TimeEntry[],
  keep: ReadonlySet<string> = new Set(),
): Record<string, TimeEntry> {
  const live = new Set(timers.map((t) => t.id))
  const out: Record<string, TimeEntry> = {}
  for (const [id, e] of Object.entries(entries)) {
    if (isActive(e) && !live.has(id) && !keep.has(id)) continue
    out[id] = e
  }
  for (const t of timers) out[t.id] = t
  return out
}

/**
 * Range load of `[from, to)`: the server's `list` replaces the cached entries
 * of that window. Optimistic (`_pending`) entries stay, and so do active ones
 * the current `timers` list (or `keep`) still vouches for; an active entry
 * neither the server returned nor `timers` knows about is a ghost and goes.
 */
export function reconcileRange(
  entries: Record<string, TimeEntry>,
  list: readonly TimeEntry[],
  from: number,
  to: number,
  timers: readonly TimeEntry[],
  keep: ReadonlySet<string> = new Set(),
  now = Date.now(),
): Record<string, TimeEntry> {
  const live = new Set(timers.map((t) => t.id))
  const out = { ...entries }
  for (const e of Object.values(out)) {
    if (e._pending || keep.has(e.id)) continue
    if (isActive(e) && live.has(e.id)) continue
    if (Date.parse(e.start_time) < to && entryEnd(e, now) > from) delete out[e.id]
  }
  for (const e of list) {
    if (e.deleted_at) delete out[e.id]
    else out[e.id] = e
  }
  return out
}
