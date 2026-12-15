import { useEffect, type RefObject } from 'react'

/**
 * Value for a form's `data-dirty` attribute, read by Sheet to guard implicit dismissals.
 * Drafts are plain data (strings, numbers, booleans, arrays), so a JSON comparison is exact.
 */
export function dirtyAttr(current: unknown, initial: unknown): 'true' | 'false' {
  return JSON.stringify(current) === JSON.stringify(initial) ? 'false' : 'true'
}

/** Run `onDiscard` when the enclosing sheet's guard discards the draft (`cw-sheet-discard`). */
export function useSheetDiscard(ref: RefObject<HTMLElement>, onDiscard: () => void) {
  useEffect(() => {
    const dialog = ref.current?.closest('dialog')
    if (!dialog) return
    dialog.addEventListener('cw-sheet-discard', onDiscard)
    return () => dialog.removeEventListener('cw-sheet-discard', onDiscard)
  })
}
