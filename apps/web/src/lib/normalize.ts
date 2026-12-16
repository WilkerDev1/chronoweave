// Defensive shape normalisation for everything that crosses a trust boundary:
// server responses (Rust `tracker-server`), the local-only backend and the
// `cw.cache.v1` snapshot in localStorage. Rendering code may assume the
// invariants below; anything that cannot satisfy them is dropped, never
// rendered, so a malformed record can no longer white-screen the app.
import type { AttachmentMeta, Catalog, Goal, GoalProgress, PomodoroPhase, PomodoroSession, TimeEntry, TimerSegment, User } from './types'
import { EMPTY_CATALOG } from './types'
import { normalizeGoal } from './scope'

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)
const optStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const isIso = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v))

/**
 * Attachment metadata. The Rust server's canonical field is `name`
 * (`tracker-core/src/attachments.rs`); older clients and the local backend
 * used `filename`. Both are always populated afterwards, never undefined.
 */
export function normalizeAttachment(raw: unknown): AttachmentMeta | null {
  if (!isRec(raw) || typeof raw.id !== 'string' || !raw.id) return null
  const name = str(raw.name) || str(raw.filename)
  const mime = str(raw.mime_type) || str(raw.content_type)
  const size = num(raw.size) ?? num(raw.size_bytes) ?? 0
  return {
    ...(raw as Partial<AttachmentMeta>),
    id: raw.id,
    entry_id: optStr(raw.entry_id),
    name,
    filename: name,
    mime_type: mime || undefined,
    content_type: mime || undefined,
    size,
    size_bytes: size,
    created_at: isIso(raw.created_at) ? raw.created_at : undefined,
    deleted_at: optStr(raw.deleted_at),
  }
}

export function normalizeAttachments(list: unknown): AttachmentMeta[] {
  if (!Array.isArray(list)) return []
  const out: AttachmentMeta[] = []
  for (const a of list) {
    const n = normalizeAttachment(a)
    if (n) out.push(n)
  }
  return out
}

function normalizeSegments(raw: unknown): TimerSegment[] | null {
  if (!Array.isArray(raw)) return []
  const out: TimerSegment[] = []
  for (const s of raw) {
    if (!isRec(s) || !isIso(s.started_at)) return null
    if (s.ended_at != null && !isIso(s.ended_at)) return null
    out.push({ started_at: s.started_at, ended_at: (s.ended_at as string | null | undefined) ?? null })
  }
  return out
}

/** A time entry with every field the UI dereferences guaranteed, or `null`. */
export function normalizeEntry(raw: unknown): TimeEntry | null {
  if (!isRec(raw) || typeof raw.id !== 'string' || !raw.id) return null
  const segments = normalizeSegments(raw.segments)
  if (!segments) return null
  const start = isIso(raw.start_time) ? raw.start_time : segments[0]?.started_at
  if (!start) return null
  const state = raw.state === 'running' || raw.state === 'paused' || raw.state === 'completed' ? raw.state : null
  if (!state) return null
  const end = isIso(raw.end_time) ? raw.end_time : null
  const created = isIso(raw.created_at) ? raw.created_at : start
  return {
    ...(raw as Partial<TimeEntry>),
    id: raw.id,
    description: str(raw.description),
    notes: str(raw.notes),
    project_id: optStr(raw.project_id),
    task_id: optStr(raw.task_id),
    tag_ids: Array.isArray(raw.tag_ids) ? raw.tag_ids.filter((t): t is string => typeof t === 'string') : [],
    quick_activity_id: optStr(raw.quick_activity_id),
    kind: raw.kind === 'planned' ? 'planned' : 'logged',
    state,
    segments,
    start_time: start,
    end_time: end,
    deleted_at: optStr(raw.deleted_at),
    created_at: created,
    updated_at: isIso(raw.updated_at) ? raw.updated_at : created,
    attachments: normalizeAttachments(raw.attachments),
  }
}

export function normalizeEntries(list: unknown): TimeEntry[] {
  if (!Array.isArray(list)) return []
  const out: TimeEntry[] = []
  for (const e of list) {
    const n = normalizeEntry(e)
    if (n) out.push(n)
  }
  return out
}

/**
 * `POST /timers/start` answers `StartTimerResponse { started, stopped }` on the
 * Rust server (`tracker-core/src/api.rs`), while the local-only backend returns
 * the bare `TimeEntry`. Accept both.
 */
export function normalizeStartResponse(raw: unknown): { started: TimeEntry | null; stopped: TimeEntry[] } {
  if (isRec(raw) && 'started' in raw) {
    return { started: normalizeEntry(raw.started), stopped: normalizeEntries(raw.stopped) }
  }
  return { started: normalizeEntry(raw), stopped: [] }
}

