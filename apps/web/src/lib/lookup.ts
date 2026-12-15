import { useMemo } from 'react'
import type { Catalog, Client, Project, QuickActivity, Tag, Task } from './types'
import { swatchKey, type ProjectColor } from './colors'

export interface Lookup {
  project: (id?: string | null) => Project | undefined
  task: (id?: string | null) => Task | undefined
  tag: (id: string) => Tag | undefined
  client: (id?: string | null) => Client | undefined
  quick: (id?: string | null) => QuickActivity | undefined
  projectName: (id?: string | null) => string
  taskName: (id?: string | null) => string
  tagName: (id: string) => string
  swatch: (projectId?: string | null) => ProjectColor
  projects: Project[]
  tasksOf: (projectId: string) => Task[]
}

export function makeLookup(c: Catalog): Lookup {
  const p = new Map(c.projects.map((x) => [x.id, x]))
  const t = new Map(c.tasks.map((x) => [x.id, x]))
  const g = new Map(c.tags.map((x) => [x.id, x]))
  const cl = new Map(c.clients.map((x) => [x.id, x]))
  const q = new Map(c.quick_activities.map((x) => [x.id, x]))
  const projects = [...c.projects].sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name, 'es'))
  return {
    project: (id) => (id ? p.get(id) : undefined),
    task: (id) => (id ? t.get(id) : undefined),
    tag: (id) => g.get(id),
    client: (id) => (id ? cl.get(id) : undefined),
    quick: (id) => (id ? q.get(id) : undefined),
    projectName: (id) => (id ? p.get(id)?.name ?? 'Proyecto eliminado' : 'Sin proyecto'),
    taskName: (id) => (id ? t.get(id)?.name ?? '' : ''),
    tagName: (id) => g.get(id)?.name ?? 'Etiqueta',
    swatch: (id) => (id ? swatchKey(p.get(id)?.color) : 'slate'),
    projects,
    tasksOf: (pid) => c.tasks.filter((x) => x.project_id === pid).sort((a, b) => Number(a.completed) - Number(b.completed) || a.name.localeCompare(b.name, 'es')),
  }
}

export function useLookup(c: Catalog): Lookup {
  return useMemo(() => makeLookup(c), [c])
}
