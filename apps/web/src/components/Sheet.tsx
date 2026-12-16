import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { haptic } from '../lib/haptics'
import { Icon } from './Icon'
import './MenusPolish.css'

interface Props {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
  className?: string
  labelledBy?: string
  /**
   * Content draws its own first row (e.g. the Express composer: × · field · Iniciar).
   * The title stays as the dialog's accessible name but is visually hidden, and the
   * header's × is omitted.
   */
  hideHead?: boolean
}

/** Fraction of the sheet's height a downward drag must travel to dismiss it. */
const DISMISS_FRACTION = 0.25
/** Upward travel (px) that settles a sheet on its expanded detent. */
const EXPAND_PX = 64
/** Release speed (px/ms) that counts as a fling regardless of distance. */
const FLING = 0.8

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * Content may consume a back request (Escape / Android back / backdrop) before the
 * sheet treats it as a dismissal, e.g. to close an open suggestion list first.
 * Returns true when something inside cancelled `cw-sheet-back`.
 */
function consumedByContent(d: HTMLDialogElement): boolean {
  return !d.dispatchEvent(new Event('cw-sheet-back', { cancelable: true }))
}

/** Whether the sheet holds an unsaved draft. Declared state wins over the input heuristic. */
function isDirty(d: HTMLDialogElement): boolean {
  const declared = d.querySelectorAll('[data-dirty]')
  if (declared.length) return Array.from(declared).some((el) => el.getAttribute('data-dirty') === 'true')
  return d.dataset.edited === 'true'
}

function dismissable(d: HTMLDialogElement): boolean {
  if (isDirty(d)) return false
  return d.dispatchEvent(new Event('cw-sheet-dismiss', { cancelable: true }))
}

/**
 * Native <dialog class="cw-sheet"> opened with showModal(); restores focus to the opener.
 * Phones get an edge-to-edge bottom sheet whose top handle can be dragged down to
 * dismiss.
 *
 * Implicit dismissals (drag, backdrop press, Escape / the platform back gesture) never
 * discard a draft. Stateful forms declare `data-dirty="true" | "false"` comparing the
 * draft with its initial value; when no element declares it, any `input` event counts.
 * A dirty sheet stays open and shows a guard with “Seguir editando” and “Descartar”.
 * The × button and the forms' own Cancelar remain explicit discards.
 * Content may also veto by cancelling the `cw-sheet-dismiss` event; `cw-sheet-discard`
 * fires on the dialog right before a guarded discard closes it. Before any of that,
 * `cw-sheet-back` (cancelable) lets content consume a back request silently, e.g. an
 * open suggestion list closes first and the sheet stays.
 *
 * Content asks to leave with `cw-sheet-request-close` (same guard); `cw-sheet-keep` tells
 * it that the person chose «Seguir editando».
 *
 * The handle drags 1:1: down toward dismissal, up toward an expanded detent (the
 * sheet's max height). Release settles from the visible position, honouring flings;
 * reaching a detent plays `haptic.light()`. Reduced motion snaps instantly.
 */
