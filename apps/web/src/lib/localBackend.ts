// Device-only backend. Implements the same `/api/v1/*` contract as the Rust
// server so the UI is identical with or without a sync server. Data lives in
// localStorage; attachment bytes in IndexedDB.
import { computeGoalProgress, entriesToCsv } from './analytics'
import type { RequestOptions } from './api'
import { ApiError } from './errors'
import { blobStore, uid } from './storage'
import {
  DEFAULT_POMODORO_CYCLES,
  applyTimePatch,
  entryEnd,
  localPause,
  localResume,
  localStop,
  pomodoroReset,
  pomodoroResolveDue,
  pomodoroSettleIdle,
  pomodoroSkipBreak,
  pomodoroStartBreak,
  pomodoroSyncEntry,
  splitAtError,
  splitSegments,
} from './timer'
import { endOfDay, startOfDay } from './time'
import { normalizeIcon } from './icons'
import { applyGoalPatch, effectiveGoalFilter, normalizeGoal } from './scope'
import {
  DEFAULT_SETTINGS,
  EMPTY_CATALOG,
  attachmentMime,
  attachmentName,
  attachmentSize,
  type AttachmentMeta,
  type Catalog,
  type Goal,
  type PomodoroSession,
  type ReportAttachmentItem,
  type ReportAttachmentsPage,
  type TimeEntry,
  type User,
  type UserSettings,
} from './types'

const KEY = 'cw.local.v1'
const MAX_UPLOAD = 25 * 1024 * 1024

interface LocalDb extends Catalog {
  user: User
  settings: UserSettings
  entries: TimeEntry[]
  goals: Goal[]
  /** Pomodoro blocks, oldest first; the last one is the current session. */
  pomodoro: PomodoroSession[]
}

/** Pomodoro blocks kept on the device (older ones only served idempotent retries). */
const MAX_POMODORO_HISTORY = 50

function freshDb(): LocalDb {
  const now = new Date().toISOString()
  return {
    ...structuredClone(EMPTY_CATALOG),
    user: { id: 'local-user', email: 'local@device', display_name: 'Este dispositivo', auth_provider: 'email', created_at: now, updated_at: now },
    settings: { ...DEFAULT_SETTINGS },
    entries: [],
    goals: [],
    pomodoro: [],
  }
}

let db: LocalDb | null = null

function load(): LocalDb {
  if (db) return db
  try {
    const raw = localStorage.getItem(KEY)
    db = raw ? { ...freshDb(), ...(JSON.parse(raw) as Partial<LocalDb>) } : freshDb()
  } catch {
    db = freshDb()
  }
  if (!Array.isArray(db.pomodoro)) db.pomodoro = []
  return db
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(db))
  } catch {
    /* quota: data stays in memory for this session */
  }
}

class LocalError extends Error {
  status: number
  field?: string
  constructor(status: number, message: string, field?: string) {
    super(message)
    this.status = status
    this.field = field
  }
}

const nowIso = () => new Date().toISOString()
const clean = <T extends object>(b: unknown): Partial<T> => (b && typeof b === 'object' ? { ...(b as Partial<T>) } : {})

const isFilterObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** Same limit as the server (`MAX_TAGS_PER_ENTRY`). */
const MAX_GOAL_TAGS = 100

/**
 * Goal checks of the server (`Goal::validate` + `check_refs`): filter tags
 * well-formed (≤ 100, no duplicates), then `scope` ↔ `filter` normalized, then
 * every referenced project / task / tag must exist and a task must belong to
 * the filter's project.
 */
