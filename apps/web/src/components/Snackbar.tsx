import { useEffect } from 'react'
import { dismissSnack, useApp } from '../lib/store'
import { Icon } from './Icon'

/**
 * Transient message on inverse-surface. Inside the shell it is anchored above
 * the highest bottom element (navigation bar, live dock, FAB) via the shell's
 * --cw-* geometry variables, so it never covers a control.
 */
export function Snackbar() {
  const { snack } = useApp()
  useEffect(() => {
    if (!snack) return
    const t = setTimeout(() => dismissSnack(snack.id), snack.action ? 7000 : 4500)
    return () => clearTimeout(t)
  }, [snack])
  return (
    <div className="snackbar-region" role="status" aria-live="polite">
      {snack && (
        <div className="snackbar" data-tone={snack.tone} key={snack.id}>
          <span className="snackbar-text">{snack.message}</span>
          {snack.action && (
            <button
              type="button"
              className="snackbar-action"
              onClick={() => {
                snack.action?.()
                dismissSnack(snack.id)
              }}
            >
              {snack.actionLabel ?? 'Deshacer'}
            </button>
          )}
          <button type="button" className="snackbar-close" aria-label="Descartar aviso" onClick={() => dismissSnack(snack.id)}>
            <Icon name="close" size={20} />
          </button>
        </div>
      )}
    </div>
  )
}