// ---------------------------------------------------------------------------
// Pomodoro
// ---------------------------------------------------------------------------

const POMODORO_PHASES: readonly PomodoroPhase[] = ['idle', 'focus', 'short_break', 'long_break']
const int = (v: unknown, fallback: number): number => {
  const n = num(v)
  return n === undefined ? fallback : Math.trunc(n)
}

/** A Pomodoro session (`tracker-core::models::PomodoroSession`), or `null`. */
export function normalizePomodoro(raw: unknown): PomodoroSession | null {
  if (!isRec(raw) || typeof raw.id !== 'string' || !raw.id) return null
  const phase = POMODORO_PHASES.find((p) => p === raw.phase)
  if (!phase) return null
  const focus = int(raw.focus_seconds, 0)
  if (focus <= 0) return null
  const cycles = Math.max(1, int(raw.cycles_per_long_break, 4))
  return {
    id: raw.id,
    block_id: str(raw.block_id),
    cycle_index: Math.min(cycles, Math.max(1, int(raw.cycle_index, 1))),
    cycles_per_long_break: cycles,
    phase,
    entry_id: optStr(raw.entry_id),
    focus_seconds: focus,
    short_seconds: Math.max(1, int(raw.short_seconds, 300)),
    long_seconds: Math.max(1, int(raw.long_seconds, 1200)),
    due_at: isIso(raw.due_at) ? raw.due_at : null,
    paused: raw.paused === true,
    remaining_seconds: Math.max(0, int(raw.remaining_seconds, focus)),
    version: int(raw.version, 0),
    updated_at: isIso(raw.updated_at) ? raw.updated_at : new Date(0).toISOString(),
  }
}

/** `GET /pomodoro` and transitions answer `{ session }`; accept a bare session too. */
export function normalizePomodoroState(raw: unknown): PomodoroSession | null {
  if (isRec(raw) && 'session' in raw) return normalizePomodoro(raw.session)
  return normalizePomodoro(raw)
}

/** `POST /pomodoro/start` → `{ session, started, stopped }`, or `null` when malformed. */
export function normalizeStartPomodoro(raw: unknown): { session: PomodoroSession; started: TimeEntry; stopped: TimeEntry[] } | null {
  if (!isRec(raw)) return null
  const session = normalizePomodoro(raw.session)
  const started = normalizeEntry(raw.started)
  if (!session || !started) return null
  return { session, started, stopped: normalizeEntries(raw.stopped) }
}

// ---------------------------------------------------------------------------
// Cache hydration (cw.cache.v1)
// ---------------------------------------------------------------------------

const hasId = (v: unknown): v is Rec & { id: string } => isRec(v) && typeof v.id === 'string' && !!v.id
const named = (v: unknown): boolean => hasId(v) && typeof v.name === 'string'

function list<T>(raw: unknown, ok: (v: unknown) => boolean): T[] {
  return Array.isArray(raw) ? (raw.filter(ok) as T[]) : []
}

export function normalizeCatalog(raw: unknown): Catalog {
  if (!isRec(raw)) return EMPTY_CATALOG
  return {
    clients: list(raw.clients, named),
    projects: list(raw.projects, named),
    tasks: list(raw.tasks, named),
    tags: list(raw.tags, named),
    quick_activities: list(raw.quick_activities, (v) => named(v)).map((q) => ({
      ...(q as Rec),
      tag_ids: Array.isArray((q as Rec).tag_ids) ? (q as Rec).tag_ids : [],
    })) as Catalog['quick_activities'],
  }
}

export function normalizeUser(raw: unknown): User | null {
  return hasId(raw) ? (raw as unknown as User) : null
}

/**
 * Goals with a valid `scope`; `filter` is sanitised (ids must be strings,
 * duplicates dropped) and kept only when it is a real combined scope, with
 * `scope` re-derived from it (same rules as the server: see scope.ts).
 */
export function normalizeGoals(raw: unknown): Goal[] {
  return list<Goal>(raw, (v) => named(v) && isRec((v as Rec).scope) && typeof (v as Rec).target_seconds === 'number').map((g) => {
    const rec = g as unknown as Rec
    if (!('filter' in rec)) return g
    if (!isRec(rec.filter)) {
      const rest = { ...rec }
      delete rest.filter
      return rest as unknown as Goal
    }
    return normalizeGoal(g)
  })
}

export function normalizeProgress(raw: unknown): GoalProgress[] {
  return list<GoalProgress>(raw, (v) => isRec(v) && typeof v.goal_id === 'string' && typeof v.actual_seconds === 'number')
}

export function normalizeSettings<T>(raw: unknown): Partial<T> {
  return isRec(raw) ? (raw as Partial<T>) : {}
}