function checkGoal(d: LocalDb, g: Goal): Goal {
  if (isFilterObject(g.filter)) {
    const tags = g.filter.tag_ids
    if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string' || !t)))
      throw new LocalError(422, 'Etiquetas no válidas', 'filter.tag_ids')
    if (Array.isArray(tags) && tags.length > MAX_GOAL_TAGS) throw new LocalError(422, `Como máximo ${MAX_GOAL_TAGS} etiquetas`, 'filter.tag_ids')
    if (Array.isArray(tags) && new Set(tags).size !== tags.length) throw new LocalError(422, 'Etiquetas repetidas', 'filter.tag_ids')
  }
  const out = normalizeGoal(g)
  const f = effectiveGoalFilter(out)
  if (f.project_id && !d.projects.some((p) => p.id === f.project_id)) throw new LocalError(422, 'Proyecto desconocido', 'project_id')
  if (f.task_id) {
    const task = d.tasks.find((t) => t.id === f.task_id)
    if (!task) throw new LocalError(422, 'Tarea desconocida', 'task_id')
    if (f.project_id && task.project_id !== f.project_id) throw new LocalError(422, 'La tarea no pertenece al proyecto', 'task_id')
  }
  for (const t of f.tag_ids) if (!d.tags.some((x) => x.id === t)) throw new LocalError(422, 'Etiqueta desconocida', 'tag_ids')
  return out
}

type CollectionName = 'clients' | 'projects' | 'tasks' | 'tags' | 'quick_activities'
const COLLECTIONS: Record<string, CollectionName> = {
  clients: 'clients',
  projects: 'projects',
  tasks: 'tasks',
  tags: 'tags',
  'quick-activities': 'quick_activities',
}

const DEFAULTS: Record<CollectionName, Record<string, unknown>> = {
  clients: { archived: false },
  projects: { color: '#405869', icon: null, pinned: false, archived: false, client_id: null },
  tasks: { completed: false, archived: false },
  tags: { archived: false, color: null, icon: null },
  quick_activities: { description: '', tag_ids: [], color: '#943B20', icon: null, sort_order: 0, pinned_to_wear: false, archived: false },
}

/** Same rule as the server (`normalize_icon`): Material key or one emoji; blank clears. */
function checkIcon(b: Record<string, unknown>) {
  if (!('icon' in b)) return
  const v = normalizeIcon(typeof b.icon === 'string' ? b.icon : null)
  if (v === undefined) throw new LocalError(422, 'El distintivo debe ser un único emoji o un icono', 'icon')
  b.icon = v
}

const NO_PROJECT = '__none__'
const REPORT_PAGE = 12
const REPORT_PAGE_MAX = 50

