// Ctrl/Cmd+K command palette (desktop). Searches the shell's routes and actions,
// favorite quick activities and recent activities. Enter runs the highlighted
// command, Escape closes and returns focus to where it was.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { haptic } from '../lib/haptics'
import { useLookup } from '../lib/lookup'
import { describeScope, scopeIdentity } from '../lib/scope'
import { startTimerGuarded } from '../lib/singleTimer'
import { showSnack, useApp } from '../lib/store'
import { todayKey } from '../lib/time'
import { goalActiveTimer, openGoalInGoals, showTimerInDeck, startGoalTimer } from '../features/goals/goalActions'
import type { TimeEntry } from '../lib/types'
import { ActivityMark, markFor } from './ActivityMark'
import { Icon } from './Icon'
import './MenusPolish.css'

export type PaletteGroup = 'Ir a' | 'Acciones' | 'Favoritos' | 'Metas' | 'Recientes'

export interface PaletteCommand {
  id: string
  group: PaletteGroup
  label: string
  /** Secondary text (project, shortcut, current value…). */
  hint?: string
  /** Material Symbols key. */
  icon?: string
  /** Activity mark (emoji / icon + color) instead of `icon`. */
  mark?: { icon: string | null; color: string | null }
  /** Extra search terms. */
  keywords?: string
  run: () => void | Promise<unknown>
}

const GROUP_ORDER: PaletteGroup[] = ['Acciones', 'Ir a', 'Favoritos', 'Metas', 'Recientes']
const MAX_RECENTS = 6

/** Lowercase, accent-insensitive. */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()
}

/** Every word of the query must start a word of the haystack, or appear inside it. Lower is better; -1 = no match. */
function score(query: string, hay: string): number {
  if (!query) return 0
  const words = query.split(/\s+/).filter(Boolean)
  let total = 0
  for (const w of words) {
    const at = hay.indexOf(w)
    if (at < 0) return -1
    total += at === 0 || /\s/.test(hay[at - 1] ?? ' ') ? at / 100 : 1 + at / 100
  }
  return total
}

/** Distinct recent activities (same description + assignment), newest first. */
function recentActivities(entries: TimeEntry[]): TimeEntry[] {
  const seen = new Set<string>()
  const out: TimeEntry[] = []
  const sorted = entries.filter((e) => e.kind === 'logged' && !e.deleted_at).sort((a, b) => b.start_time.localeCompare(a.start_time))
  for (const e of sorted) {
    const key = `${e.description.trim().toLowerCase()}|${e.project_id ?? ''}|${e.task_id ?? ''}|${[...e.tag_ids].sort().join(',')}`
    if (seen.has(key)) continue
    if (!e.description.trim() && !e.project_id) continue
    seen.add(key)
    out.push(e)
    if (out.length >= MAX_RECENTS) break
  }
  return out
}

export function CommandPalette({ open, onClose, commands }: { open: boolean; onClose: () => void; commands: PaletteCommand[] }) {
  const ref = useRef<HTMLDialogElement>(null)
  const opener = useRef<Element | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      opener.current = document.activeElement
      try {
        d.showModal()
      } catch {
        d.setAttribute('open', '')
      }
    } else if (!open && d.open) {
      d.close()
    }
  }, [open])

  // Native Escape / close: report and give focus back to whatever had it.
  useEffect(() => {
    const d = ref.current
    if (!d) return
    const onCancel = (e: Event) => {
      e.preventDefault()
      onCloseRef.current()
    }
    const onClosed = () => {
      const el = opener.current
      opener.current = null
      if (el instanceof HTMLElement && el.isConnected) requestAnimationFrame(() => el.focus({ preventScroll: true }))
    }
    d.addEventListener('cancel', onCancel)
    d.addEventListener('close', onClosed)
    return () => {
      d.removeEventListener('cancel', onCancel)
      d.removeEventListener('close', onClosed)
    }
  }, [])

  return (
    <dialog
      ref={ref}
      className="cw-palette"
      aria-label="Acciones rápidas"
      onPointerDown={(e) => {
        // Press on the backdrop (the dialog box itself, outside the panel) closes.
        if (e.target === e.currentTarget) onClose()
      }}
    >
      {open && <PaletteBody commands={commands} onClose={onClose} />}
    </dialog>
  )
}

