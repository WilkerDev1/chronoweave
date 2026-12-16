import { useEffect, useMemo, useRef, useState } from 'react'
import { haptic } from '../../lib/haptics'
import { useLookup } from '../../lib/lookup'
import { findEntry, showSnack, updateEntry, useApp } from '../../lib/store'
import { fmtDuration } from '../../lib/time'
import type { DurationFormat } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { ProjectMark } from '../../components/ProjectMark'
import { Sheet } from '../../components/Sheet'
import { assignBlocker, canRevert, summaryText, type BatchSummary, type ClassifyGroup } from './reportHint'

/** Writes in flight at once; keeps a large batch quick without flooding the server. */
const CONCURRENCY = 4

interface Applied {
  id: string
  project: string
}

async function eachLimited<T>(items: T[], fn: (item: T) => Promise<void>) {
  let i = 0
  const worker = async () => {
    while (i < items.length) await fn(items[i++])
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker))
}

/** Reverts a batch with the same write flow, skipping entries edited since. Announced, never focused. */
async function undoBatch(applied: Applied[]) {
  let reverted = 0
  let kept = 0
  let failed = 0
  await eachLimited(applied, async ({ id, project }) => {
    if (!canRevert(findEntry(id), project)) {
      kept++
      return
    }
    try {
      await updateEntry(id, { project_id: null })
      reverted++
    } catch {
      failed++
    }
  })
  const parts = [`${reverted} ${reverted === 1 ? 'vuelve' : 'vuelven'} a Sin proyecto`]
  if (kept) parts.push(`${kept} con cambios posteriores se ${kept === 1 ? 'conserva' : 'conservan'}`)
  if (failed) parts.push(`${failed} no se ${failed === 1 ? 'pudo' : 'pudieron'} deshacer`)
  showSnack(parts.join(' · '), failed ? { tone: 'error' } : undefined)
}

/**
 * «Clasificar»: the unassigned entries frozen when the hint was pressed, grouped by
 * description. Every group starts checked, so one tap on a project assigns the whole
 * batch. Only `project_id` is written: tags, notes and times stay.
 */
export function ClassifySheet({ open, groups, df, onClose }: { open: boolean; groups: ClassifyGroup[]; df: DurationFormat; onClose: () => void }) {
  const { catalog } = useApp()
  const lk = useLookup(catalog)
  const [checked, setChecked] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<(BatchSummary & { project: string }) | null>(null)
  const busyRef = useRef(false)
  const applied = useRef<Applied[]>([])

  // Each opening starts from the frozen groups, all checked.
  useEffect(() => {
    if (!open) return
    setChecked(new Set(groups.map((g) => g.key)))
    setQuery('')
    setResult(null)
    applied.current = []
  }, [open, groups])

  const projects = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('es')
    return lk.projects.filter((p) => !p.archived && !p.deleted_at && (!q || p.name.toLocaleLowerCase('es').includes(q)))
  }, [lk, query])
  const ids = groups.filter((g) => checked.has(g.key)).flatMap((g) => g.ids)
  const crosses = groups.some((g) => checked.has(g.key) && g.crosses)
  const count = ids.length

  const toggle = (key: string) => {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
    haptic.light()
  }

  const run = async (project: string, batch: string[]) => {
    if (busyRef.current || !batch.length) return
    busyRef.current = true
    setBusy(true)
    const sum: BatchSummary = { confirmed: [], queued: [], failed: [], skipped: [] }
    try {
      await eachLimited(batch, async (id) => {
        if (assignBlocker(findEntry(id), project, (t) => lk.task(t)?.project_id)) {
          sum.skipped.push(id)
          return
        }
        try {
          const saved = await updateEntry(id, { project_id: project })
          ;(saved ? sum.confirmed : sum.queued).push(id)
        } catch {
          sum.failed.push(id)
        }
      })
    } finally {
      busyRef.current = false
      setBusy(false)
    }
    applied.current.push(...[...sum.confirmed, ...sum.queued].map((id) => ({ id, project })))
    if (sum.failed.length) {
      haptic.error()
      setResult({ ...sum, project })
      return
    }
    haptic.confirm()
    setResult(null)
    onClose()
  }

  /** One reverse notice per batch, on leaving the sheet. */
  const close = () => {
    const done = applied.current
    applied.current = []
    if (done.length) {
      const n = done.length
      showSnack(`${n} ${n === 1 ? 'asignada' : 'asignadas'}`, { actionLabel: 'Deshacer', action: () => void undoBatch(done) })
    }
    onClose()
  }

  return (
    <Sheet open={open} onClose={close} title="Clasificar tiempo sin proyecto" className="classify-sheet">
      <div className="classify" data-draft="false" aria-busy={busy || undefined}>
        <fieldset className="classify-groups" disabled={busy}>
          <legend className="classify-legend">
            <span className="cw-metric">{count}</span> {count === 1 ? 'registro marcado' : 'registros marcados'}
          </legend>
          {groups.map((g) => (
            <label key={g.key || '·'} className="classify-group">
              <input type="checkbox" checked={checked.has(g.key)} onChange={() => toggle(g.key)} />
              <span className="classify-group-name" data-empty={g.key ? undefined : 'true'}>
                {g.label}
              </span>
              <span className="classify-group-meta">
                <span className="cw-metric">{g.ids.length}</span> {g.ids.length === 1 ? 'registro' : 'registros'} ·{' '}
                <span className="cw-metric">{fmtDuration(g.ms, df)}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {crosses && (
          <p className="classify-note">
            <Icon name="info" size={18} />
            <span>Algunos registros cruzan el periodo: se asigna el registro completo, también el tiempo fuera de este rango.</span>
          </p>
        )}

        <label className="field classify-search">
          <span className="field-label">Proyecto</span>
          <input
            className="input"
            type="search"
            value={query}
            placeholder="Buscar proyecto"
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault()
                e.stopPropagation()
                setQuery('')
              }
            }}
          />
        </label>
        {projects.length === 0 ? (
          <p className="muted classify-empty">{query.trim() ? 'Ningún proyecto activo coincide.' : 'No hay proyectos activos.'}</p>
        ) : (
          <ul className="classify-projects" aria-label="Proyectos activos">
            {projects.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="classify-project"
                  disabled={busy || count === 0}
                  aria-label={`Asignar ${count} a ${p.name}`}
                  onClick={() => void run(p.id, ids)}
                >
                  <ProjectMark swatch={lk.swatch(p.id)} size="sm" />
                  <span className="classify-project-verb">
                    Asignar <span className="cw-metric">{count}</span> a
                  </span>
                  <span className="classify-project-name">{p.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="classify-status" role="status" aria-live="polite">
          {busy && 'Asignando…'}
          {!busy && result && (
            <>
              <span>{summaryText(result)}.</span>
              <button type="button" className="cw-button" data-tone="tonal" onClick={() => void run(result.project, result.failed)}>
                <Icon name="refresh" size={20} /> Reintentar {result.failed.length} {result.failed.length === 1 ? 'fallida' : 'fallidas'}
              </button>
            </>
          )}
        </div>
      </div>
    </Sheet>
  )
}