export function Sheet({ open, onClose, title, children, footer, wide, className, labelledBy, hideHead }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const opener = useRef<Element | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const drag = useRef<{ id: number; startY: number; dy: number; height: number; max: number; lastY: number; lastT: number; v: number } | null>(null)
  const requestDismissRef = useRef<() => void>(() => undefined)
  const headingId = useId()
  const [guard, setGuard] = useState(false)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      opener.current = document.activeElement
      delete d.dataset.edited
      delete d.dataset.expanded
      setGuard(false)
      d.style.removeProperty('transform')
      d.style.removeProperty('min-block-size')
      try {
        d.showModal()
      } catch {
        d.setAttribute('open', '')
      }
    } else if (!open && d.open) {
      d.close()
    }
  }, [open])

  useEffect(() => {
    const d = ref.current
    if (!d) return
    const handleClose = () => {
      d.style.removeProperty('transform')
      const o = opener.current as HTMLElement | null
      if (o && typeof o.focus === 'function' && document.contains(o)) o.focus()
      onCloseRef.current()
    }
    // Filters and searches are not drafts; everything else typed inside is.
    const markEdited = (e: Event) => {
      const t = e.target as HTMLElement | null
      if (t?.closest('input[type="search"], [data-draft="false"]')) return
      d.dataset.edited = 'true'
    }
    // Escape and the Android back gesture arrive as a close request. Blocking Escape at
    // keydown keeps Chromium from escalating a repeated Escape (which grants no user
    // activation) to an uncancelable `cancel`. Listening on document runs after React's
    // root handlers, so a control that consumed Escape (dial restore, popover) wins.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      // Only the innermost sheet that holds focus answers (a picker sheet may be nested in DOM).
      if (!d.open || (e.target as Element | null)?.closest?.('dialog') !== d) return
      if (consumedByContent(d)) {
        e.preventDefault()
        return
      }
      if (dismissable(d)) return
      e.preventDefault()
      setGuard(true)
    }
    const onCancel = (e: Event) => {
      if (consumedByContent(d)) {
        if (e.cancelable) e.preventDefault()
        return
      }
      if (dismissable(d)) return
      setGuard(true)
      // An uncancelable request (repeated back gesture) closes regardless; the guard was shown.
      if (e.cancelable) e.preventDefault()
    }
    // Content that wants to leave (a link to another screen) asks here: a clean sheet
    // closes, a dirty one shows the guard first.
    const onRequest = () => requestDismissRef.current()
    d.addEventListener('cw-sheet-request-close', onRequest)
    d.addEventListener('close', handleClose)
    d.addEventListener('input', markEdited)
    document.addEventListener('keydown', onKey)
    d.addEventListener('cancel', onCancel)
    return () => {
      d.removeEventListener('cw-sheet-request-close', onRequest)
      d.removeEventListener('close', handleClose)
      d.removeEventListener('input', markEdited)
      document.removeEventListener('keydown', onKey)
      d.removeEventListener('cancel', onCancel)
    }
  }, [])

  // Keep the sheet inside the visual viewport while the on-screen keyboard is up.
  useEffect(() => {
    const d = ref.current
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!open || !d || !vv) return
    const fit = () => {
      d.style.setProperty('--sheet-viewport', `${Math.round(vv.height)}px`)
      // Space the keyboard covers at the bottom of the layout viewport.
      d.style.setProperty('--sheet-keyboard', `${Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))}px`)
    }
    fit()
    vv.addEventListener('resize', fit)
    vv.addEventListener('scroll', fit)
    return () => {
      vv.removeEventListener('resize', fit)
      vv.removeEventListener('scroll', fit)
      d.style.removeProperty('--sheet-viewport')
      d.style.removeProperty('--sheet-keyboard')
    }
  }, [open])

  /** Settle on the current detent from wherever the finger left it (CSS eases from the visible value). */
  const settle = (d: HTMLDialogElement) => {
    if (reducedMotion()) d.setAttribute('data-snap', 'instant')
    d.removeAttribute('data-dragging')
    d.style.removeProperty('transform')
    d.style.removeProperty('min-block-size')
    if (reducedMotion()) requestAnimationFrame(() => d.removeAttribute('data-snap'))
  }

  /** Explicit discard from the guard: let forms drop persisted drafts, then close. */
  const discard = () => {
    const d = ref.current
    if (!d) return
    d.dispatchEvent(new Event('cw-sheet-discard'))
    setGuard(false)
    d.close()
  }

  /** Backdrop press: close a clean sheet, guard a dirty one. */
  const requestDismiss = () => {
    const d = ref.current
    if (!d) return
    if (consumedByContent(d)) return
    if (dismissable(d)) d.close()
    else setGuard(true)
  }
  requestDismissRef.current = requestDismiss

  const onHandleDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = ref.current
    if (!d || (e.pointerType === 'mouse' && e.button !== 0)) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const height = d.getBoundingClientRect().height
    // The expanded detent is the sheet's own max-block-size (90 % of the visual viewport).
    const max = parseFloat(getComputedStyle(d).maxBlockSize) || height
    drag.current = { id: e.pointerId, startY: e.clientY, dy: 0, height, max, lastY: e.clientY, lastT: e.timeStamp, v: 0 }
    d.setAttribute('data-dragging', 'true')
  }

  const onHandleMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = ref.current
    const g = drag.current
    if (!d || !g || g.id !== e.pointerId) return
    const dt = e.timeStamp - g.lastT
    if (dt > 0) g.v = (e.clientY - g.lastY) / dt
    g.lastY = e.clientY
    g.lastT = e.timeStamp
    g.dy = e.clientY - g.startY
    if (g.dy >= 0) {
      // 1:1 under the finger toward dismissal.
      d.style.removeProperty('min-block-size')
      d.style.transform = `translateY(${g.dy}px)`
    } else {
      // Upward: grow 1:1 until the expanded detent, then stop (no overscroll bounce).
      d.style.removeProperty('transform')
      d.style.minBlockSize = `${Math.min(g.max, g.height - g.dy)}px`
    }
  }

  const onHandleUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = ref.current
    const g = drag.current
    if (!d || !g || g.id !== e.pointerId) return
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    const expanded = d.dataset.expanded === 'true'
    const flingDown = g.v > FLING && g.dy > 16
    const flingUp = g.v < -FLING && g.dy < -16
    // Expanded sheets first fall back to their resting detent.
    if (expanded && (g.dy >= EXPAND_PX || flingDown)) {
      delete d.dataset.expanded
      settle(d)
      haptic.light()
      return
    }
    const far = g.dy >= g.height * DISMISS_FRACTION || flingDown
    if (far && dismissable(d)) {
      d.removeAttribute('data-dragging')
      d.close()
      return
    }
    if (!expanded && (g.dy <= -EXPAND_PX || flingUp) && g.max > g.height + 8) {
      d.dataset.expanded = 'true'
      settle(d)
      haptic.light()
      return
    }
    settle(d)
    if (far) setGuard(true)
  }

  const onHandleCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = ref.current
    if (!d || drag.current?.id !== e.pointerId) return
    drag.current = null
    settle(d)
  }

  return (
    <dialog
      ref={ref}
      className={`cw-sheet${wide ? ' cw-sheet--wide' : ''}${className ? ' ' + className : ''}`}
      aria-labelledby={labelledBy ?? headingId}
      onClick={(e) => {
        if (e.target === ref.current) requestDismiss()
      }}
    >
      {open && (
        <div className="sheet-inner">
          <div
            className="sheet-handle"
            aria-hidden="true"
            onPointerDown={onHandleDown}
            onPointerMove={onHandleMove}
            onPointerUp={onHandleUp}
            onPointerCancel={onHandleCancel}
          >
            <span className="sheet-handle-bar" />
          </div>
          {hideHead ? (
            <h2 id={headingId} className="sr-only">
              {title}
            </h2>
          ) : (
            <header className="sheet-head">
              <h2 id={headingId}>{title}</h2>
              <button type="button" className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar">
                <Icon name="close" />
              </button>
            </header>
          )}
          {guard && (
            <div className="sheet-guard" role="alert">
              <Icon name="edit_note" size={18} />
              <span className="sheet-guard-text">Tienes cambios sin guardar.</span>
              <span className="sheet-guard-actions">
                <button type="button" className="text-btn" onClick={() => (setGuard(false), ref.current?.dispatchEvent(new Event('cw-sheet-keep')))}>
                  Seguir editando
                </button>
                <button type="button" className="text-btn text-btn--danger" onClick={discard}>
                  <Icon name="delete" size={18} /> Descartar cambios
                </button>
              </span>
            </div>
          )}
          <div className="sheet-body">{children}</div>
          {footer && <footer className="sheet-foot">{footer}</footer>}
        </div>
      )}
    </dialog>
  )
}
