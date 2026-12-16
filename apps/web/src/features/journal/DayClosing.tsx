import { useId, type ReactNode } from 'react'
import { fmtDuration, fmtTime } from '../../lib/time'
import type { DurationFormat, TimeEntry, TimeFormat } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { closingTarget, unionMs, type DaySlice } from './dayThread'

export interface DayClosingProps {
  /** Today's visible slices (already limited by the active filters). */
  slices: readonly DaySlice[]
  entries: ReadonlyMap<string, TimeEntry>
  tz: string
  now: number
  filtering: boolean
  timeFormat: TimeFormat
  durationFormat: DurationFormat
  /** Opens the entry editor on its existing note (drafts are kept by the editor). */
  onAddNote: (e: TimeEntry) => void
  /** Optional block after the note row (e.g. goals that moved forward today). */
  children?: ReactNode
}

/**
 * «Cierre del día»: a quiet invitation after today's list. Shows the union of today's
 * time and offers to add a note to the latest stretch. Nothing opens or saves on its
 * own; there are no scores, prompts or celebrations.
 */
export function DayClosing({ slices, entries, tz, now, filtering, timeFormat, durationFormat, onAddNote, children }: DayClosingProps) {
  const id = useId()
  const target = closingTarget(slices)
  const entry = target ? entries.get(target.entryId) : undefined
  if (!target || !entry) return null
  const total = fmtDuration(unionMs(slices), durationFormat)
  const name = entry.description || 'Sin descripción'
  const live = entry.state === 'running' && target.end >= now
  const when = `${fmtTime(target.start, tz, timeFormat)}–${live ? 'ahora' : fmtTime(target.end, tz, timeFormat)}`
  const hasNote = entry.notes.trim().length > 0
  return (
    <section className="journal-closing" aria-labelledby={`${id}-q`}>
      <p className="journal-closing-total">
        {filtering ? (
          <>
            Tiempo visible · <span className="cw-metric">{total}</span>
          </>
        ) : (
          <>
            Hoy · <span className="cw-metric">{total}</span> únicos
          </>
        )}
      </p>
      <h3 id={`${id}-q`} className="journal-closing-q">
        ¿Qué quieres recordar de hoy?
      </h3>
      <div className="journal-closing-row">
        <p className="journal-closing-target">
          {hasNote ? 'Seguirás la nota de' : 'Irá a'} <span className="journal-closing-name">«{name}»</span>{' '}
          <span className="journal-closing-when cw-metric">{when}</span>
        </p>
        <button
          type="button"
          className="cw-button journal-closing-btn"
          data-tone="tonal"
          aria-label={`Añadir nota a ${name}, ${when}`}
          onClick={() => onAddNote(entry)}
        >
          <Icon name="edit_note" size={20} /> Añadir nota
        </button>
      </div>
      {children}
    </section>
  )
}
