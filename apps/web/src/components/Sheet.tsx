import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { Icon } from './Icon'

interface Props {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
  className?: string
  labelledBy?: string
}

/** Fraction of the sheet's height a downward drag must travel to dismiss it. */
const DISMISS_FRACTION = 0.25

/**
 * Native <dialog class="cw-sheet"> opened with showModal(); restores focus to the opener.
 * Phones get an edge-to-edge bottom sheet whose top handle can be dragged down to
 * dismiss. A drag never discards typed input: once a field inside the sheet has
 * changed, the sheet springs back and asks for an explicit Cancelar or ×.
 * Content may also opt out with `data-dirty="true"` or by cancelling the
 * `cw-sheet-dismiss` event dispatched on the dialog.
 */
export function Sheet({ open, onClose, title, children, footer, wide, className, labelledBy }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const opener = useRef<Element | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const edited = useRef(false)
  const drag = useRef<{ id: number; startY: number; dy: number; height: number } | null>(null)
  const headingId = useId()
  const [guard, setGuard] = useState(false)

  useEffect(() => {
    if (!guard) return
    const t = setTimeout(() => setGuard(false), 5000)
    return () => clearTimeout(t)
  }, [guard])

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      opener.current = document.activeElement
      edited.current = false
      setGuard(false)
      d.style.removeProperty('transform')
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
      edited.current = true
    }
    d.addEventListener('close', handleClose)
    d.addEventListener('input', markEdited)
    return () => {
      d.removeEventListener('close', handleClose)
      d.removeEventListener('input', markEdited)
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

  const settle = (d: HTMLDialogElement) => {
    d.removeAttribute('data-dragging')
    d.style.removeProperty('transform')
  }

  const dismissable = (d: HTMLDialogElement) => {
    if (edited.current || d.querySelector('[data-dirty="true"]')) return false
    return d.dispatchEvent(new Event('cw-sheet-dismiss', { cancelable: true }))
  }

  const onHandleDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = ref.current
    if (!d || (e.pointerType === 'mouse' && e.button !== 0)) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { id: e.pointerId, startY: e.clientY, dy: 0, height: d.getBoundingClientRect().height }
    d.setAttribute('data-dragging', 'true')
  }

  const onHandleMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = ref.current
    const g = drag.current
    if (!d || !g || g.id !== e.pointerId) return
    g.dy = Math.max(0, e.clientY - g.startY)
    d.style.transform = `translateY(${g.dy}px)`
  }

  const onHandleUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = ref.current
    const g = drag.current
    if (!d || !g || g.id !== e.pointerId) return
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    const far = g.dy >= g.height * DISMISS_FRACTION
    if (far && dismissable(d)) {
      d.removeAttribute('data-dragging')
      d.close()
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
        if (e.target === ref.current) ref.current?.close()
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
          <header className="sheet-head">
            <h2 id={headingId}>{title}</h2>
            <button type="button" className="icon-btn" onClick={() => ref.current?.close()} aria-label="Cerrar">
              <Icon name="close" />
            </button>
          </header>
          {guard && (
            <p className="sheet-guard" role="status">
              <Icon name="edit_note" size={18} />
              <span>Tienes cambios sin guardar. Usa Cancelar o Cerrar para descartarlos.</span>
            </p>
          )}
          <div className="sheet-body">{children}</div>
          {footer && <footer className="sheet-foot">{footer}</footer>}
        </div>
      )}
    </dialog>
  )
}
