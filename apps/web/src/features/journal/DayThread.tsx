import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { swatchVar } from '../../lib/colors'
import type { Lookup } from '../../lib/lookup'
import { fmtDuration, fmtTime, wallToUtc } from '../../lib/time'
import type { DurationFormat, TimeEntry, TimeFormat } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { ProjectMark } from '../../components/ProjectMark'
import { dayFrame, fmtUtcOffset, fracOf, inRepeatedHour, layoutDay, resolveTap, type DayFrame, type DaySlice, type ThreadSegment } from './dayThread'

/** Finger reach on either side of a tap, in px, when tiny segments compete. */
const TAP_REACH_PX = 12
const TICK_HOURS = [0, 6, 12, 18, 24]

export interface DayThreadProps {
  day: string
  /** Long, accessible date («martes, 16 de diciembre de 2026»). */
  dayLabel: string
  tz: string
  slices: readonly DaySlice[]
  entries: ReadonlyMap<string, TimeEntry>
  lk: Lookup
  now: number
  filtering: boolean
  timeFormat: TimeFormat
  durationFormat: DurationFormat
  onLocate: (entryId: string, day: string) => void
}

/**
 * «El Hilo del día»: a 10 px ribbon of the day's logged time between the two local
 * midnights. Pixels are decorative; every segment has an equivalent button in
 * «Recorrer el día», and a tap resolves by instant and thread.
 */
