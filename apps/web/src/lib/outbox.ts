// Offline outbox: durable queue of mutations made while the server was out of reach.
//
// Durability rules (Fable audit C1):
//  * every change re-reads localStorage and edits ops by their stable `op.id`: a
//    flush never writes back a stale copy, so ops enqueued meanwhile are kept;
//  * a queued create (`tempId`) that reaches the server records `tmp-*` → real id
//    in a persisted map *and* rewrites the remaining ops on disk, so a reload or a
//    crash between two ops never leaves a STOP/PATCH on a `tmp-*` path;
//  * network errors, 401, 408, 425, 429 and 5xx keep the op (retried later); only
//    the other 4xx drop it, and the caller is told so it can say why;
//  * a raw `tmp-*` id is never sent to the server.
import { ApiError, NetworkError } from './errors'
import { storage, uid, type OutboxOp } from './storage'

export type { OutboxOp }

// Client temp ids are `tmp-` + `uid()`: a UUID, or (no crypto.randomUUID) ≥ 16 base-36
// characters. Words such as «tmp-file» typed in a description never match.
const TMP_RE = /tmp-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-z]{16,})(?![0-9a-z-])/gi
/** Kept mappings (enough for any realistic offline session; oldest dropped first). */
const MAX_ID_MAP = 300

/** `tmp-*` ids mentioned anywhere in a string. */
export function tmpIdsIn(s: string): string[] {
  TMP_RE.lastIndex = 0
  return [...new Set(s.match(TMP_RE) ?? [])]
}

/** Replaces every mapped `tmp-*` id in `s` by its server id. */
export function remapString(s: string, idMap: Record<string, string>): string {
  if (!s.includes('tmp-')) return s
  TMP_RE.lastIndex = 0
  return s.replace(TMP_RE, (m) => idMap[m] ?? m)
}

export function remapValue<T>(value: T, idMap: Record<string, string>): T {
  if (value === undefined) return value
  const raw = JSON.stringify(value)
  if (!raw || !raw.includes('tmp-')) return value
  return JSON.parse(remapString(raw, idMap)) as T
}

export function remapOp(op: OutboxOp, idMap: Record<string, string>): OutboxOp {
  return { ...op, path: remapString(op.path, idMap), body: remapValue(op.body, idMap) }
}

/** `tmp-*` ids an op refers to (path and body), excluding the one it creates. */
export function opTmpRefs(op: Pick<OutboxOp, 'path' | 'body' | 'tempId'>): string[] {
  const refs = tmpIdsIn(op.path + (op.body === undefined ? '' : JSON.stringify(op.body)))
  return refs.filter((r) => r !== op.tempId)
}

/** Record ids in a REST path (`/entries/<id>/restore` → [id]); route words are not ids. */
export function pathIds(path: string): string[] {
  return path
    .split('?')[0]
    .split('/')
    .filter((seg) => seg.startsWith('tmp-') || /\d/.test(seg))
}

/** Whether a queued op touches the record `id` (by path, body or the id it creates). */
export function opTouches(op: OutboxOp, id: string): boolean {
  if (op.tempId === id) return true
  if (pathIds(op.path).includes(id)) return true
  return op.body !== undefined && JSON.stringify(op.body).includes(`"${id}"`)
}

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

/** Transient failures: the same request may succeed later, so the op stays queued. */
export function isRetryableError(e: unknown): boolean {
  if (e instanceof NetworkError) return true
  if (e instanceof TypeError) return true // fetch() rejects with TypeError when the network fails
  if (e instanceof ApiError) return e.status === 408 || e.status === 425 || e.status === 429 || e.status >= 500
  return false
}

/**
 * While flushing, an expired session (401) or a temporary-password gate (403)
 * blocks the whole queue without being the op's fault: keep it for later.
 */
export function isBlockingError(e: unknown): boolean {
  if (isRetryableError(e)) return true
  return e instanceof ApiError && (e.status === 401 || (e.status === 403 && e.code === 'password_change_required'))
}

// ---------------------------------------------------------------------------
// Persistent queue (every function re-reads storage first)
// ---------------------------------------------------------------------------

export function readOutbox(): OutboxOp[] {
  const ops = storage.getOutbox()
  return Array.isArray(ops) ? ops.filter((o) => o && typeof o.id === 'string' && typeof o.path === 'string') : []
}

export function readIdMap(): Record<string, string> {
  return storage.getIdMap()
}

export type NewOutboxOp = Omit<OutboxOp, 'id' | 'createdAt' | 'attempts'>

/**
 * Appends an op (already-known `tmp-*` ids are remapped first). A create is put
 * ahead of any queued op that already refers to the id it will produce.
 */
export function enqueueOp(input: NewOutboxOp): OutboxOp {
  const op: OutboxOp = { ...remapOp({ ...input, id: uid(), createdAt: new Date().toISOString(), attempts: 0 }, readIdMap()) }
  const ops = readOutbox()
  let at = ops.length
  if (op.tempId) {
    const first = ops.findIndex((o) => opTmpRefs(o).includes(op.tempId!))
    if (first >= 0) at = first
  }
  ops.splice(at, 0, op)
  storage.setOutbox(ops)
  return op
}