function PaletteBody({ commands, onClose }: { commands: PaletteCommand[]; onClose: () => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const uid = useId()
  const listId = `${uid}-list`
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const composing = useRef(false)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const dynamic = useMemo<PaletteCommand[]>(() => {
    const out: PaletteCommand[] = []
    const favorites = app.catalog.quick_activities.filter((a) => !a.archived).sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'es'))
    for (const a of favorites) {
      const running = app.timers.find((t) => t.quick_activity_id === a.id)
      out.push({
        id: `fav-${a.id}`,
        group: 'Favoritos',
        label: a.name,
        hint: running ? (running.state === 'running' ? 'En marcha' : 'En pausa') : a.project_id ? lk.projectName(a.project_id) : 'Iniciar',
        mark: { icon: a.icon || 'bolt', color: a.color },
        keywords: `${a.description} ${lk.projectName(a.project_id)}`,
        // Already running: go to that timer instead of silently doing nothing (or duplicating it).
        run: () => {
          if (running) {
            showTimerInDeck(running.id)
            showSnack(`«${a.name}» ya está ${running.state === 'running' ? 'en marcha' : 'en pausa'}.`)
            return
          }
          return startTimerGuarded({ quick_activity_id: a.id, description: a.description || a.name, project_id: a.project_id, task_id: a.task_id, tag_ids: a.tag_ids }, (id) =>
            showTimerInDeck(id),
          )
        },
      })
    }
    // Active goals: jump to the goal, or start (or show) the timer that counts toward it.
    const today = todayKey(app.settings.timezone)
    const goals = app.goals.filter((g) => !g.archived && !g.deleted_at && !(g.end_date && g.end_date.slice(0, 10) < today))
    for (const g of goals) {
      const d = describeScope(g, lk)
      const id = scopeIdentity(g, lk)
      const p = app.progress[g.id]
      const pct = p ? `${Math.round(Math.min(1, p.progress_ratio) * 100)} %` : ''
      const mark = id.icon || id.color ? { icon: id.icon, color: id.color } : undefined
      const active = goalActiveTimer(g, app.timers)
      out.push({
        id: `goal-${g.id}`,
        group: 'Metas',
        label: g.name,
        hint: [d.short, pct].filter(Boolean).join(' · '),
        mark,
        icon: mark ? undefined : 'flag',
        keywords: `meta objetivo ${d.label} ${d.parts.join(' ')}`,
        run: () => openGoalInGoals(g),
      })
      out.push({
        id: `goal-start-${g.id}`,
        group: 'Metas',
        label: active ? `Ver temporizador de «${g.name}»` : `Iniciar «${g.name}»`,
        hint: active ? (active.state === 'running' ? 'En marcha' : 'En pausa') : d.short,
        icon: active ? 'timer' : 'play_arrow',
        keywords: `iniciar temporizador meta ${d.label} ${d.parts.join(' ')}`,
        run: () => (active ? showTimerInDeck(active.id) : startGoalTimer(g, { navigate: true })),
      })
    }
    for (const e of recentActivities([...Object.values(app.entries), ...app.timers])) {
      const m = markFor(lk, e)
      const tags = e.tag_ids.map((id) => `#${lk.tagName(id)}`).join(' ')
      out.push({
        id: `recent-${e.id}`,
        group: 'Recientes',
        label: e.description || lk.projectName(e.project_id),
        hint: [e.description ? lk.projectName(e.project_id) : '', lk.taskName(e.task_id), tags].filter(Boolean).join(' · '),
        mark: m.icon ? m : undefined,
        icon: m.icon ? undefined : 'replay',
        keywords: `continuar ${tags}`,
        run: () =>
          startTimerGuarded({
            description: e.description,
            project_id: e.project_id ?? null,
            task_id: e.task_id ?? null,
            tag_ids: e.tag_ids,
            quick_activity_id: e.quick_activity_id ?? null,
          }),
      })
    }
    return out
  }, [app.catalog.quick_activities, app.entries, app.timers, app.goals, app.progress, app.settings.timezone, lk])

  const results = useMemo(() => {
    const q = fold(query)
    const all = [...commands, ...dynamic]
    const scored = all
      .map((c, i) => ({ c, i, s: score(q, fold(`${c.label} ${c.hint ?? ''} ${c.keywords ?? ''} ${c.group}`)) }))
      .filter((x) => x.s >= 0)
    if (q) scored.sort((a, b) => a.s - b.s || GROUP_ORDER.indexOf(a.c.group) - GROUP_ORDER.indexOf(b.c.group) || a.i - b.i)
    else scored.sort((a, b) => GROUP_ORDER.indexOf(a.c.group) - GROUP_ORDER.indexOf(b.c.group) || a.i - b.i)
    return scored.map((x) => x.c)
  }, [query, commands, dynamic])

  useEffect(() => setActive(0), [query])
  const activeIndex = Math.min(active, Math.max(0, results.length - 1))
  const current = results[activeIndex]

  useEffect(() => {
    if (current) document.getElementById(`${uid}-${current.id}`)?.scrollIntoView({ block: 'nearest' })
  }, [current, uid])

  const run = (cmd: PaletteCommand | undefined) => {
    if (!cmd) return
    // Starts play their own haptic: a confirmation, or the single-timer warning.
    if (cmd.group === 'Acciones' || cmd.group === 'Ir a') haptic.confirm()
    onClose()
    // After the dialog has closed and focus went back, so commands can move it on.
    requestAnimationFrame(() => void cmd.run())
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || composing.current) return
    const n = results.length
    if (e.key === 'ArrowDown' && n) {
      e.preventDefault()
      setActive((activeIndex + 1) % n)
    } else if (e.key === 'ArrowUp' && n) {
      e.preventDefault()
      setActive((activeIndex - 1 + n) % n)
    } else if (e.key === 'Home' && e.ctrlKey && n) {
      e.preventDefault()
      setActive(0)
    } else if (e.key === 'End' && e.ctrlKey && n) {
      e.preventDefault()
      setActive(n - 1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(current)
    }
  }

  let lastGroup: PaletteGroup | null = null

  return (
    <div className="cw-palette__panel">
      <div className="cw-palette__search">
        <Icon name="search" size={22} />
        <input
          ref={inputRef}
          className="cw-palette__input"
          type="text"
          role="combobox"
          aria-label="Buscar acciones, secciones y actividades"
          aria-expanded={results.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={current ? `${uid}-${current.id}` : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder="Buscar acciones, secciones o actividades…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
        />
        <kbd className="cw-palette__kbd" aria-hidden="true">
          Esc
        </kbd>
      </div>
      <ul id={listId} className="cw-palette__list" role="listbox" aria-label="Resultados">
        {results.map((c, i) => {
          const head = c.group !== lastGroup ? c.group : null
          lastGroup = c.group
          return (
            <li key={c.id} role="presentation" className="cw-palette__item">
              {head && (
                <span className="cw-palette__group" aria-hidden="true">
                  {head}
                </span>
              )}
              <div
                id={`${uid}-${c.id}`}
                role="option"
                aria-selected={i === activeIndex}
                className="cw-palette__opt"
                data-active={i === activeIndex ? 'true' : undefined}
                onPointerDown={(e) => e.preventDefault()}
                onPointerMove={() => i !== activeIndex && setActive(i)}
                onClick={() => run(c)}
              >
                <span className="cw-palette__glyph" aria-hidden="true">
                  {c.mark ? <ActivityMark icon={c.mark.icon} color={c.mark.color} size={20} /> : <Icon name={c.icon ?? 'arrow_forward'} size={20} />}
                </span>
                <span className="cw-palette__label">{c.label}</span>
                {c.hint && <span className="cw-palette__hint">{c.hint}</span>}
                {i === activeIndex && (
                  <kbd className="cw-palette__enter" aria-hidden="true">
                    ↵
                  </kbd>
                )}
                <span className="sr-only">, {c.group}</span>
              </div>
            </li>
          )
        })}
        {results.length === 0 && (
          <li role="presentation" className="cw-palette__empty">
            Sin resultados para «{query.trim()}».
          </li>
        )}
      </ul>
      <p className="cw-palette__foot muted small" aria-hidden="true">
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd> moverse
        </span>
        <span>
          <kbd>Enter</kbd> ejecutar
        </span>
      </p>
      <p className="sr-only" role="status" aria-live="polite">
        {results.length === 1 ? '1 resultado' : `${results.length} resultados`}
      </p>
    </div>
  )
}
