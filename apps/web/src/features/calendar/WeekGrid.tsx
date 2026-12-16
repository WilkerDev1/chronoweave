import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { calendarBlock } from '../../styles/tokens'
import { haptic } from '../../lib/haptics'
import { useResolvedTheme } from '../../lib/colors'
import type { Lookup } from '../../lib/lookup'
import { updateEntry } from '../../lib/store'
import { entryEnd } from '../../lib/timer'
import { addDays, dayKey, fmtLongDay, fmtTime, fmtWeekdayShort, minutesInDay, MINUTE, parseKey, wallToUtc } from '../../lib/time'
import type { TimeEntry, TimeFormat } from '../../lib/types'
import { openEditor } from '../../components/EntryEditor'
import { Icon } from '../../components/Icon'
import { buildDayAxis } from './dayAxis'
import { CalendarPopover, type PopoverClose, type PopoverTarget } from './CalendarPopover'
import { layoutColumns, snap, SNAP_MIN } from './layout'
import { fitSlot, resizeSlot, type Busy, type Slot } from './slot'

/** Smallest tappable block (px). Shorter entries render as a pill that shows their true length. */
/** Below this true height a block cannot hold a label or a comfortable target; its agenda row takes over. */
const MIN_BLOCK_PX = 24
/** Smallest painted height, so a seconds-long entry is still visible at its true position. */
const MICRO_VISUAL_PX = 3

type DragMode = 'move' | 'start' | 'end'

/** A selected empty slot, in axis minutes of its day, waiting for a second tap. */
interface DraftSlot extends Slot {
  day: string
  lane: string
}