/** `GET /reports/attachments` on the device: same filters, order and cursor as the server. */
function reportAttachments(d: LocalDb, q: Record<string, unknown>): ReportAttachmentsPage {
  const tz = d.settings.timezone
  const isKey = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
  if (!isKey(q.from) || !isKey(q.to)) throw new LocalError(422, 'Indica el rango de fechas', 'from')
  if (String(q.from) > String(q.to)) throw new LocalError(422, 'El inicio no puede ser posterior al fin', 'from')
  const from = startOfDay(String(q.from), tz)
  const to = endOfDay(String(q.to), tz)
  const list = (v: unknown) =>
    String(v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  const projectIds = list(q.project_ids)
  const unassigned = projectIds.includes(NO_PROJECT) || q.include_unassigned === true || q.include_unassigned === 'true'
  const projects = projectIds.filter((p) => p !== NO_PROJECT)
  const tags = list(q.tag_ids)
  const limit = Math.min(REPORT_PAGE_MAX, Math.max(1, Number(q.limit) || REPORT_PAGE))
  let cursor: [number, string] | null = null
  if (typeof q.cursor === 'string' && q.cursor) {
    const [ms, aid] = q.cursor.split('_')
    if (!aid || !Number.isFinite(Number(ms))) throw new LocalError(422, 'Cursor no válido', 'cursor')
    cursor = [Number(ms), aid]
  }
  const items: Array<ReportAttachmentItem & { _start: number }> = []
  for (const e of d.entries) {
    if (e.deleted_at || !e.attachments?.length) continue
    if (!(Date.parse(e.start_time) < to && entryEnd(e) > from)) continue
    if ((projects.length || unassigned) && !(e.project_id ? projects.includes(e.project_id) : unassigned)) continue
    if (tags.length && !e.tag_ids?.some((t) => tags.includes(t))) continue
    for (const a of e.attachments) {
      if (a.deleted_at) continue
      items.push({
        _start: Date.parse(e.start_time),
        id: a.id,
        entry_id: e.id,
        entry_description: e.description,
        entry_start_at: e.start_time,
        entry_type: e.kind,
        project_id: e.project_id ?? null,
        filename: attachmentName(a),
        mime_type: attachmentMime(a),
        size_bytes: attachmentSize(a),
        created_at: a.created_at ?? e.created_at,
      })
    }
  }
  items.sort((a, b) => b._start - a._start || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  const after = cursor ? items.filter((i) => i._start < cursor[0] || (i._start === cursor[0] && i.id < cursor[1])) : items
  const page = after.slice(0, limit)
  const last = page[page.length - 1]
  return {
    items: page.map(({ _start, ...item }) => item),
    next_cursor: after.length > limit && last ? `${last._start}_${last.id}` : null,
  }
}

function requireName(b: Record<string, unknown>) {
  if (typeof b.name !== 'string' || !b.name.trim()) throw new LocalError(422, 'El nombre es obligatorio', 'name')
  b.name = b.name.trim()
}

/** The linked Pomodoro focus block follows every entry change (server `on_entry_committed`). */
function syncPomodoro(d: LocalDb, e: TimeEntry, nowMs = Date.now()) {
  d.pomodoro = d.pomodoro.map((s) => (s.phase === 'focus' && s.entry_id === e.id ? pomodoroSyncEntry(s, e, nowMs) : s))
}

function stopOthers(d: LocalDb, at: string, keep?: string): TimeEntry[] {
  const stopped: TimeEntry[] = []
  d.entries = d.entries.map((e) => {
    if (e.state === 'completed' || e.deleted_at || e.id === keep) return e
    const next = { ...localStop(e, at), revision: (e.revision ?? 0) + 1 }
    stopped.push(next)
    return next
  })
  for (const e of stopped) syncPomodoro(d, e)
  return stopped
}

/**
 * Closes due Pomodoro work as the server sweep would: a due focus block stops
 * its own entry exactly at the due instant (also after the device slept or
 * the page was closed), a due break returns to idle. Breaks are never logged.
 */
function resolveDuePomodoro(d: LocalDb, nowMs = Date.now()): boolean {
  let changed = false
  d.pomodoro = d.pomodoro.map((s) => {
    const entry = s.entry_id ? d.entries.find((x) => x.id === s.entry_id) : undefined
    const r = pomodoroResolveDue(s, entry, nowMs)
    if (!r) return s
    changed = true
    if (r.entry) {
      const stopped = { ...r.entry, revision: (r.entry.revision ?? 0) + 1 }
      d.entries = d.entries.map((x) => (x.id === stopped.id ? stopped : x))
    }
    return r.session
  })
  if (changed) save()
  return changed
}

const latestPomodoro = (d: LocalDb): PomodoroSession | null => d.pomodoro[d.pomodoro.length - 1] ?? null

function replacePomodoro(d: LocalDb, s: PomodoroSession) {
  d.pomodoro = d.pomodoro.map((x) => (x.id === s.id ? s : x))
}

const BLOCK_ID = /^[A-Za-z0-9_-]{1,64}$/

function pomodoroSeconds(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 86_400)
    throw new LocalError(422, 'La duración debe ser un número entero positivo de segundos (máximo un día)', field)
  return v
}

/**
 * Start/end edits move only the first segment's start and the last segment's
 * end (pauses kept, like the server). Local extra: moving a whole multi-segment
 * block (start and end shifted by the same delta) shifts every segment.
 */
function patchTimes(e: TimeEntry, start?: string, end?: string): TimeEntry {
  if (!start && !end) return e
  if (start && end && e.state === 'completed' && e.segments.length > 1) {
    const delta = Date.parse(start) - Date.parse(e.start_time)
    if (delta !== 0 && Date.parse(end) - entryEnd(e) === delta) {
      const shift = (iso: string | null) => (iso ? new Date(Date.parse(iso) + delta).toISOString() : iso)
      return { ...e, start_time: start, end_time: end, segments: e.segments.map((g) => ({ started_at: shift(g.started_at)!, ended_at: shift(g.ended_at) })) }
    }
  }
  const next = applyTimePatch(e, { start_time: start, end_time: end })
  if (!next) {
    if (end && e.state !== 'completed') throw new LocalError(422, 'Solo los registros detenidos tienen un fin editable', 'end_time')
    if (start && e.state !== 'completed') throw new LocalError(422, 'Un temporizador activo no puede empezar en el futuro', 'start_time')
    throw new LocalError(422, end ? 'El fin debe ser posterior al inicio' : 'El inicio debe ser anterior al fin del primer tramo', end ? 'end_time' : 'start_time')
  }
  return next
}

interface NewTimerFields {
  id?: string
  description?: string
  project_id?: string | null
  task_id?: string | null
  tag_ids?: string[]
  quick_activity_id?: string | null
  started_at?: string
}

/** A running timer (server `start_timer_in`); a past `started_at` backdates it, a future one is clamped to now. */
function newTimer(d: LocalDb, b: NewTimerFields, at: string): TimeEntry {
  const start = b.started_at && Date.parse(b.started_at) < Date.parse(at) ? new Date(Date.parse(b.started_at)).toISOString() : at
  const e: TimeEntry = {
    id: typeof b.id === 'string' && b.id && !d.entries.some((x) => x.id === b.id) ? b.id : uid(),
    user_id: d.user.id,
    description: b.description ?? '',
    notes: '',
    project_id: b.project_id ?? null,
    task_id: b.task_id ?? null,
    tag_ids: b.tag_ids ?? [],
    quick_activity_id: b.quick_activity_id ?? null,
    kind: 'logged',
    state: 'running',
    segments: [{ started_at: start, ended_at: null }],
    start_time: start,
    end_time: null,
    revision: 1,
    deleted_at: null,
    created_at: at,
    updated_at: at,
    attachments: [],
  }
  if (b.quick_activity_id && !e.description) {
    const qa = d.quick_activities.find((x) => x.id === b.quick_activity_id)
    if (qa) Object.assign(e, { description: qa.description || qa.name, project_id: e.project_id ?? qa.project_id, task_id: e.task_id ?? qa.task_id, tag_ids: e.tag_ids.length ? e.tag_ids : qa.tag_ids })
  }
  d.entries.push(e)
  return e
}

function pomodoroRoute(d: LocalDb, method: string, action: string | undefined, body: Record<string, unknown> | undefined, at: string): unknown {
  const nowMs = Date.parse(at)
  resolveDuePomodoro(d, nowMs)
  if (method === 'GET' && !action) return { session: latestPomodoro(d) }
  if (method !== 'POST') throw new LocalError(405, 'Método no admitido')
  if (action === 'start') {
    const b = clean<Record<string, unknown>>(body)
    const blockId = typeof b.block_id === 'string' && b.block_id.trim() ? b.block_id.trim() : uid()
    const existing = d.pomodoro.find((s) => s.block_id === blockId)
    if (existing) {
      const started = d.entries.find((x) => x.id === existing.entry_id)
      if (!started) throw new LocalError(404, 'Registro no encontrado')
      return { session: existing, started, stopped: [] }
    }
    if (!BLOCK_ID.test(blockId)) throw new LocalError(422, 'Identificador de bloque no válido', 'block_id')
    const focus = pomodoroSeconds(b.focus_seconds, 'focus_seconds')
    const short = pomodoroSeconds(b.short_seconds, 'short_seconds')
    const long = pomodoroSeconds(b.long_seconds, 'long_seconds')
    const latest = latestPomodoro(d)
    const rawCycles = b.cycles_per_long_break ?? latest?.cycles_per_long_break ?? DEFAULT_POMODORO_CYCLES
    if (typeof rawCycles !== 'number' || !Number.isInteger(rawCycles) || rawCycles < 1 || rawCycles > 12)
      throw new LocalError(422, 'Los bloques por serie deben estar entre 1 y 12', 'cycles_per_long_break')
    const cycles = rawCycles
    if (latest?.phase === 'focus') throw new LocalError(409, 'Ya hay un bloque de enfoque en marcha')
    if (latest && (latest.phase === 'short_break' || latest.phase === 'long_break')) replacePomodoro(d, pomodoroSettleIdle(latest, nowMs))
    const entryReq = { ...b, ...clean<Record<string, unknown>>(b.entry) } as NewTimerFields & { exclusive?: boolean }
    const exclusive = entryReq.exclusive === true || !d.settings.allow_multiple_timers
    const stopped = exclusive ? stopOthers(d, at) : []
    const started = newTimer(d, entryReq, at)
    let session: PomodoroSession = {
      id: uid(),
      block_id: blockId,
      cycle_index: Math.min(cycles, Math.max(1, latest?.cycle_index ?? 1)),
      cycles_per_long_break: cycles,
      phase: 'focus',
      entry_id: started.id,
      focus_seconds: focus,
      short_seconds: short,
      long_seconds: long,
      due_at: null,
      paused: false,
      remaining_seconds: focus,
      version: 0,
      updated_at: at,
    }
    session = pomodoroSyncEntry(session, started, nowMs)
    if (session.version < 1) session = { ...session, version: 1 }
    d.pomodoro = [...d.pomodoro, session].slice(-MAX_POMODORO_HISTORY)
    save()
    return { session, started, stopped }
  }
  const latest = latestPomodoro(d)
  if (action === 'break') {
    if (!latest) throw new LocalError(409, 'No hay ninguna sesión Pomodoro')
    const next = pomodoroStartBreak(latest, nowMs)
    if (!next) throw new LocalError(409, 'El descanso empieza al completar un bloque de enfoque')
    replacePomodoro(d, next)
    save()
    return { session: next }
  }
  if (action === 'skip') {
    if (!latest) return { session: null }
    const next = pomodoroSkipBreak(latest, nowMs)
    if (!next) throw new LocalError(409, 'Hay un bloque de enfoque en marcha: detenlo en su lugar')
    replacePomodoro(d, next)
    save()
    return { session: next }
  }
  if (action === 'reset') {
    if (!latest) return { session: null }
    const focusEntry = latest.phase === 'focus' ? latest.entry_id : null
    const next = pomodoroReset(latest, nowMs)
    replacePomodoro(d, next)
    // A running focus entry keeps its real time.
    d.entries = d.entries.map((e) => (e.id === focusEntry && e.state !== 'completed' && !e.deleted_at ? { ...localStop(e, at), revision: (e.revision ?? 0) + 1 } : e))
    save()
    return { session: next }
  }
  throw new LocalError(404, 'Ruta local no disponible')
}

async function route(method: string, path: string, opts: RequestOptions): Promise<unknown> {
  const d = load()
  const parts = path.split('/').filter(Boolean)
  const body = opts.body as Record<string, unknown> | undefined
  const q = opts.query ?? {}
  const at = nowIso()
  const [head, id, action] = parts

  const findEntry = (eid: string) => {
    const e = d.entries.find((x) => x.id === eid)
    if (!e) throw new LocalError(404, 'Registro no encontrado')
    return e
  }
  const putEntry = (e: TimeEntry) => {
    const next = { ...e, revision: (e.revision ?? 0) + 1, updated_at: at }
    d.entries = d.entries.map((x) => (x.id === e.id ? next : x))
    syncPomodoro(d, next, Date.parse(at))
    save()
    return next
  }

  if (head === 'pomodoro') return pomodoroRoute(d, method, id, body, at)
  // Timers and entries never show a focus block running past its end.
  if (head === 'timers' || head === 'entries') resolveDuePomodoro(d, Date.parse(at))

  if (head === 'auth') {
    if (id === 'me') return d.user
    if (id === 'wear-pair') {
      const code = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')
      return { code, expires_at: new Date(Date.now() + 5 * 60_000).toISOString() }
    }
    if (id === 'logout') return undefined
    throw new LocalError(400, 'La cuenta requiere un servidor de sincronización')
  }

  if (head === 'catalog') {
    return { clients: d.clients, projects: d.projects, tasks: d.tasks, tags: d.tags, quick_activities: d.quick_activities } satisfies Catalog
  }

  if (head === 'projects' && action === 'journal') {
    // Same contract as the server: planned blocks only on explicit request.
    const withPlanned = q.include_planned === true || q.include_planned === 'true'
    const entries = d.entries
      .filter((e) => e.project_id === id && !e.deleted_at && (withPlanned || e.kind !== 'planned'))
      .sort((a, b) => b.start_time.localeCompare(a.start_time))
    return { entries, attachments: entries.flatMap((e) => e.attachments) }
  }

  const coll = COLLECTIONS[head]
  if (coll) {
    const list = d[coll] as unknown as Array<Record<string, unknown>>
    if (method === 'POST' && !id) {
      const b = { ...DEFAULTS[coll], ...clean<Record<string, unknown>>(body) }
      requireName(b)
      checkIcon(b)
      if (coll === 'tasks' && !b.project_id) throw new LocalError(422, 'La tarea necesita un proyecto', 'project_id')
      const item = { ...b, id: uid(), user_id: d.user.id, revision: 1, updated_at: at, deleted_at: null }
      list.push(item)
      save()
      return item
    }
    const idx = list.findIndex((x) => x.id === id)
    if (idx < 0) throw new LocalError(404, 'Elemento no encontrado')
    if (method === 'PATCH') {
      const b = clean<Record<string, unknown>>(body)
      if ('name' in b) requireName(b)
      checkIcon(b)
      list[idx] = { ...list[idx], ...b, id, revision: Number(list[idx].revision ?? 0) + 1, updated_at: at }
      save()
      return list[idx]
    }
    if (method === 'DELETE') {
      list.splice(idx, 1)
      if (coll === 'projects') d.tasks = d.tasks.filter((t) => t.project_id !== id)
      save()
      return undefined
    }
  }

  if (head === 'timers') {
    if (method === 'GET') return d.entries.filter((e) => e.state !== 'completed' && !e.deleted_at)
    if (id === 'start') {
      const b = clean<NewTimerFields & { exclusive?: boolean }>(body)
      if (b.exclusive || !d.settings.allow_multiple_timers) stopOthers(d, at)
      const e = newTimer(d, b, at)
      save()
      return e
    }
    const e = findEntry(id)
    if (action === 'pause') {
      if (e.state !== 'running') throw new LocalError(409, 'El temporizador no está en marcha')
      return putEntry(localPause(e, at))
    }
    if (action === 'resume') {
      if (e.state === 'running') throw new LocalError(409, 'El temporizador ya está en marcha')
      if (!d.settings.allow_multiple_timers) stopOthers(d, at, id)
      // A completed timer can be reopened (Undo after Stop): the gap becomes a pause.
      const cur = findEntry(id)
      return putEntry(localResume({ ...cur, state: 'paused', end_time: null }, at))
    }
    if (action === 'stop') {
      // A focus block closed at its due time (resolved above) stays as it is.
      if (e.state === 'completed') return e
      // `{ at }` stops at that instant, clamped like the server.
      const b = clean<{ at?: unknown }>(body)
      return putEntry(localStop(e, at, typeof b.at === 'string' ? b.at : undefined))
    }
  }

  if (head === 'entries') {
    if (!id && method === 'GET') {
      const from = q.from ? Date.parse(String(q.from)) : -Infinity
      const to = q.to ? Date.parse(String(q.to)) : Infinity
      return d.entries.filter((e) => !e.deleted_at && Date.parse(e.start_time) < to && entryEnd(e) > from)
    }
    if (!id && method === 'POST') {
      const b = clean<TimeEntry>(body)
      if (!b.start_time || !b.end_time || Date.parse(b.end_time) <= Date.parse(b.start_time))
        throw new LocalError(422, 'El fin debe ser posterior al inicio', 'end_time')
      const e: TimeEntry = {
        id: uid(),
        user_id: d.user.id,
        description: b.description ?? '',
        notes: b.notes ?? '',
        project_id: b.project_id ?? null,
        task_id: b.task_id ?? null,
        tag_ids: b.tag_ids ?? [],
        quick_activity_id: b.quick_activity_id ?? null,
        kind: b.kind === 'planned' ? 'planned' : 'logged',
        state: 'completed',
        segments: [{ started_at: b.start_time, ended_at: b.end_time }],
        start_time: b.start_time,
        end_time: b.end_time,
        revision: 1,
        deleted_at: null,
        created_at: at,
        updated_at: at,
        attachments: [],
      }
      d.entries.push(e)
      save()
      return e
    }
    if (action === 'restore') {
      const e = findEntry(id)
      return putEntry({ ...e, deleted_at: null })
    }
    if (action === 'split' && method === 'POST') {
      const e = findEntry(id)
      if (e.deleted_at) throw new LocalError(404, 'Registro no encontrado')
      const splitAt = String(clean<{ split_at?: unknown }>(body).split_at ?? '')
      const err = splitAtError(e, splitAt)
      if (err) throw new LocalError(422, err, e.state === 'completed' ? 'split_at' : 'state')
      const parts = splitSegments(e, splitAt)
      if (!parts) throw new LocalError(422, 'No se pudo dividir el registro', 'split_at')
      const lastEnd = (segs: typeof parts.before) => segs[segs.length - 1].ended_at ?? null
      const first = putEntry({ ...e, segments: parts.before, start_time: parts.before[0].started_at, end_time: lastEnd(parts.before) })
      const second: TimeEntry = {
        ...e,
        id: uid(),
        notes: '',
        attachments: [],
        segments: parts.after,
        start_time: parts.after[0].started_at,
        end_time: lastEnd(parts.after),
        revision: 1,
        deleted_at: null,
        created_at: at,
        updated_at: at,
      }
      d.entries.push(second)
      save()
      return { first, second }
    }
    if (action === 'attachments' && method === 'POST') {
      const e = findEntry(id)
      const file = opts.form?.get('file')
      if (!(file instanceof File)) throw new LocalError(422, 'Falta el archivo', 'file')
      if (file.size > MAX_UPLOAD) throw new LocalError(413, 'El archivo supera 25 MiB')
      const meta: AttachmentMeta = {
        id: uid(),
        entry_id: e.id,
        project_id: e.project_id ?? null,
        name: file.name,
        filename: file.name,
        content_type: file.type || 'application/octet-stream',
        size_bytes: file.size,
        created_at: at,
      }
      await blobStore.put(meta.id, file)
      opts.onProgress?.(1)
      putEntry({ ...e, attachments: [...e.attachments, meta] })
      return meta
    }
    const e = findEntry(id)
    if (method === 'GET') return e
    if (method === 'PATCH') {
      const b = clean<TimeEntry>(body)
      const { start_time, end_time, ...rest } = b
      const next = patchTimes({ ...e, ...rest } as TimeEntry, start_time, end_time ?? undefined)
      return putEntry(next)
    }
    if (method === 'DELETE') {
      // Time in the trash never counts: an active timer stops when deleted.
      putEntry({ ...localStop(e, at), deleted_at: at })
      return undefined
    }
  }

  if (head === 'trash') return d.entries.filter((e) => e.deleted_at)

  if (head === 'descriptions') {
    const term = String(q.q ?? '').toLowerCase()
    const seen = new Set<string>()
    for (const e of [...d.entries].reverse()) {
      if (e.description && e.description.toLowerCase().includes(term)) seen.add(e.description)
      if (seen.size >= 12) break
    }
    return [...seen]
  }

  if (head === 'attachments') {
    if (action === 'content') {
      const blob = await blobStore.get(id)
      if (!blob) throw new LocalError(404, 'Archivo no encontrado')
      return blob
    }
    if (method === 'DELETE') {
      await blobStore.remove(id)
      d.entries = d.entries.map((e) => (e.attachments.some((a) => a.id === id) ? { ...e, attachments: e.attachments.filter((a) => a.id !== id) } : e))
      save()
      return undefined
    }
  }

  if (head === 'goals') {
    if (id === 'progress') {
      return d.goals.filter((g) => !g.archived).map((g) => computeGoalProgress(g, d.entries, d.settings.timezone, d.settings.week_start))
    }
    if (method === 'GET' && !id) return d.goals
    if (method === 'POST') {
      const b = clean<Goal>(body)
      if (!b.name?.trim()) throw new LocalError(422, 'El nombre es obligatorio', 'name')
      if (!b.target_seconds || b.target_seconds <= 0) throw new LocalError(422, 'La meta debe ser mayor que cero', 'target_seconds')
      const raw = { archived: false, scope: { type: 'all' }, period: 'weekly', ...b, id: uid(), user_id: d.user.id, revision: 1, updated_at: at } as Goal
      if (!isFilterObject(raw.filter)) delete raw.filter
      const g = checkGoal(d, raw)
      d.goals.push(g)
      save()
      return g
    }
    const gi = d.goals.findIndex((g) => g.id === id)
    if (gi < 0) throw new LocalError(404, 'Objetivo no encontrado')
    if (method === 'PATCH') {
      const g = checkGoal(d, applyGoalPatch(d.goals[gi], { ...clean<Record<string, unknown>>(body), id, updated_at: at }))
      d.goals[gi] = { ...g, revision: (d.goals[gi].revision ?? 0) + 1 }
      save()
      return d.goals[gi]
    }
    if (method === 'DELETE') {
      d.goals.splice(gi, 1)
      save()
      return undefined
    }
  }

  if (head === 'reports' && id === 'attachments' && method === 'GET') return reportAttachments(d, q)

  if (head === 'reports' && id === 'export.csv') {
    const tz = String(q.tz || d.settings.timezone)
    // Server contract: inclusive local dates (`YYYY-MM-DD`); ISO instants still accepted.
    const isKey = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
    const from = isKey(q.from) ? startOfDay(String(q.from), tz) : Date.parse(String(q.from))
    const to = isKey(q.to) ? endOfDay(String(q.to), tz) : Date.parse(String(q.to))
    const rows = d.entries.filter((e) => !e.deleted_at && Date.parse(e.start_time) < to && entryEnd(e) > from)
    const csv = entriesToCsv(rows, tz, {
      project: (pid) => d.projects.find((p) => p.id === pid)?.name ?? '',
      task: (tid) => d.tasks.find((t) => t.id === tid)?.name ?? '',
      tag: (tid) => d.tags.find((t) => t.id === tid)?.name ?? tid,
    })
    return new Blob([csv], { type: 'text/csv' })
  }

  if (head === 'settings') {
    if (method === 'PUT') {
      d.settings = { ...d.settings, ...clean<UserSettings>(body) }
      save()
    }
    return d.settings
  }

  if (head === 'backup') {
    if (id === 'restore') {
      const b = clean<LocalDb>(body)
      db = { ...freshDb(), ...b, user: d.user }
      save()
      return { restored: true }
    }
    const { user: _u, ...rest } = d
    void _u
    return { format: 'chronoweave-backup', version: 1, exported_at: at, ...rest }
  }

  throw new LocalError(404, `Ruta local no disponible: ${method} ${path}`)
}

export const localBackend = {
  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    try {
      return (await route(method, path, opts)) as T
    } catch (e) {
      if (e instanceof LocalError) {
        throw new ApiError(e.status, e.message, undefined, e.field)
      }
      throw e
    }
  },
  reset() {
    db = null
    try {
      localStorage.removeItem(KEY)
    } catch {
      /* ignore */
    }
  },
}
