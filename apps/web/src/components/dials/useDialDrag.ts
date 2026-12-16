import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { haptic } from '../../lib/haptics'
import { angleAt, beginAccumulator, clientToSvg, snapValue, stepAccumulator, tapTarget, type Accumulator } from './dialMath'

export interface HandleModel {
  /** Current value in dial units (minutes or seconds). */
  value: number
  min: number
  max: number
  /** Writes a value; the closure captures everything needed at drag start. */
  write: (value: number) => void
}

export interface DialDragOptions {
  svgRef: RefObject<SVGSVGElement | null>
  /** Side of the square SVG in user units (viewBox = 0 0 side side). */
  side: number
  perTurn: number
  step: number
  read: (id: string) => HandleModel | null
  /**
   * Haptic detents in dial units. Crossing a `major` multiple plays `light`, a
   * `minor` one plays `tick` (major wins when both are crossed by one move).
   * Without detents every snapped change ticks.
   */
  detents?: { minor: number; major: number }
  /** Called once when a pointer gesture finishes (not on cancel). */
  onSettle?: (id: string) => void
  onGrab?: (id: string) => void
}

interface DragState {
  id: string
  pointerId: number
  el: Element
  model: HandleModel
  /** Value before the gesture; Escape / pointercancel restore it. */
  origin: number
  /** Value the gesture started from (after a track tap); kept exact until moved. */
  base: number
  /** Last value written, to skip redundant updates. */
  last: number
  acc: Accumulator
}

/** Minimum gap between drag pulses (ms): crisp, never a buzz. */
export const DRAG_PULSE_MS = 45

/** Which detent (if any) a move from `a` to `b` crosses; major wins. Pure, exported for tests. */
export function crossedDetent(a: number, b: number, detents?: { minor: number; major: number }): 'major' | 'minor' | null {
  if (a === b) return null
  if (!detents) return 'minor'
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  // A multiple m crossed or landed on: lo < m ≤ hi when increasing, lo ≤ m < hi when decreasing.
  const crosses = (step: number) => {
    if (!(step > 0)) return false
    const first = b > a ? Math.floor(lo / step) * step + step : Math.ceil(hi / step) * step - step
    return b > a ? first <= hi : first >= lo
  }
  if (crosses(detents.major)) return 'major'
  if (crosses(detents.minor)) return 'minor'
  return null
}

/**
 * Pointer-captured circular drag with continuous unwrap. Values update the
 * parent draft live; Escape and pointercancel restore the original value.
 * Haptics: `drag` when the gesture starts, `light` on each major detent, `tick` on minor detents,
 * at most one pulse every 45 ms.
 */