/** Removes ops by id from the stored queue (never from a stale copy). */
export function removeOps(ids: string[]): OutboxOp[] {
  if (!ids.length) return readOutbox()
  const drop = new Set(ids)
  const ops = readOutbox().filter((o) => !drop.has(o.id))
  storage.setOutbox(ops)
  return ops
}

export function bumpAttempts(id: string): void {
  const ops = readOutbox()
  const i = ops.findIndex((o) => o.id === id)
  if (i < 0) return
  ops[i] = { ...ops[i], attempts: (ops[i].attempts ?? 0) + 1 }
  storage.setOutbox(ops)
}

/** Persists `tmpId → realId` and rewrites every queued op that still refers to `tmpId`. */
export function recordIdMapping(tmpId: string, realId: string): void {
  if (!tmpId.startsWith('tmp-') || !realId || realId === tmpId) return
  const map = { ...readIdMap() }
  delete map[tmpId]
  map[tmpId] = realId
  const keys = Object.keys(map)
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ID_MAP))) delete map[k]
  storage.setIdMap(map)
  const ops = readOutbox()
  let changed = false
  const next = ops.map((o) => {
    if (!JSON.stringify(o).includes(tmpId)) return o
    changed = true
    return remapOp(o, { [tmpId]: realId })
  })
  if (changed) storage.setOutbox(next)
}

/** Server id already known for a `tmp-*` id. */
export function resolveId(id: string): string {
  return id.startsWith('tmp-') ? (readIdMap()[id] ?? id) : id
}

/** Whether a queued create will produce `tmpId`. */
export function isQueuedCreate(tmpId: string, ops = readOutbox()): boolean {
  return ops.some((o) => o.tempId === tmpId)
}

/** The server id in a create's answer: `{ started: { id } }` (timers, Pomodoro) or `{ id }`. */
export function createdId(res: unknown): string | undefined {
  if (!res || typeof res !== 'object') return undefined
  const r = res as { id?: unknown; started?: { id?: unknown } }
  const id = r.started && typeof r.started === 'object' ? r.started.id : r.id
  return typeof id === 'string' && id ? id : undefined
}

// ---------------------------------------------------------------------------
// Flush
// ---------------------------------------------------------------------------

export type DropReason = 'rejected' | 'orphan' | 'stale'

export interface FlushHooks {
  /** Sends one op (path and body already remapped). */
  send: (op: OutboxOp) => Promise<unknown>
  /** `tmp-*` ids whose create is in flight outside the outbox: ops waiting on them stay. */
  inFlight?: (tmpId: string) => boolean
  /** Return `false` to skip an op that would clobber newer server state (dropped as 'stale'). */
  guard?: (op: OutboxOp) => Promise<boolean> | boolean
  onDone?: (op: OutboxOp, res: unknown, realId?: string) => void
  onDrop?: (op: OutboxOp, reason: DropReason, error?: unknown) => void
  onProgress?: (pending: number) => void
}

export interface FlushResult {
  /** `true` when the queue was emptied. */
  done: boolean
  /** Why the flush stopped early (network, 5xx, waiting on an in-flight create). */
  blockedBy?: unknown
  sent: number
  dropped: number
}

export const WAITING_ON_CREATE = 'waiting_on_create'

/** Sends queued ops in order until the queue is empty or a transient failure stops it. */
export async function flushQueue(h: FlushHooks): Promise<FlushResult> {
  let sent = 0
  let dropped = 0
  // Removing must never depend on whether a progress hook was passed.
  const settle = (id: string) => {
    const left = removeOps([id]).length
    h.onProgress?.(left)
  }
  for (let pass = 0; pass < 10_000; pass++) {
    const ops = readOutbox()
    if (!ops.length) return { done: true, sent, dropped }
    const op = remapOp(ops[0], readIdMap())
    const unresolved = opTmpRefs(op)
    if (unresolved.length) {
      // Its create is still on its way (sent outside the queue): wait for it.
      if (unresolved.some((t) => h.inFlight?.(t) || isQueuedCreate(t, ops))) {
        return { done: false, blockedBy: new ApiError(409, 'Esperando a que se cree el registro', WAITING_ON_CREATE), sent, dropped }
      }
      // Its create was rejected or lost: the server never had that record.
      settle(op.id)
      dropped++
      h.onDrop?.(op, 'orphan')
      continue
    }
    try {
      if (h.guard && !(await h.guard(op))) {
        settle(op.id)
        dropped++
        h.onDrop?.(op, 'stale')
        continue
      }
      const res = await h.send(op)
      const realId = op.tempId ? createdId(res) : undefined
      if (op.tempId && realId) recordIdMapping(op.tempId, realId)
      settle(op.id)
      sent++
      h.onDone?.(op, res, realId)
    } catch (e) {
      if (isBlockingError(e)) {
        bumpAttempts(op.id)
        return { done: false, blockedBy: e, sent, dropped }
      }
      settle(op.id)
      dropped++
      h.onDrop?.(op, 'rejected', e)
    }
  }
  return { done: readOutbox().length === 0, sent, dropped }
}