export function DayThread(p: DayThreadProps) {
  const { day, tz, slices, entries, lk, now, onLocate } = p
  const frame = useMemo(() => dayFrame(day, tz), [day, tz])
  const layout = useMemo(() => layoutDay(slices, frame), [slices, frame])
  const [walkOpen, setWalkOpen] = useState(false)
  const [openOverflow, setOpenOverflow] = useState<number | null>(null)
  const [pick, setPick] = useState<number[] | null>(null)
  const ribbonRef = useRef<HTMLDivElement>(null)
  const pickRef = useRef<HTMLDivElement>(null)
  const uid = useId()

  useEffect(() => {
    if (pick) pickRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
  }, [pick])

  if (!layout.segments.length) return null

  const time = (t: number) => {
    if (t >= frame.end) return '24:00'
    const s = fmtTime(t, tz, p.timeFormat)
    return inRepeatedHour(frame, t) ? `${s} (${fmtUtcOffset(t, tz)})` : s
  }
  const range = (s: ThreadSegment) => {
    const e = entries.get(s.entryId)
    const live = e?.state === 'running' && s.end >= now
    return `${time(s.start)}–${live ? 'ahora' : time(s.end)}`
  }
  const nameOf = (id: string) => entries.get(id)?.description || 'Sin descripción'
  const dur = (ms: number) => fmtDuration(ms, p.durationFormat)
  const withOthers = (s: ThreadSegment) => {
    const others = [...new Set(s.overlaps.map((i) => layout.segments[i].entryId).filter((id) => id !== s.entryId))]
    return others.length ? `a la vez que ${others.map(nameOf).join(', ')}` : ''
  }
  const describe = (s: ThreadSegment) => {
    const e = entries.get(s.entryId)
    const task = lk.taskName(e?.task_id)
    return [range(s), [lk.projectName(e?.project_id), task].filter(Boolean).join(' · '), nameOf(s.entryId), dur(s.end - s.start), withOthers(s)]
      .filter(Boolean)
      .join(' · ')
  }

  const locate = (i: number) => {
    const s = layout.segments[i]
    setPick(null)
    onLocate(s.entryId, s.day)
  }

  const onSurfaceClick = (ev: MouseEvent<HTMLDivElement>) => {
    const r = ribbonRef.current?.getBoundingClientRect()
    if (!r || r.width <= 0) return
    const frac = (ev.clientX - r.left) / r.width
    if (frac < -0.02 || frac > 1.02) return
    const slot = ev.clientY < r.top + r.height / 2 ? 'top' : 'bottom'
    const hits = resolveTap(layout, Math.min(1, Math.max(0, frac)), slot, TAP_REACH_PX / r.width)
    if (hits.length === 1) locate(hits[0])
    else setPick(hits.length ? hits : null)
  }

  const onPickKey = (ev: KeyboardEvent<HTMLDivElement>) => {
    if (ev.key === 'Escape') {
      ev.stopPropagation()
      setPick(null)
    }
  }

  const ink = (s: ThreadSegment) => swatchVar(lk.swatch(entries.get(s.entryId)?.project_id))
  const pct = (f: number) => `${(f * 100).toFixed(4)}%`
  const walkId = `${uid}-walk`
  const segButton = (s: ThreadSegment) => {
    const e = entries.get(s.entryId)
    const project = lk.projectName(e?.project_id)
    const others = withOthers(s)
    return (
      <button type="button" className="journal-thread-seg" onClick={() => locate(s.index)} aria-label={`Ir a ${describe(s)}`}>
        <span className="journal-thread-seg-when cw-metric">{range(s)}</span>
        <ProjectMark swatch={lk.swatch(e?.project_id)} size="sm" />
        <span className="journal-thread-seg-main">
          <span className="journal-thread-seg-name">{nameOf(s.entryId)}</span>
          <span className="journal-thread-seg-meta">
            {project} · <span className="cw-metric">{dur(s.end - s.start)}</span>
            {others && ` · ${others}`}
          </span>
        </span>
      </button>
    )
  }

  const total = dur(layout.uniqueMs)
  const totalWord = p.filtering ? 'visibles' : 'únicos'
  const count = layout.segments.length

  return (
    <div className="journal-thread" data-filtered={p.filtering ? 'true' : undefined}>
      <p className="sr-only">
        Hilo del {p.dayLabel}: {total} {totalWord} en {count} {count === 1 ? 'tramo' : 'tramos'}
        {layout.peak > 1 ? `, hasta ${layout.peak} actividades a la vez` : ''}
        {frame.shift ? `. ${shiftText(frame, tz, p.timeFormat)}` : ''}. Usa «Recorrer el día» para ir a cada tramo.
      </p>
      <div className="journal-thread-head" aria-hidden="true">
        <span className="journal-thread-sum">
          <span className="cw-metric">{total}</span> {totalWord}
          {layout.peak > 1 && <span className="journal-thread-peak"> · hasta {layout.peak} a la vez</span>}
        </span>
      </div>

      {/* Pointer surface (44 px) over the 10 px ribbon; keyboard users get the walk list. */}
      <div className="journal-thread-surface" aria-hidden="true" onClick={onSurfaceClick}>
        <div className="journal-thread-ribbon" ref={ribbonRef}>
          {layout.pieces.map((piece, i) => (
            <span
              key={i}
              className="journal-thread-piece"
              data-slot={piece.slot}
              style={{ left: pct(piece.from), width: pct(piece.to - piece.from), ['--ink' as string]: ink(layout.segments[piece.seg]) }}
            />
          ))}
          {frame.shift && <span className="journal-thread-shift" data-kind={frame.shift.kind} style={{ left: pct(frame.shift.frac) }} />}
        </div>
        <div className="journal-thread-ticks">
          {TICK_HOURS.map((h) => {
            const t = h === 24 ? frame.end : wallToUtc(day, h * 60, tz)
            return (
              <span key={h} className="journal-thread-tick" data-edge={h === 0 ? 'start' : h === 24 ? 'end' : undefined} style={{ left: pct(fracOf(frame, t)) }}>
                {String(h).padStart(2, '0')}
              </span>
            )
          })}
        </div>
      </div>

      {frame.shift && (
        <p className="journal-thread-note">
          <Icon name="schedule" size={16} /> {shiftText(frame, tz, p.timeFormat)}
        </p>
      )}

      {pick && (
        <div className="journal-thread-pick" role="group" aria-label="Elige un tramo" ref={pickRef} onKeyDown={onPickKey}>
          <p className="journal-thread-pick-title">Varios tramos en ese punto</p>
          <ul className="journal-thread-list">
            {pick.map((i) => (
              <li key={i}>{segButton(layout.segments[i])}</li>
            ))}
          </ul>
          <button type="button" className="text-btn journal-thread-close" onClick={() => setPick(null)}>
            <Icon name="close" size={20} /> Cerrar
          </button>
        </div>
      )}

      <div className="journal-thread-actions">
        <button type="button" className="text-btn journal-thread-walk-btn" aria-expanded={walkOpen} aria-controls={walkId} onClick={() => setWalkOpen((o) => !o)}>
          <Icon name={walkOpen ? 'expand_less' : 'route'} size={20} /> Recorrer el día
        </button>
        {layout.overflows.map((o, i) => {
          const id = `${uid}-over-${i}`
          return (
            <button
              key={i}
              type="button"
              className="cw-chip journal-thread-over"
              aria-expanded={openOverflow === i}
              aria-controls={id}
              onClick={() => setOpenOverflow((v) => (v === i ? null : i))}
            >
              +{o.extra} {o.extra === 1 ? 'simultánea' : 'simultáneas'}
              <span className="journal-thread-over-when cw-metric">
                {time(o.start)}–{time(o.end)}
              </span>
            </button>
          )
        })}
      </div>

      {layout.overflows.map(
        (o, i) =>
          openOverflow === i && (
            <ul key={i} id={`${uid}-over-${i}`} className="journal-thread-list" aria-label={`Actividades simultáneas de ${time(o.start)} a ${time(o.end)}`}>
              {o.segs.map((si) => (
                <li key={si}>{segButton(layout.segments[si])}</li>
              ))}
            </ul>
          ),
      )}

      <ol id={walkId} className="journal-thread-list journal-thread-walk" hidden={!walkOpen} aria-label={`Tramos del ${p.dayLabel}`}>
        {layout.segments.map((s) => (
          <li key={s.index}>{segButton(s)}</li>
        ))}
      </ol>
    </div>
  )
}

/** «Cambio de hora: se salta de 02:00 a 03:00 · día de 23 h» / «01:00–02:00 se repite (UTC−4, luego UTC−5) · día de 25 h». */
function shiftText(frame: DayFrame, tz: string, format: TimeFormat): string {
  const s = frame.shift
  if (!s) return ''
  const hours = `día de ${Math.round(frame.length / 3_600_000)} h`
  const before = roundUp(fmtTime(s.at - 1, tz, format))
  const after = fmtTime(s.at, tz, format)
  return s.kind === 'skip'
    ? `Cambio de hora: se salta de ${before} a ${after} · ${hours}`
    : `Cambio de hora: ${after}–${before} se repite (${fmtUtcOffset(s.at - 1, tz)}, luego ${fmtUtcOffset(s.at, tz)}) · ${hours}`
}

/** Wall label one minute after the instant just before a change («01:59» → «02:00»). */
function roundUp(label: string): string {
  const m = /^(\d{1,2}):59(?: (a|p)\. m\.)?$/.exec(label)
  if (!m) return label
  if (!m[2]) return `${String((+m[1] + 1) % 24).padStart(2, '0')}:00`
  const h24 = (+m[1] % 12) + (m[2] === 'p' ? 12 : 0) + 1
  return `${h24 % 12 || 12}:00 ${h24 % 24 < 12 ? 'a. m.' : 'p. m.'}`
}