/** «45 min», «1 h», «1 h 30 min». */
const fmtSpan = (min: number) => {
  const h = Math.floor(min / 60)
  const m = Math.round(min % 60)
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`
}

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
  /** Day selected in the agenda: where the keyboard slot cursor starts. */
  selectedDay: string
  /** Compact window: 48px hour gutter and only a few readable columns in view, scrolling within the range. */
  compact?: boolean
  /** Wide Agenda (≥960px): fixed 56px axis, flexible minmax(96px, 1fr) days and the anchored popover. */
  desktop?: boolean
}

/** Minimum readable widths (px). */
const DAY_MIN = 96
const SPLIT_LANE_MIN = 72

const MIN_DUR = SNAP_MIN * MINUTE
/** A tap that travels further than this (px) or scrolls the grid is a scroll, never a creation. */
const TAP_SLOP = 8
/** Holding a block this long without moving signals that it is grabbed. */
const HOLD_MS = 450
/** Default length of a slot created from empty space (shortened to fit a free gap). */
const TAP_DRAFT_MIN = 60
/** Where the keyboard cursor starts on days other than today. */
const CURSOR_HOUR = 9

/** Rounds an instant to the quarter hour (every current UTC offset is a multiple of it). */
const snapInstant = (t: number) => Math.round(t / (SNAP_MIN * MINUTE)) * SNAP_MIN * MINUTE

function preview(g: Gesture, tz: string): [number, number] {
  const startKey = dayKey(g.startMs, tz)
  const startWall = minutesInDay(g.startMs, startKey, tz)
  const key = addDays(startKey, g.dayDelta)
  // Changing day keeps the wall-clock time; moving along the axis adds elapsed minutes, so
  // 23 h and 25 h days behave like the grid that is drawn.
  if (g.mode === 'start') {
    const ns = Math.min(snapInstant(g.startMs + g.edgeMin * MINUTE), g.endMs - MIN_DUR)
    return [ns, g.endMs]
  }
  const base = g.dayDelta ? wallToUtc(key, startWall, tz) : g.startMs
  const ns = g.moveMin || g.dayDelta ? snapInstant(base + g.moveMin * MINUTE) : g.startMs
  const dur = g.endMs - g.startMs
  if (g.mode === 'end' || g.edgeMin) {
    const ne = g.edgeMin ? snapInstant(ns + dur + g.edgeMin * MINUTE) : ns + dur
    return [ns, Math.max(ne, ns + MIN_DUR)]
  }
  return [ns, ns + dur]
}

export function WeekGrid({ days, split, entries, pxPerHour, tz, timeFormat, lk, now, today, plannedProjectColor, selectedDay, compact = false, desktop = false }: Props) {
  const theme = useResolvedTheme()
  const pxPerMin = pxPerHour / 60
  // Hours come from the real length of the visible days (23 h / 25 h on clock changes).
  const axis = useMemo(() => buildDayAxis(days, tz), [days, tz])
  const scrollRef = useRef<HTMLDivElement>(null)
  const daysRef = useRef<HTMLDivElement>(null)
  const [gesture, setGesture] = useState<Gesture | null>(null)
  const gestureRef = useRef<Gesture | null>(null)
  gestureRef.current = gesture
  const [announce, setAnnounce] = useState('')
  const [viewW, setViewW] = useState(0)
  const gutterW = desktop ? 56 : 48
  const holdTimer = useRef<number | null>(null)
  const slotPress = useRef<{ x: number; y: number; top: number; left: number; id: number; scroll: boolean } | null>(null)
  const clearHold = () => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current)
    holdTimer.current = null
  }
  useEffect(() => clearHold, [])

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
  const visible = compact ? Math.min(days.length, split ? Math.max(1, Math.min(2, Math.floor(avail / dayFloor))) : 3) : days.length
  // Wide: columns are minmax(96px, 1fr) and share the room; labels follow the real width.
  const colMin = desktop ? dayFloor : Math.max(dayFloor, avail ? Math.floor(avail / visible) : dayFloor)
  const laneW = (desktop ? Math.max(dayFloor, avail / days.length) : colMin) / (split ? 2 : 1)

  // Bring today (or the first day) into view whenever the range or layout changes.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || !viewW) return
    const idx = Math.max(0, days.indexOf(today))
    el.scrollLeft = idx * colMin
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days[0], days.length, split, colMin > 0 && viewW > 0])

  // First open (and zoom change): today puts «now» in the upper third; other ranges open at 07:00.
  // Changing the date afterwards keeps the visible hour.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const head = el.querySelector<HTMLElement>('.cal-head-row')?.offsetHeight ?? 0
    if (days.includes(today)) {
      const nowPx = axis.pos(Date.now(), today) * (pxPerHour / 60)
      el.scrollTop = Math.max(0, nowPx - (el.clientHeight - head) / 3)
    } else {
      // Keep the first visible hour label clear of the sticky day header.
      el.scrollTop = Math.max(0, axis.rowOf(7) * pxPerHour - 20)
    }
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
    try {
      await updateEntry(g.id, { start_time: new Date(s).toISOString(), end_time: new Date(e).toISOString() })
      haptic.confirm()
    } catch {
      haptic.error()
    }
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
        const top = axis.pos(s, d)
        const bottom = axis.pos(en, d)
        if (bottom <= 0 || top >= axis.total) continue
        const lane = split ? e.kind : 'all'
        const k = `${d}|${lane}`
        const list = out.get(k) ?? []
        list.push({ e, top: Math.max(0, top), bottom: Math.min(axis.total, bottom), s, en })
        out.set(k, list)
      }
    }
    return out
  }, [entries, days, split, tz, now, gesture, axis])

  const onPointerDown = (ev: PointerEvent<HTMLElement>, e: TimeEntry, mode: DragMode, dayIdx: number) => {
    if (ev.button !== 0 || e.state !== 'completed' || e.id.startsWith('tmp-')) return
    ev.stopPropagation()
    slotPress.current = null
    ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
    clearHold()
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = null
      if (gestureRef.current?.id === e.id && !gestureRef.current.moved) haptic.warning()
    }, HOLD_MS)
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
    if (moved) clearHold()
    const delta = snap(dy)
    setGesture({
      ...g,
      moved,
      dayDelta,
      moveMin: g.mode === 'move' ? delta : 0,
      edgeMin: g.mode !== 'move' ? delta : 0,
    })
  }

  const suppressBlockClick = useRef(false)
  const swallowNextClick = () => {
    const cancel = (ev: MouseEvent) => {
      ev.preventDefault()
      ev.stopPropagation()
      window.removeEventListener('click', cancel, true)
    }
    window.addEventListener('click', cancel, true)
    window.setTimeout(() => window.removeEventListener('click', cancel, true), 450)
  }

  const onPointerUp = (ev: PointerEvent<HTMLElement>, _e: TimeEntry) => {
    const g = gestureRef.current
    clearHold()
    if (!g || g.keyboard) return
    if (!g.moved) {
      // Let the browser's own `click` event open the editor/popover so a trailing
      // synthetic touch click can never fall through into a button inside the newly
      // mounted sheet (which previously opened AssignPicker on top of EntryEditor).
      suppressBlockClick.current = false
      setGesture(null)
      return
    }
    ev.stopPropagation()
    suppressBlockClick.current = true
    window.setTimeout(() => {
      suppressBlockClick.current = false
    }, 400)
    void commit(g)
  }

  const onBlockKey = (ev: KeyboardEvent<HTMLElement>, e: TimeEntry) => {
    const g = gestureRef.current
    const grabbed = g?.keyboard && g.id === e.id
    if (!grabbed) {
      if (ev.key === 'Enter') {
        ev.preventDefault()
        if (desktop) openEntryPop(e.id, ev.currentTarget as HTMLElement)
        else openEditor({ entryId: e.id })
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

  // Empty space. A genuine tap (little travel, no scroll) drops a draft slot there: 15-min
  // snapped, 60 min or the free gap it falls in. Its edges resize in quarter hours; tapping it
  // again opens the editor. A long press, Shift-click or double-click opens the editor at once.
  // A press that ends a scroll (finger travel or scroller movement) never creates anything.
  const [draft, setDraft] = useState<DraftSlot | null>(null)
  const draftRef = useRef<DraftSlot | null>(null)
  draftRef.current = draft
  const longFired = useRef(false)
  const draftResize = useRef<{ edge: 'start' | 'end'; originY: number; slot: Slot; moved: boolean } | null>(null)
  useEffect(() => setDraft(null), [days, split])

  // Wide Agenda: one anchored popover for the draft or for an entry, focus returns to its origin.
  const [pop, setPop] = useState<{ type: 'draft' } | { type: 'entry'; id: string } | null>(null)
  const popRef = useRef(pop)
  popRef.current = pop
  const popOrigin = useRef<HTMLElement | null>(null)
  const [popSeq, setPopSeq] = useState(0)
  const gridRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!desktop) setPop(null)
  }, [desktop])
  useEffect(() => {
    if (pop?.type === 'draft' && !draft) setPop(null)
  }, [pop, draft])
  const openEntryPop = (id: string, origin: HTMLElement | null) => {
    popOrigin.current = origin
    haptic.light()
    setPop({ type: 'entry', id })
  }
  const popAnchor = () => {
    const p = popRef.current
    const root = gridRef.current
    if (!p || !root) return null
    if (p.type === 'draft') return root.querySelector<HTMLElement>('.cal-draft')
    const o = popOrigin.current
    if (o?.isConnected && o.dataset.entryId === p.id) return o
    return root.querySelector<HTMLElement>(`.cal-block[data-entry-id="${CSS.escape(p.id)}"]`)
  }
  const closePop = (reason: PopoverClose) => {
    const p = popRef.current
    const root = gridRef.current
    const anchorEl = popAnchor()
    setPop(null)
    if (p?.type === 'draft' && (reason === 'saved' || reason === 'editor')) setDraft(null)
    if (reason === 'saved') setAnnounce('Guardado')
    if (reason !== 'dismissed' && reason !== 'saved') return
    // Focus goes back where the popover came from: the block, the draft or the slot cursor.
    requestAnimationFrame(() => {
      const target =
        p?.type === 'entry'
          ? (anchorEl?.isConnected ? anchorEl : root?.querySelector<HTMLElement>(`.cal-block[data-entry-id="${CSS.escape(p.id)}"]`))
          : (root?.querySelector<HTMLElement>('.cal-draft-body') ?? cursorRef.current)
      ;(target ?? cursorRef.current)?.focus({ preventScroll: true })
    })
  }

  const busyIn = (day: string, lane: string): Busy[] => (pieces.get(`${day}|${lane}`) ?? []).map((p) => ({ start: p.top, end: p.bottom }))
  const slotAt = (day: string, lane: string, min: number): Slot => fitSlot(min, busyIn(day, lane), axis.total)
  const laneMinute = (el: HTMLElement, clientY: number) => (clientY - el.getBoundingClientRect().top) / pxPerMin
  const pressWasScroll = (x: number, y: number) => {
    const press = slotPress.current
    if (!press) return false
    if (press.scroll) return true
    const el = scrollRef.current
    const travelled = Math.abs(x - press.x) > TAP_SLOP || Math.abs(y - press.y) > TAP_SLOP
    const scrolled = !!el && (Math.abs(el.scrollTop - press.top) > TAP_SLOP || Math.abs(el.scrollLeft - press.left) > TAP_SLOP)
    return travelled || scrolled
  }
  const openSlot = (day: string, lane: string, slot: Slot) => {
    if (desktop) {
      // Wide: the slot stays drawn and the anchored popover opens beside it.
      setDraft({ day, lane, start: slot.start, end: slot.end })
      // A fresh form each time a draft popover opens; the same one while it stays open.
      if (popRef.current?.type !== 'draft') setPopSeq((n) => n + 1)
      setPop({ type: 'draft' })
      return
    }
    setDraft(null)
    openEditor({ draft: { start: axis.at(day, slot.start), end: axis.at(day, slot.end), kind: lane === 'planned' ? 'planned' : 'logged' } })
  }
  const describeSlot = (day: string, slot: Slot) => `${describe(axis.at(day, slot.start), axis.at(day, slot.end))}, ${fmtSpan(slot.end - slot.start)}`

  const onSlotPointerDown = (ev: PointerEvent<HTMLDivElement>, day: string, lane: string) => {
    clearHold()
    longFired.current = false
    if (ev.target !== ev.currentTarget || ev.button !== 0) {
      slotPress.current = null
      return
    }
    const el = scrollRef.current
    slotPress.current = { x: ev.clientX, y: ev.clientY, top: el?.scrollTop ?? 0, left: el?.scrollLeft ?? 0, id: ev.pointerId, scroll: false }
    const min = laneMinute(ev.currentTarget, ev.clientY)
    const { clientX, clientY } = ev
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = null
      const press = slotPress.current
      if (!press || pressWasScroll(clientX, clientY)) return
      longFired.current = true
      slotPress.current = null
      haptic.medium()
      swallowNextClick()
      openSlot(day, lane, slotAt(day, lane, min))
    }, HOLD_MS)
  }
  const onSlotPointerMove = (ev: PointerEvent<HTMLDivElement>) => {
    const press = slotPress.current
    if (!press || press.scroll || ev.pointerId !== press.id) return
    if (pressWasScroll(ev.clientX, ev.clientY)) {
      // From here on this press is a scroll: no hold, no tap.
      press.scroll = true
      clearHold()
    }
  }
  const onSlotPointerEnd = (ev: PointerEvent<HTMLDivElement>) => {
    const press = slotPress.current
    if (press && ev.pointerId === press.id) clearHold()
  }
  const createAt = (ev: React.MouseEvent<HTMLDivElement>, day: string, lane: string) => {
    if (ev.target !== ev.currentTarget) return
    if (longFired.current) {
      longFired.current = false
      return
    }
    const press = slotPress.current
    if (press && pressWasScroll(ev.clientX, ev.clientY)) {
      slotPress.current = null
      return
    }
    slotPress.current = null
    const slot = slotAt(day, lane, laneMinute(ev.currentTarget, ev.clientY))
    if (ev.shiftKey || ev.detail >= 2) {
      haptic.light()
      openSlot(day, lane, slot)
      return
    }
    haptic.tick()
    setDraft({ day, lane, ...slot })
    setAnnounce(`Hueco elegido: ${describeSlot(day, slot)}. Tócalo de nuevo para registrar.`)
  }
  /** Keyboard cursor: Enter opens the editor at once, fitted like a tap. */
  const createSlot = (day: string, start: number, lane: string) => {
    haptic.light()
    openSlot(day, lane, slotAt(day, lane, axis.pos(start, day)))
  }

  // Draft edges: quarter-hour steps with a tick on each one, within the day, 15 min minimum.
  const onDraftHandleDown = (ev: PointerEvent<HTMLElement>, edge: 'start' | 'end') => {
    const d = draftRef.current
    if (!d || ev.button !== 0) return
    ev.stopPropagation()
    ev.preventDefault()
    clearHold()
    ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
    draftResize.current = { edge, originY: ev.clientY, slot: { start: d.start, end: d.end }, moved: false }
  }
  const onDraftHandleMove = (ev: PointerEvent<HTMLElement>) => {
    const r = draftResize.current
    const d = draftRef.current
    if (!r || !d) return
    const dy = ev.clientY - r.originY
    if (Math.abs(dy) > 2) r.moved = true
    const from = r.edge === 'start' ? r.slot.start : r.slot.end
    const next = resizeSlot({ start: d.start, end: d.end }, r.edge, from + dy / pxPerMin, axis.total)
    if (next.start !== d.start || next.end !== d.end) {
      haptic.tick()
      setDraft({ ...d, ...next })
    }
  }
  const onDraftHandleUp = (ev: PointerEvent<HTMLElement>) => {
    const r = draftResize.current
    draftResize.current = null
    if (!r) return
    ev.stopPropagation()
    const d = draftRef.current
    if (!d) return
    if (r.moved) setAnnounce(`Hueco ajustado: ${describeSlot(d.day, d)}`)
    else if (ev.type === 'pointerup') {
      // A plain tap on a grip is a tap on the draft: open the editor.
      haptic.light()
      openSlot(d.day, d.lane, d)
    }
  }
  const onDraftKey = (ev: KeyboardEvent<HTMLButtonElement>) => {
    const d = draftRef.current
    if (!d) return
    let next: Slot | null = null
    if (ev.key === 'Escape') {
      ev.preventDefault()
      setDraft(null)
      setAnnounce('Hueco descartado')
      return
    }
    if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
      const step = ev.key === 'ArrowUp' ? -SNAP_MIN : SNAP_MIN
      if (ev.shiftKey) next = resizeSlot(d, 'end', d.end + step, axis.total)
      else {
        const len = d.end - d.start
        const start = Math.max(0, Math.min(axis.total - len, d.start + step))
        next = { start, end: start + len }
      }
    }
    if (!next) return
    ev.preventDefault()
    haptic.tick()
    setDraft({ ...d, ...next })
    setAnnounce(describeSlot(d.day, next))
  }

  // Escape anywhere dismisses the draft.
  useEffect(() => {
    if (!draft) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !gestureRef.current && !popRef.current) {
        setDraft(null)
        setAnnounce('Hueco descartado')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [draft])

  // Keyboard equivalent of the tap: one tab stop in the grid, on the selected day. Arrows
  // walk the quarter hours and the days (or lanes), Enter creates there.
  const [cursor, setCursor] = useState<{ day: string; lane: number; at: number } | null>(null)
  const cursorRef = useRef<HTMLButtonElement>(null)
  useEffect(() => setCursor(null), [selectedDay, days, split])
  const slotStart = (day: string) => (day === today ? Math.floor(Date.now() / (SNAP_MIN * MINUTE)) * SNAP_MIN * MINUTE : wallToUtc(day, CURSOR_HOUR * 60, tz))
  const home = days.includes(selectedDay) ? selectedDay : days[0]
  const slot = cursor && days.includes(cursor.day) ? cursor : { day: home, lane: split ? 1 : 0, at: slotStart(home) }
  const slotDay = days.indexOf(slot.day)
  const slotLabel = `${slot.lane === 0 && split ? 'Planificar' : 'Crear registro'}: ${describe(slot.at, slot.at + TAP_DRAFT_MIN * MINUTE)}`
  const onCursorKey = (ev: KeyboardEvent<HTMLButtonElement>) => {
    const last = axis.total - SNAP_MIN
    const step = ev.shiftKey ? 60 : SNAP_MIN
    const here = axis.pos(slot.at, slot.day)
    let at = slot.at
    let col = slotDay * lanes.length + slot.lane
    if (ev.key === 'ArrowDown') at = here + step > last ? axis.at(slot.day, last) : Math.max(slot.at, axis.at(slot.day, here + step))
    else if (ev.key === 'ArrowUp') {
      // Minutes a day skips resolve forward: keep going up until the instant really moves.
      for (let p = here - step; at >= slot.at && p > -step; p -= SNAP_MIN) at = axis.at(slot.day, Math.max(0, p))
    } else if (ev.key === 'Home') at = axis.at(slot.day, 0)
    else if (ev.key === 'End') at = axis.at(slot.day, last)
    else if (ev.key === 'ArrowLeft') col = Math.max(0, col - 1)
    else if (ev.key === 'ArrowRight') col = Math.min(days.length * lanes.length - 1, col + 1)
    else return
    ev.preventDefault()
    const day = days[Math.floor(col / lanes.length)]
    if (day !== slot.day) at = axis.at(day, axis.pos(at, slot.day))
    const next = { day, lane: col % lanes.length, at }
    setCursor(next)
    setAnnounce(describe(next.at, next.at + TAP_DRAFT_MIN * MINUTE) + (split ? (next.lane === 0 ? ', plan' : ', real') : ''))
    requestAnimationFrame(() => cursorRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
  }

  const renderDraft = (dr: DraftSlot) => {
    const s = axis.at(dr.day, dr.start)
    const e = axis.at(dr.day, dr.end)
    const h = (dr.end - dr.start) * pxPerMin
    const range = `${fmtTime(s, tz, timeFormat)} – ${fmtTime(e, tz, timeFormat)}`
    const span = fmtSpan(dr.end - dr.start)
    const handle = (edge: 'start' | 'end') => (
      <span
        className={`cal-draft-grip cal-draft-grip--${edge === 'start' ? 'top' : 'bottom'}`}
        aria-hidden="true"
        onPointerDown={(ev) => onDraftHandleDown(ev, edge)}
        onPointerMove={onDraftHandleMove}
        onPointerUp={onDraftHandleUp}
        onPointerCancel={onDraftHandleUp}
        onClick={(ev) => ev.stopPropagation()}
      >
        <span className="cal-draft-dot" />
      </span>
    )
    return (
      <div className="cal-draft" data-popover={pop?.type === 'draft' ? 'open' : undefined} data-narrow={laneW < 104 ? 'true' : undefined} data-slim={laneW < 84 ? 'true' : undefined} data-short={h < 44 ? 'true' : undefined} data-tight={h < 28 ? 'true' : undefined} style={{ top: dr.start * pxPerMin, height: h }}
        onClick={(ev) => {
          // The body button and the 2px border alike: the second tap opens the editor.
          ev.stopPropagation()
          haptic.light()
          openSlot(dr.day, dr.lane, dr)
        }}
      >
        <button
          type="button"
          className="cal-draft-body"
          aria-label={`${dr.lane === 'planned' ? 'Planificar' : 'Registrar'} ${describeSlot(dr.day, dr)}. Flechas mueven el hueco, Mayús+flechas cambian el fin, Escape lo descarta.`}
          onKeyDown={onDraftKey}
        >
          <span className="cal-draft-range cw-metric">
            {range} · {span}
          </span>
          <span className="cal-draft-hint">{desktop ? 'Clic o Intro para registrar' : 'Toca para registrar'}</span>
        </button>
        <button
          type="button"
          className="cal-draft-close"
          aria-label="Descartar hueco"
          onClick={(ev) => {
            ev.stopPropagation()
            setDraft(null)
            setAnnounce('Hueco descartado')
          }}
        >
          <Icon name="close" size={16} />
        </button>
        {handle('start')}
        {handle('end')}
      </div>
    )
  }

  const nowMin = days.includes(today) ? axis.pos(now, today) : -1
  // Blocks too narrow or too short to name themselves get an adjacent 48px agenda row.
  const compactRows: Array<{ e: TimeEntry; s: number; en: number; day: string }> = []

  const grid = (
    <div
      ref={gridRef}
      className="cal-grid"
      data-split={split ? 'true' : undefined}
      data-compact={compact ? 'true' : undefined}
      style={{ ['--days' as string]: days.length, ['--col-min' as string]: `${colMin}px`, ['--gutter-w' as string]: `${gutterW}px` }}
    >
      <div className="cal-scroll" ref={scrollRef}>
        {(days.length > 1 || split) && (
          <div className="cal-head-row" data-single-split={days.length === 1 && split ? 'true' : undefined}>
            <div className="cal-gutter-head" aria-hidden="true" />
            {days.map((d) => (
              <div key={d} className="cal-day-head" data-today={d === today ? 'true' : undefined}>
                {days.length > 1 && (
                  <>
                    <span className="cal-wd">{fmtWeekdayShort(d)}</span>
                    <span className="cal-dn">{parseKey(d).d}</span>
                  </>
                )}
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
        )}
        <div className="cal-body" style={{ height: axis.rows.length * pxPerHour }}>
          <div className="cal-gutter" aria-hidden="true">
            {axis.rows.map(({ hour: h, occ }, i) => (
              <span key={i} className="cal-hour" style={{ top: i * pxPerHour }}>
                {i === 0 ? '' : occ ? `${timeFormat === '12h' ? h % 12 || 12 : String(h).padStart(2, '0')} bis` : timeFormat === '12h' ? `${h % 12 || 12} ${h < 12 ? 'a. m.' : 'p. m.'}` : `${String(h).padStart(2, '0')}:00`}
              </span>
            ))}
          </div>
          <div className="cal-days" ref={daysRef}>
            {days.map((d, dayIdx) => (
              <div key={d} className="cal-day" data-today={d === today ? 'true' : undefined} aria-label={fmtLongDay(d)} role="group">
                {/* Hour rules live inside every day, above its own background and beneath the blocks. */}
                <div className="cal-day-lines" aria-hidden="true">
                  {axis.rows.map((_, i) => (
                    <span key={i} className="cal-day-line" style={{ top: i * pxPerHour }} />
                  ))}
                  {axis.missing(d).map((i) => (
                    <span key={`x${i}`} className="cal-day-skip" style={{ top: i * pxPerHour, height: pxPerHour }}>
                      Cambio de hora
                    </span>
                  ))}
                </div>
                {lanes.map((lane) => {
                  const list = pieces.get(`${d}|${lane}`) ?? []
                  // Columns follow true instants: a short block no longer widens its group or
                  // pushes neighbours aside; it is painted at its real height (see MICRO_VISUAL_PX)
                  // and its adjacent 48 px agenda row carries the accessible interaction.
                  const placement = layoutColumns(list.map((p) => ({ id: p.e.id, start: p.top, end: p.bottom })))
                  return (
                    <div
                      key={lane}
                      className="cal-lane"
                      data-lane={lane}
                      onPointerDown={(ev) => onSlotPointerDown(ev, d, lane)}
                      onPointerMove={onSlotPointerMove}
                      onPointerUp={onSlotPointerEnd}
                      onPointerCancel={(ev) => {
                        // The browser took the touch for scrolling.
                        const press = slotPress.current
                        if (press && ev.pointerId === press.id) {
                          clearHold()
                          press.scroll = true
                        }
                      }}
                      onContextMenu={(ev) => {
                        // A long press on empty space belongs to the slot, never to the browser menu.
                        if (ev.target === ev.currentTarget && (holdTimer.current !== null || longFired.current)) ev.preventDefault()
                      }}
                      onClick={(ev) => createAt(ev, d, lane)}
                    >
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
                            data-entry-id={desktop ? e.id : undefined}
                            data-popover={desktop && pop?.type === 'entry' && pop.id === e.id ? 'open' : undefined}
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
                            onPointerCancel={() => {
                              clearHold()
                              setGesture(null)
                            }}
                            onClick={(ev) => {
                              ev.stopPropagation()
                              if (suppressBlockClick.current) {
                                suppressBlockClick.current = false
                                return
                              }
                              if (desktop) openEntryPop(e.id, ev.currentTarget as HTMLElement)
                              else openEditor({ entryId: e.id })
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
                      {draft && draft.day === d && draft.lane === lane && renderDraft(draft)}
                    </div>
                  )
                })}
                {d === slot.day && (
                  <button
                    ref={cursorRef}
                    type="button"
                    className="cal-cursor"
                    aria-label={slotLabel}
                    aria-describedby="cal-cursor-help"
                    style={{
                      top: Math.max(0, axis.pos(slot.at, d)) * pxPerMin,
                      height: Math.min(TAP_DRAFT_MIN, axis.total - axis.pos(slot.at, d)) * pxPerMin,
                      insetInlineStart: `${(slot.lane / lanes.length) * 100}%`,
                      inlineSize: `${100 / lanes.length}%`,
                    }}
                    onKeyDown={onCursorKey}
                    onClick={() => createSlot(slot.day, slot.at, lanes[slot.lane])}
                  >
                    <Icon name="add" size={16} />
                    <span className="cal-cursor-time">{fmtTime(slot.at, tz, timeFormat)}</span>
                  </button>
                )}
                {d === today && nowMin >= 0 && nowMin <= axis.total && (
                  <span className="cal-now" style={{ top: nowMin * pxPerMin }} aria-hidden="true">
                    <span className="cal-now-label cw-metric">{fmtTime(now, tz, timeFormat)}</span>
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
      <p className="sr-only" id="cal-cursor-help">
        Flechas arriba y abajo cambian la hora, izquierda y derecha cambian de día{split ? ' o de carril' : ''}, Intro crea el registro.
      </p>
      <p className="sr-only" aria-live="assertive">
        {announce}
      </p>
    </div>
  )

  compactRows.sort((a, b) => a.s - b.s)
  const popTarget: PopoverTarget | null =
    pop?.type === 'entry'
      ? { type: 'entry', id: pop.id }
      : pop?.type === 'draft' && draft
        ? { type: 'draft', start: axis.at(draft.day, draft.start), end: axis.at(draft.day, draft.end), kind: draft.lane === 'planned' ? 'planned' : 'logged' }
        : null
  return (
    <>
      {grid}
      {desktop && popTarget && (
        <CalendarPopover
          key={popTarget.type === 'entry' ? `e:${popTarget.id}` : `d:${popSeq}`}
          target={popTarget}
          anchor={popAnchor}
          onClose={closePop}
        />
      )}
      {!compact && compactRows.length > 0 && (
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