export function useDialDrag(opts: DialDragOptions) {
  const ref = useRef(opts)
  ref.current = opts
  const drag = useRef<DragState | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const lastPulse = useRef(Number.NEGATIVE_INFINITY)

  const pulse = (kind: 'major' | 'minor' | 'grab') => {
    const t = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (kind !== 'grab' && t - lastPulse.current < DRAG_PULSE_MS) return
    lastPulse.current = t
    if (kind === 'grab') haptic.drag()
    else if (kind === 'minor') haptic.tick()
    else haptic.light()
  }

  const angleOf = (e: { clientX: number; clientY: number }) => {
    const { svgRef, side } = ref.current
    const p = clientToSvg(svgRef.current, e.clientX, e.clientY)
    return p ? angleAt(p.x, p.y, side / 2, side / 2) : null
  }

  const end = useCallback((restore: boolean) => {
    const d = drag.current
    if (!d) return
    drag.current = null
    if (restore) d.model.write(d.origin)
    try {
      if (d.el.hasPointerCapture(d.pointerId)) d.el.releasePointerCapture(d.pointerId)
    } catch {
      /* element may be gone */
    }
    setDragging(null)
    if (!restore) ref.current.onSettle?.(d.id)
  }, [])

  const start = (e: ReactPointerEvent<Element>, id: string, fromTrack: boolean) => {
    if (e.button !== 0 || drag.current) return
    const model = ref.current.read(id)
    const angle = angleOf(e)
    if (!model || angle == null) return
    e.preventDefault()
    let base = model.value
    if (fromTrack) {
      const { perTurn, step } = ref.current
      base = tapTarget(model.value, angle, perTurn, step, model.min, model.max)
      if (base !== model.value) model.write(base)
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* synthetic events */
    }
    // preventDefault suppresses compatibility mouse events, so focus explicitly.
    if (!fromTrack && e.currentTarget instanceof HTMLElement) e.currentTarget.focus({ preventScroll: true })
    drag.current = { id, pointerId: e.pointerId, el: e.currentTarget, model, origin: model.value, base, last: base, acc: beginAccumulator(base, angle) }
    ref.current.onGrab?.(id)
    pulse('grab')
    setDragging(id)
  }

  const move = (e: ReactPointerEvent<Element>) => {
    const d = drag.current
    if (!d || e.pointerId !== d.pointerId) return
    const angle = angleOf(e)
    if (angle == null) return
    const { perTurn, step } = ref.current
    d.acc = stepAccumulator(d.acc, angle, perTurn, d.model.min, d.model.max)
    const next = snapValue(d.acc.raw, d.base, step, d.model.min, d.model.max)
    if (next !== d.last) {
      const kind = crossedDetent(d.last, next, ref.current.detents)
      if (kind) pulse(kind)
      d.last = next
      d.model.write(next)
    }
  }

  const handlers = (id: string, fromTrack: boolean) => ({
    onPointerDown: (e: ReactPointerEvent<Element>) => start(e, id, fromTrack),
    onPointerMove: move,
    onPointerUp: (e: ReactPointerEvent<Element>) => {
      if (drag.current?.pointerId === e.pointerId) end(false)
    },
    onPointerCancel: (e: ReactPointerEvent<Element>) => {
      if (drag.current?.pointerId === e.pointerId) end(true)
    },
    onLostPointerCapture: (e: ReactPointerEvent<Element>) => {
      if (drag.current?.pointerId === e.pointerId) end(false)
    },
  })

  // Escape during a drag restores the original value without closing the sheet.
  useEffect(() => {
    if (!dragging) return
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopPropagation()
      end(true)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [dragging, end])

  return {
    dragging,
    handle: (id: string) => handlers(id, false),
    track: (id: string) => handlers(id, true),
  }
}

/** Measures the rendered square so geometry uses real CSS pixels. */
export function useDialSide(fallback = 300) {
  const [side, setSide] = useState(fallback)
  const observer = useRef<ResizeObserver | null>(null)
  // Callback ref: the stage mounts and unmounts when switching Visual / Manual.
  const ref = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect()
    observer.current = null
    if (!el) return
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width)
      if (w > 0) setSide(w)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    observer.current = new ResizeObserver(measure)
    observer.current.observe(el)
  }, [])
  useEffect(() => () => observer.current?.disconnect(), [])
  return { ref, side }
}

/**
 * Keyboard session for a slider: Escape restores the value present when the
 * handle received focus, and only swallows Escape when something changed so the
 * surrounding sheet can still be dismissed.
 */
export function useKeyboardSession<T>(current: T, restore: (v: T) => void, onIdle: () => void, same: (a: T, b: T) => boolean) {
  const origin = useRef<T | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cur = useRef(current)
  cur.current = current
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
  }, [])
  return {
    onFocus: () => {
      origin.current = cur.current
    },
    onBlur: () => {
      origin.current = null
    },
    /** Returns true when the key was consumed as a restore. */
    escape: (ev: { key: string; preventDefault(): void; stopPropagation(): void }) => {
      if (ev.key !== 'Escape' || origin.current == null || same(origin.current, cur.current)) return false
      ev.preventDefault()
      ev.stopPropagation()
      restore(origin.current)
      return true
    },
    /** Debounced announcement after keyboard changes. */
    touched: () => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(onIdle, 700)
    },
  }
}
