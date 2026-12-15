import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { calendarBlock } from '../../styles/tokens'
import { useResolvedTheme } from '../../lib/colors'
import type { Lookup } from '../../lib/lookup'
import { updateEntry } from '../../lib/store'
import { entryEnd } from '../../lib/timer'
import { addDays, dayKey, fmtLongDay, fmtTime, fmtWeekdayShort, minutesInDay, MINUTE, parseKey, wallToUtc, zonedParts } from '../../lib/time'
import type { TimeEntry, TimeFormat } from '../../lib/types'
import { openEditor } from '../../components/EntryEditor'
import { Icon } from '../../components/Icon'
import { layoutColumns, snap, SNAP_MIN } from './layout'

/** Smallest tappable block (px). Shorter entries render as a pill that shows their true length. */
/** Below this true height a block cannot hold a label or a comfortable target; its agenda row takes over. */
const MIN_BLOCK_PX = 24
/** Smallest painted height, so a seconds-long entry is still visible at its true position. */
const MICRO_VISUAL_PX = 3

type DragMode = 'move' | 'start' | 'end'

interface Gesture {
  id: string
  mode: DragMode
  startMs: number
  endMs: number
  dayDelta: number
  moveMin: number
  edgeMin: number
  originX: number
  originY: number
  originDay: number
  moved: boolean
  keyboard: boolean
}

interface Props {
  days: string[]
  split: boolean
  entries: TimeEntry[]
  pxPerHour: number
  tz: string
  timeFormat: TimeFormat
  lk: Lookup
  now: number
  today: string
  plannedProjectColor: boolean
  /** Compact window: 48px hour gutter and only a few readable columns in view, scrolling within the range. */
  compact?: boolean
}

/** Minimum readable widths (px). */
const DAY_MIN = 96
const SPLIT_LANE_MIN = 72

const MIN_DUR = SNAP_MIN * MINUTE

function preview(g: Gesture, tz: string): [number, number] {
  const startKey = dayKey(g.startMs, tz)
  const startWall = minutesInDay(g.startMs, startKey, tz)
  const key = addDays(startKey, g.dayDelta)
  if (g.mode === 'start') {
    const ns = Math.min(wallToUtc(key, snap(startWall + g.edgeMin), tz), g.endMs - MIN_DUR)
    return [ns, g.endMs]
  }
  const ns = g.moveMin || g.dayDelta ? wallToUtc(key, snap(startWall + g.moveMin), tz) : g.startMs
  const dur = g.endMs - g.startMs
  if (g.mode === 'end' || g.edgeMin) {
    const endWall = minutesInDay(g.endMs, startKey, tz)
    const ne = g.edgeMin ? wallToUtc(key, snap(endWall + g.moveMin + g.edgeMin), tz) : ns + dur
    return [ns, Math.max(ne, ns + MIN_DUR)]
  }
  return [ns, ns + dur]
}

