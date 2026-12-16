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
  /** Project this batch wrote (null: only tags were added). */
  project: string | null
  /** Tags before and after the batch, when it changed them. */
  prevTags?: string[]
  nextTags?: string[]
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x))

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
  await eachLimited(applied, async ({ id, project, prevTags, nextTags }) => {
    const e = findEntry(id)
    const patch: { project_id?: null; tag_ids?: string[] } = {}
    if (project && canRevert(e, project)) patch.project_id = null
    if (e && !e.deleted_at && prevTags && nextTags && sameSet(e.tag_ids ?? [], nextTags)) patch.tag_ids = prevTags
    if (!Object.keys(patch).length) {
      kept++
      return
    }
    try {
      await updateEntry(id, patch)
      reverted++
    } catch {
      failed++
    }
  })
  const parts = [`${reverted} ${reverted === 1 ? 'revertido' : 'revertidos'}`]
  if (kept) parts.push(`${kept} con cambios posteriores se ${kept === 1 ? 'conserva' : 'conservan'}`)
  if (failed) parts.push(`${failed} no se ${failed === 1 ? 'pudo' : 'pudieron'} deshacer`)
  showSnack(parts.join(' · '), failed ? { tone: 'error' } : undefined)
}

/**
 * «Clasificar»: the unassigned entries frozen when the hint was pressed, grouped by
 * description. Every group starts checked, so one tap on a project assigns the whole
 * batch. Tags picked above are added too (never removed); «Solo etiquetas» adds them
 * without a project. Notes and times stay.
 */
export function ClassifySheet({ open, groups, df, onClose }: { open: boolean; groups: ClassifyGroup[]; df: DurationFormat; onClose: () => void }) {
  const { catalog } = useApp()
  const lk = useLookup(catalog)
  const [checked, setChecked] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<(BatchSummary & { project: string | null; tags: string[] }) | null>(null)
  const [tags, setTags] = useState<string[]>([])
  const tagList = useMemo(() => [...catalog.tags].filter((t) => !t.archived).sort((a, b) => a.name.localeCompare(b.name, 'es')), [catalog.tags])
  const busyRef = useRef(false)
  const applied = useRef<Applied[]>([])

  // Each opening starts from the frozen groups, all checked.
  useEffect(() => {
    if (!open) return
    setChecked(new Set(groups.map((g) => g.key)))
    setQuery('')
    setTags([])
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

  const toggleTag = (id: string) => {
    setTags((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]))
    haptic.light()
  }

  const run = async (project: string | null, batch: string[], addTags: string[] = tags) => {
    if (busyRef.current || !batch.length || (!project && !addTags.length)) return
    busyRef.current = true
    setBusy(true)
    const sum: BatchSummary = { confirmed: [], queued: [], failed: [], skipped: [] }
    const done: Applied[] = []
    try {
      await eachLimited(batch, async (id) => {
        const e = findEntry(id)
        if (project ? assignBlocker(e, project, (t) => lk.task(t)?.project_id) : !e || e.deleted_at || e.kind !== 'logged') {
          sum.skipped.push(id)
          return
        }
        const prevTags = [...(e!.tag_ids ?? [])]
        const nextTags = [...prevTags, ...addTags.filter((t) => !prevTags.includes(t))]
        const tagsChanged = nextTags.length !== prevTags.length
        if (!project && !tagsChanged) {
          sum.skipped.push(id)
          return
        }
        try {
          const saved = await updateEntry(id, { ...(project ? { project_id: project } : {}), ...(tagsChanged ? { tag_ids: nextTags } : {}) })
          ;(saved ? sum.confirmed : sum.queued).push(id)
          done.push({ id, project, ...(tagsChanged ? { prevTags, nextTags } : {}) })
        } catch {
          sum.failed.push(id)
        }
      })
    } finally {
      busyRef.current = false
      setBusy(false)
    }
    applied.current.push(...done)
    if (sum.failed.length) {
      haptic.error()
      setResult({ ...sum, project, tags: addTags })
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

        {tagList.length > 0 && (
          <div className="field w5b-classify-tags">
            <span className="field-label" id="classify-tags-label">
              Etiquetas <span className="muted small">· se añaden a los registros marcados</span>
            </span>
            <div className="w5b-tag-toggles" role="group" aria-labelledby="classify-tags-label">
              {tagList.map((t) => {
                const on = tags.includes(t.id)
                return (
                  <button key={t.id} type="button" className="cw-chip w5b-tag-toggle" aria-pressed={on} disabled={busy} onClick={() => toggleTag(t.id)}>
                    <Icon name={on ? 'check' : 'sell'} size={16} />
                    {t.name}
                  </button>
                )
              })}
            </div>
            {tags.length > 0 && (
              <button type="button" className="cw-button w5b-classify-tags-only" data-tone="tonal" disabled={busy || count === 0} onClick={() => void run(null, ids)}>
                <Icon name="sell" size={18} /> Solo añadir {tags.length === 1 ? 'la etiqueta' : `${tags.length} etiquetas`} a <span className="cw-metric">{count}</span>
              </button>
            )}
          </div>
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
                  aria-label={`Asignar ${count} a ${p.name}${tags.length ? ` con ${tags.length} ${tags.length === 1 ? 'etiqueta' : 'etiquetas'}` : ''}`}
                  onClick={() => void run(p.id, ids)}
                >
                  <ProjectMark swatch={lk.swatch(p.id)} size="sm" />
                  <span className="classify-project-verb">
                    Asignar <span className="cw-metric">{count}</span> a
                  </span>
                  <span className="classify-project-name">{p.name}</span>
                  {tags.length > 0 && (
                    <span className="w5b-classify-plus">
                      + <span className="cw-metric">{tags.length}</span> <Icon name="sell" size={16} />
                    </span>
                  )}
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
              <button type="button" className="cw-button" data-tone="tonal" onClick={() => void run(result.project, result.failed, result.tags)}>
                <Icon name="refresh" size={20} /> Reintentar {result.failed.length} {result.failed.length === 1 ? 'fallida' : 'fallidas'}
              </button>
            </>
          )}
        </div>
      </div>
    </Sheet>
  )
}
