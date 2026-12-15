// Device-only backend. Implements the same `/api/v1/*` contract as the Rust
// server so the UI is identical with or without a sync server. Data lives in
// localStorage; attachment bytes in IndexedDB.
import { computeGoalProgress, entriesToCsv } from './analytics'
import type { RequestOptions } from './api'
import { ApiError } from './errors'
import { blobStore, uid } from './storage'
import { entryEnd, localPause, localResume, localStop } from './timer'
import { endOfDay, startOfDay } from './time'
import {
  DEFAULT_SETTINGS,
  EMPTY_CATALOG,
  type AttachmentMeta,
  type Catalog,
  type Goal,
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
}

function freshDb(): LocalDb {
  const now = new Date().toISOString()
  return {
    ...structuredClone(EMPTY_CATALOG),
    user: { id: 'local-user', email: 'local@device', display_name: 'Este dispositivo', auth_provider: 'email', created_at: now, updated_at: now },
    settings: { ...DEFAULT_SETTINGS },
    entries: [],
    goals: [],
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
  tags: { archived: false, color: null },
  quick_activities: { description: '', tag_ids: [], color: '#943B20', icon: null, sort_order: 0, pinned_to_wear: false, archived: false },
}

function requireName(b: Record<string, unknown>) {
  if (typeof b.name !== 'string' || !b.name.trim()) throw new LocalError(422, 'El nombre es obligatorio', 'name')
  b.name = b.name.trim()
}

function stopOthers(d: LocalDb, at: string) {
  d.entries = d.entries.map((e) => (e.state !== 'completed' && !e.deleted_at ? localStop(e, at) : e))
}

function patchTimes(e: TimeEntry, start?: string, end?: string): TimeEntry {
  if (!start && !end) return e
  const s = start ?? e.start_time
  if (e.state !== 'completed') {
    // Active timers may only move their start; keep segments consistent.
    const segs = [...e.segments]
    if (segs[0]) segs[0] = { ...segs[0], started_at: s }
    return { ...e, start_time: s, segments: segs }
  }
  const en = end ?? e.end_time ?? s
  if (Date.parse(en) <= Date.parse(s)) throw new LocalError(422, 'El fin debe ser posterior al inicio', 'end_time')
  const oldS = Date.parse(e.start_time)
  const oldE = entryEnd(e)
  const delta = Date.parse(s) - oldS
  if (e.segments.length > 1 && Date.parse(en) - oldE === delta) {
    const shift = (iso: string | null) => (iso ? new Date(Date.parse(iso) + delta).toISOString() : iso)
    return { ...e, start_time: s, end_time: en, segments: e.segments.map((g) => ({ started_at: shift(g.started_at)!, ended_at: shift(g.ended_at) })) }
  }
  return { ...e, start_time: s, end_time: en, segments: [{ started_at: s, ended_at: en }] }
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
    save()
    return next
  }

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
      const b = clean<TimeEntry & { exclusive?: boolean }>(body)
      if (b.exclusive || !d.settings.allow_multiple_timers) stopOthers(d, at)
      const e: TimeEntry = {
        id: uid(),
        user_id: d.user.id,
        description: b.description ?? '',
        notes: '',
        project_id: b.project_id ?? null,
        task_id: b.task_id ?? null,
        tag_ids: b.tag_ids ?? [],
        quick_activity_id: b.quick_activity_id ?? null,
        kind: 'logged',
        state: 'running',
        segments: [{ started_at: at, ended_at: null }],
        start_time: at,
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
      if (!d.settings.allow_multiple_timers) stopOthers(d, at)
      // A completed timer can be reopened (Undo after Stop): the gap becomes a pause.
      const cur = findEntry(id)
      return putEntry(localResume({ ...cur, state: 'paused', end_time: null }, at))
    }
    if (action === 'stop') return putEntry(localStop(e, at))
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
      putEntry({ ...e, deleted_at: at })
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
      const g = { archived: false, scope: { type: 'all' }, period: 'weekly', ...b, id: uid(), user_id: d.user.id, revision: 1, updated_at: at } as Goal
      d.goals.push(g)
      save()
      return g
    }
    const gi = d.goals.findIndex((g) => g.id === id)
    if (gi < 0) throw new LocalError(404, 'Objetivo no encontrado')
    if (method === 'PATCH') {
      d.goals[gi] = { ...d.goals[gi], ...clean<Goal>(body), id, updated_at: at }
      save()
      return d.goals[gi]
    }
    if (method === 'DELETE') {
      d.goals.splice(gi, 1)
      save()
      return undefined
    }
  }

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