export function WeekGrid({ days, split, entries, pxPerHour, tz, timeFormat, lk, now, today, plannedProjectColor, compact = false }: Props) {
  const theme = useResolvedTheme()
  const pxPerMin = pxPerHour / 60
  const scrollRef = useRef<HTMLDivElement>(null)
  const daysRef = useRef<HTMLDivElement>(null)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const gestureRef = useRef<Gesture | null>(null)
  gestureRef.current = gesture
  const [announce, setAnnounce] = useState('')
  const [viewW, setViewW] = useState(0)
  const gutterW = compact ? 48 : 56

  // Track the scroller width so columns can size themselves to readable widths.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => setViewW(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const dayFloor = split ? SPLIT_LANE_MIN * 2 : DAY_MIN
  const avail = Math.max(0, viewW - gutterW)
  // Compact: three days in Week, one or two days in Split; expanded: the whole range.
  const visible = compact ? (split ? Math.max(1, Math.min(2, Math.floor(avail / dayFloor))) : Math.min(3, days.length)) : days.length
  const colMin = Math.max(dayFloor, avail ? Math.floor(avail / visible) : dayFloor)
  const laneW = colMin / (split ? 2 : 1)

  // Bring today (or the first day) into view whenever the range or layout changes.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || !viewW) return
    const idx = Math.max(0, days.indexOf(today))
    el.scrollLeft = idx * colMin
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days[0], days.length, split, colMin > 0 && viewW > 0])

  // Scroll to working hours / now on first render and zoom change.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const p = zonedParts(Date.now(), tz)
    const hour = days.includes(today) ? Math.max(0, p.h - 2) : 7
    // Keep the first visible hour label clear of the sticky day header.
    el.scrollTop = Math.max(0, hour * pxPerHour - 20)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pxPerHour])

  // Escape cancels any gesture, restoring the original interval.
  useEffect(() => {
    if (!gesture || gesture.keyboard) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setGesture(null)
        setAnnounce('Movimiento cancelado')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [gesture])

  const describe = (s: number, e: number) => `${fmtLongDay(dayKey(s, tz))}, ${fmtTime(s, tz, timeFormat)} a ${fmtTime(e, tz, timeFormat)}`

  const commit = async (g: Gesture) => {
    const [s, e] = preview(g, tz)
    setGesture(null)
    if (s === g.startMs && e === g.endMs) return
    setAnnounce(`Movido a ${describe(s, e)}`)
    await updateEntry(g.id, { start_time: new Date(s).toISOString(), end_time: new Date(e).toISOString() })
  }

  const lanes = split ? (['planned', 'logged'] as const) : (['all'] as const)

  // Pieces per day/lane (entries crossing midnight are clipped per day).
  const pieces = useMemo(() => {
    const out = new Map<string, Array<{ e: TimeEntry; top: number; bottom: number; s: number; en: number }>>()
    for (const e of entries) {
      let s = Date.parse(e.start_time)
      let en = entryEnd(e, now)
      if (gesture && gesture.id === e.id) [s, en] = preview(gesture, tz)
      for (const d of days) {
        const top = minutesInDay(s, d, tz)
        const bottom = minutesInDay(en, d, tz)
        if (bottom <= 0 || top >= 1440) continue
        const lane = split ? e.kind : 'all'
        const k = `${d}|${lane}`
        const list = out.get(k) ?? []
        list.push({ e, top: Math.max(0, top), bottom: Math.min(1440, bottom), s, en })
        out.set(k, list)
      }
    }
    return out
  }, [entries, days, split, tz, now, gesture])

  const onPointerDown = (ev: PointerEvent<HTMLElement>, e: TimeEntry, mode: DragMode, dayIdx: number) => {
    if (ev.button !== 0 || e.state !== 'completed' || e.id.startsWith('tmp-')) return
    ev.stopPropagation()
    ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
    setGesture({
      id: e.id,
      mode,
      startMs: Date.parse(e.start_time),
      endMs: entryEnd(e),
      dayDelta: 0,
      moveMin: 0,
      edgeMin: 0,
      originX: ev.clientX,
      originY: ev.clientY,
      originDay: dayIdx,
      moved: false,
      keyboard: false,
    })
  }

  const onPointerMove = (ev: PointerEvent<HTMLElement>) => {
    const g = gestureRef.current
    if (!g || g.keyboard) return
    const dy = (ev.clientY - g.originY) / pxPerMin
    const rect = daysRef.current?.getBoundingClientRect()
    let dayDelta = g.dayDelta
    if (g.mode === 'move' && rect) {
      const colW = rect.width / days.length
      const idx = Math.max(0, Math.min(days.length - 1, Math.floor((ev.clientX - rect.left) / colW)))
      dayDelta = idx - g.originDay
    }
    const moved = g.moved || Math.abs(ev.clientY - g.originY) > 4 || Math.abs(ev.clientX - g.originX) > 4
    const delta = snap(dy)
    setGesture({
      ...g,
      moved,
      dayDelta,
      moveMin: g.mode === 'move' ? delta : 0,
      edgeMin: g.mode !== 'move' ? delta : 0,
    })
  }

  const onPointerUp = (_ev: PointerEvent<HTMLElement>, e: TimeEntry) => {
    const g = gestureRef.current
    if (!g || g.keyboard) return
    if (!g.moved) {
      setGesture(null)
      openEditor({ entryId: e.id })
      return
    }
    void commit(g)
  }

  const onBlockKey = (ev: KeyboardEvent<HTMLElement>, e: TimeEntry) => {
    const g = gestureRef.current
    const grabbed = g?.keyboard && g.id === e.id
    if (!grabbed) {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        openEditor({ entryId: e.id })
      } else if (ev.key === ' ' && e.state === 'completed' && !e.id.startsWith('tmp-')) {
        ev.preventDefault()
        const s = Date.parse(e.start_time)
        const en = entryEnd(e)
        setGesture({ id: e.id, mode: 'move', startMs: s, endMs: en, dayDelta: 0, moveMin: 0, edgeMin: 0, originX: 0, originY: 0, originDay: 0, moved: false, keyboard: true })
        setAnnounce(`Tomado. ${describe(s, en)}. Flechas mueven, Mayús+flechas cambian el fin, Intro confirma, Escape cancela.`)
      }
      return
    }
    let next: Gesture | null = { ...g! }
    switch (ev.key) {
      case 'ArrowUp':
        if (ev.shiftKey) next.edgeMin -= SNAP_MIN
        else next.moveMin -= SNAP_MIN
        break
      case 'ArrowDown':
        if (ev.shiftKey) next.edgeMin += SNAP_MIN
        else next.moveMin += SNAP_MIN
        break
      case 'ArrowLeft':
        next.dayDelta -= 1
        break
      case 'ArrowRight':
        next.dayDelta += 1
        break
      case 'Enter':
        ev.preventDefault()
        void commit(g!)
        return
      case 'Escape':
        ev.preventDefault()
        next = null
        setAnnounce('Cambio cancelado; se restauró el intervalo.')
        break
      default:
        return
    }
    ev.preventDefault()
    setGesture(next)
    if (next) {
      const [s, en] = preview(next, tz)
      setAnnounce(describe(s, en))
    }
  }

  const createAt = (ev: React.MouseEvent<HTMLDivElement>, day: string, lane: string) => {
    if (ev.target !== ev.currentTarget) return
    const rect = ev.currentTarget.getBoundingClientRect()
    const min = Math.max(0, Math.min(1440 - 60, Math.floor((ev.clientY - rect.top) / pxPerMin / SNAP_MIN) * SNAP_MIN))
    const start = wallToUtc(day, min, tz)
    openEditor({ draft: { start, end: start + 60 * MINUTE, kind: lane === 'planned' ? 'planned' : 'logged' } })
  }

  const nowMin = days.includes(today) ? minutesInDay(now, today, tz) : -1
  // Blocks too narrow or too short to name themselves get an adjacent 48px agenda row.
  const compactRows: Array<{ e: TimeEntry; s: number; en: number; day: string }> = []

  const grid = (
    <div
      className="cal-grid"
      data-split={split ? 'true' : undefined}
      data-compact={compact ? 'true' : undefined}
      style={{ ['--days' as string]: days.length, ['--col-min' as string]: `${colMin}px`, ['--gutter-w' as string]: `${gutterW}px` }}
    >
      <div className="cal-scroll" ref={scrollRef}>
        <div className="cal-head-row">
          <div className="cal-gutter-head" aria-hidden="true" />
          {days.map((d) => (
            <div key={d} className="cal-day-head" data-today={d === today ? 'true' : undefined}>
              <span className="cal-wd">{fmtWeekdayShort(d)}</span>
              <span className="cal-dn">{parseKey(d).d}</span>
              {split && (
                <span className="cal-lane-heads">
                  <span>
                    <Icon name="event" size={16} /> Plan
                  </span>
                  <span>
                    <Icon name="check" size={16} /> Real
                  </span>
                </span>
              )}
            </div>
          ))}
        </div>
        <div className="cal-body" style={{ height: 24 * pxPerHour }}>
          <div className="cal-gutter" aria-hidden="true">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} className="cal-hour" style={{ top: h * pxPerHour }}>
                {h === 0 ? '' : timeFormat === '12h' ? `${h % 12 || 12} ${h < 12 ? 'a. m.' : 'p. m.'}` : `${String(h).padStart(2, '0')}:00`}
              </span>
            ))}
          </div>
          <div className="cal-days" ref={daysRef} style={{ backgroundSize: `100% ${pxPerHour}px` }}>
            {days.map((d, dayIdx) => (
              <div key={d} className="cal-day" data-today={d === today ? 'true' : undefined} aria-label={fmtLongDay(d)} role="group">
                {lanes.map((lane) => {
                  const list = pieces.get(`${d}|${lane}`) ?? []
                  // Columns follow true instants: a short block no longer widens its group or
                  // pushes neighbours aside; it is painted at its real height (see MICRO_VISUAL_PX)
                  // and its adjacent 48 px agenda row carries the accessible interaction.
                  const placement = layoutColumns(list.map((p) => ({ id: p.e.id, start: p.top, end: p.bottom })))
                  return (
                    <div key={lane} className="cal-lane" data-lane={lane} onClick={(ev) => createAt(ev, d, lane)}>
                      {list.map(({ e, top, bottom, s, en }) => {
                        const pl = placement.get(e.id) ?? { col: 0, cols: 1 }
                        const swatch = lk.swatch(e.project_id)
                        const planned = e.kind === 'planned'
                        const style = calendarBlock(theme, plannedProjectColor || !planned ? swatch : 'slate', planned)
                        const trueHeight = (bottom - top) * pxPerMin
                        const micro = trueHeight < MIN_BLOCK_PX
                        const height = Math.max(MICRO_VISUAL_PX, trueHeight)
                        const blockW = laneW / pl.cols - 3
                        const narrow = blockW < 96
                        const tiny = blockW < 48
                        if ((tiny || micro) && !compactRows.some((r) => r.e.id === e.id)) compactRows.push({ e, s, en, day: d })
                        const active = e.state !== 'completed'
                        const g = gesture?.id === e.id ? gesture : null
                        const label = `${e.description || 'Sin descripción'}, ${lk.projectName(e.project_id)}, ${planned ? 'planificado' : 'registrado'}, ${fmtTime(s, tz, timeFormat)} a ${fmtTime(en, tz, timeFormat)}`
                        return (
                          <div
                            key={e.id}
                            className="cal-block"
                            data-kind={e.kind}
                            data-active={active ? 'true' : undefined}
                            data-dragging={g ? 'true' : undefined}
                            data-short={height < 34 ? 'true' : undefined}
                            data-micro={micro ? 'true' : undefined}
                            data-narrow={narrow ? 'true' : undefined}
                            data-tiny={tiny ? 'true' : undefined}
                            role="button"
                            tabIndex={0}
                            aria-label={label}
                            aria-grabbed={g?.keyboard ? true : undefined}
                            style={{
                              ...style,
                              borderRadius: style.borderRadius,
                              top: top * pxPerMin,
                              height,
                              left: `calc(${(pl.col / pl.cols) * 100}% + 1px)`,
                              width: `calc(${100 / pl.cols}% - 3px)`,
                            }}
                            onPointerDown={(ev) => onPointerDown(ev, e, 'move', dayIdx)}
                            onPointerMove={onPointerMove}
                            onPointerUp={(ev) => onPointerUp(ev, e)}
                            onPointerCancel={() => setGesture(null)}
                            onClick={(ev) => {
                              ev.stopPropagation()
                              if (active) openEditor({ entryId: e.id })
                            }}
                            onKeyDown={(ev) => onBlockKey(ev, e)}
                          >
                            {!active && (
                              <span
                                className="cal-handle cal-handle--top"
                                aria-hidden="true"
                                onPointerDown={(ev) => onPointerDown(ev, e, 'start', dayIdx)}
                                onPointerMove={onPointerMove}
                                onPointerUp={(ev) => onPointerUp(ev, e)}
                              />
                            )}
                            <span className="cal-block-title">
                              <Icon name={planned ? 'event' : active ? 'timer' : 'check'} size={16} />
                              {narrow ? (
                                !tiny && (
                                  <time className="cal-block-start" aria-hidden="true">
                                    {fmtTime(s, tz, timeFormat)}
                                  </time>
                                )
                              ) : (
                                <span className="cal-block-name">{e.description || lk.projectName(e.project_id)}</span>
                              )}
                            </span>
                            {height >= 34 && !narrow && (
                              <span className="cal-block-time">
                                <time>{fmtTime(s, tz, timeFormat)}</time>–<time>{fmtTime(en, tz, timeFormat)}</time>
                              </span>
                            )}
                            {e.attachments?.length > 0 && height >= 52 && !narrow && (
                              <span className="cal-block-att">
                                <Icon name="attach_file" size={14} /> {e.attachments.length}
                              </span>
                            )}
                            {!active && (
                              <span
                                className="cal-handle cal-handle--bottom"
                                aria-hidden="true"
                                onPointerDown={(ev) => onPointerDown(ev, e, 'end', dayIdx)}
                                onPointerMove={onPointerMove}
                                onPointerUp={(ev) => onPointerUp(ev, e)}
                              />
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )
                })}
                {d === today && nowMin >= 0 && nowMin <= 1440 && <span className="cal-now" style={{ top: nowMin * pxPerMin }} aria-hidden="true" />}
              </div>
            ))}
          </div>
        </div>
      </div>
      <p className="sr-only" aria-live="assertive">
        {announce}
      </p>
    </div>
  )

  compactRows.sort((a, b) => a.s - b.s)
  return (
    <>
      {grid}
      {compactRows.length > 0 && (
        <section className="cal-compact" aria-labelledby="cal-compact-title">
          <h3 id="cal-compact-title" className="cal-compact-title">
            Bloques breves o estrechos
          </h3>
          <ul className="cal-compact-list">
            {compactRows.map(({ e, s, en, day }) => (
              <li key={`${e.id}|${day}`}>
                <button type="button" className="cal-compact-row" data-kind={e.kind} onClick={() => openEditor({ entryId: e.id })}>
                  <span className="cal-compact-ink" style={{ background: `var(--cw-project-${lk.swatch(e.project_id)})` }} aria-hidden="true" />
                  <Icon name={e.kind === 'planned' ? 'event' : e.state !== 'completed' ? 'timer' : 'check'} size={18} />
                  <span className="cal-compact-name">{e.description || lk.projectName(e.project_id)}</span>
                  <span className="cal-compact-when">
                    {fmtWeekdayShort(day)} <time>{fmtTime(s, tz, timeFormat)}</time>–<time>{fmtTime(en, tz, timeFormat)}</time>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}
