import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { normalizeText, optionDomId, portalHostFor, useAnchoredPosition, useConsumeSheetBack, useOutsidePress } from './CwSelect'
import './CwCombobox.css'

/**
 * Suggestions that still help: those containing the typed text (accent-insensitive),
 * without duplicates and without the exact current text.
 */
export function comboSuggestions(suggestions: readonly string[], text: string, max = 8): string[] {
  const q = normalizeText(text)
  const seen = new Set<string>()
  const out: string[] = []
  for (const s of suggestions) {
    const k = normalizeText(s)
    if (!k || seen.has(k)) continue
    seen.add(k)
    if (q && (k === q || !k.includes(q))) continue
    out.push(s)
    if (out.length >= max) break
  }
  return out
}

export interface CwComboboxProps {
  id?: string
  value: string
  onChange: (value: string) => void
  suggestions: readonly string[]
  placeholder?: string
  /** Class for the text field (defaults to `input`). */
  className?: string
  /** Accessible name when no wrapping <label> names the field. */
  ariaLabel?: string
  autoFocus?: boolean
  disabled?: boolean
  /** Visible heading of the suggestion list for assistive tech. */
  listLabel?: string
}

/**
 * Editable combobox: free text with an anchored suggestion list (replaces the native datalist).
 * ArrowDown/ArrowUp move through suggestions, Enter takes the active one (otherwise
 * Enter keeps its usual meaning, e.g. submitting the form), Escape closes the list first.
 */
export function CwCombobox({ id, value, onChange, suggestions, placeholder, className = 'input', ariaLabel, autoFocus, disabled, listLabel = 'Sugerencias' }: CwComboboxProps) {
  const uid = useId().replace(/:/g, '')
  const inputId = id ?? `cw-combo-${uid}`
  const listId = `${inputId}-list`
  const inputRef = useRef<HTMLInputElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  /** Suppress reopening right after a pick until the person types again. */
  const picked = useRef(false)

  const items = useMemo(() => comboSuggestions(suggestions, value), [suggestions, value])
  const shown = open && items.length > 0 && !disabled

  useEffect(() => {
    setActive((a) => (a >= items.length ? -1 : a))
  }, [items.length])

  // New suggestions arriving while focused open the list (like a datalist).
  useEffect(() => {
    if (picked.current || document.activeElement !== inputRef.current) return
    if (items.length) setOpen(true)
  }, [items])

  const close = () => {
    setOpen(false)
    setActive(-1)
  }

  useAnchoredPosition(shown, inputRef, menuRef, [items.length])
  useConsumeSheetBack(shown, inputRef, close)
  useOutsidePress(shown, [inputRef, menuRef], close)

  useEffect(() => {
    if (!shown || active < 0) return
    document.getElementById(optionDomId(listId, active))?.scrollIntoView?.({ block: 'nearest' })
  }, [shown, active, listId])

  const pick = (i: number) => {
    const s = items[i]
    if (s === undefined) return
    picked.current = true
    onChange(s)
    close()
    inputRef.current?.focus()
  }

  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return
    let handled = true
    switch (e.key) {
      case 'ArrowDown':
        if (!shown) {
          picked.current = false
          setOpen(true)
          setActive(items.length ? 0 : -1)
        } else setActive((a) => Math.min(items.length - 1, a + 1))
        if (!items.length) handled = false
        break
      case 'ArrowUp':
        if (!shown) handled = false
        else setActive((a) => (a <= 0 ? -1 : a - 1))
        break
      case 'Enter':
        if (shown && active >= 0) pick(active)
        else {
          handled = false
          close()
        }
        break
      case 'Escape':
        if (shown) close()
        else handled = false
        break
      case 'Tab':
        close()
        handled = false
        break
      default:
        handled = false
    }
    if (handled) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const host = shown ? portalHostFor(inputRef.current) : null

  return (
    <>
      <input
        ref={inputRef}
        id={inputId}
        className={className}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        autoFocus={autoFocus}
        disabled={disabled}
        role="combobox"
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={shown ? listId : undefined}
        aria-activedescendant={shown && active >= 0 ? optionDomId(listId, active) : undefined}
        onChange={(e) => {
          picked.current = false
          onChange(e.target.value)
          setOpen(true)
          setActive(-1)
        }}
        onKeyDown={onKey}
        onBlur={(e) => {
          if (menuRef.current?.contains(e.relatedTarget as Node | null)) return
          close()
        }}
      />
      {host &&
        createPortal(
          <div ref={menuRef} className="cw-select__menu cw-combobox__menu">
            <div id={listId} role="listbox" aria-label={listLabel} className="cw-select__list">
              {items.map((s, i) => (
                <div
                  key={s}
                  id={optionDomId(listId, i)}
                  role="option"
                  className="cw-select__option cw-combobox__option"
                  aria-selected={i === active}
                  data-active={i === active || undefined}
                  // Keep focus (and the caret) in the field.
                  onPointerDown={(e) => e.preventDefault()}
                  onPointerMove={() => i !== active && setActive(i)}
                  onClick={() => pick(i)}
                >
                  <span className="cw-select__text">
                    <span className="cw-select__label">{s}</span>
                  </span>
                </div>
              ))}
            </div>
          </div>,
          host,
        )}
    </>
  )
}
