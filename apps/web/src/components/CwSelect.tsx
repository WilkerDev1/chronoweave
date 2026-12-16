import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { haptic } from '../lib/haptics'
import { useCompact } from '../features/deck/useMedia'
import { Icon } from './Icon'
import { Sheet } from './Sheet'
import './CwSelect.css'

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests and for CwCombobox)

export interface CwOption<T extends string | number> {
  value: T
  label: string
  /** Decorative emoji, swatch or icon shown before the label. */
  leading?: ReactNode
  subtitle?: string
  disabled?: boolean
}

/** Lowercase, accent-insensitive, single-spaced comparison key. */
export function normalizeText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

type Pickable = { disabled?: boolean }

/** Next enabled index from `from` in `dir` (no wrap); `from` itself is excluded. Returns `from` when none. */
export function stepEnabled(options: readonly Pickable[], from: number, dir: 1 | -1): number {
  for (let i = from + dir; i >= 0 && i < options.length; i += dir) if (!options[i].disabled) return i
  return from
}

export function firstEnabled(options: readonly Pickable[]): number {
  return options.findIndex((o) => !o.disabled)
}

export function lastEnabled(options: readonly Pickable[]): number {
  for (let i = options.length - 1; i >= 0; i--) if (!options[i].disabled) return i
  return -1
}

/**
 * Prefix typeahead over enabled options, accent- and case-insensitive. A repeated single
 * character cycles through matches starting after `active`; a longer query first tries the
 * active option itself so typing more letters refines in place.
 */
export function typeaheadIndex(options: readonly (Pickable & { label: string })[], query: string, active: number): number {
  const q = normalizeText(query)
  if (!q || !options.length) return -1
  const cycling = q.length > 1 && [...q].every((c) => c === q[0])
  const needle = cycling ? q[0] : q
  const start = cycling || q.length === 1 ? active + 1 : Math.max(active, 0)
  for (let k = 0; k < options.length; k++) {
    const i = (((start + k) % options.length) + options.length) % options.length
    const o = options[i]
    if (!o.disabled && normalizeText(o.label).startsWith(needle)) return i
  }
  return -1
}

/** Options whose label or subtitle contains every word of the query (accent-insensitive). */
export function filterOptions<O extends { label: string; subtitle?: string }>(options: readonly O[], query: string): O[] {
  const words = normalizeText(query).split(' ').filter(Boolean)
  if (!words.length) return options.slice()
  return options.filter((o) => {
    const hay = normalizeText(`${o.label} ${o.subtitle ?? ''}`)
    return words.every((w) => hay.includes(w))
  })
}

/** Screen-reader summary of a filtered list. */
export function resultsMessage(n: number): string {
  if (n === 0) return 'Sin resultados'
  return n === 1 ? '1 resultado' : `${n} resultados`
}

/** Index of `value` in `options` using SameValueZero, so '', 0 and special ids stay distinct. */
export function indexOfValue<T>(options: readonly { value: T }[], value: T): number {
  return options.findIndex((o) => o.value === value || (o.value !== o.value && value !== value))
}

export interface Rect {
  top: number
  bottom: number
  left: number
  width: number
}

export interface Placement {
  side: 'below' | 'above'
  top: number
  left: number
  /** Min width: the anchor's width, limited to the space available. */
  minWidth: number
  maxWidth: number
  maxHeight: number
}

export const MENU_GAP = 4
export const VIEWPORT_MARGIN = 8
export const MENU_MAX_HEIGHT = 320

/**
 * Anchored menu geometry: below the anchor with a 4px gap, flipping above when the
 * menu fits better there, never closer than 8px to a viewport edge.
 * `menuWidth`/`menuHeight` are the menu's natural (unconstrained) size.
 */
export function placeMenu(anchor: Rect, menuWidth: number, menuHeight: number, vw: number, vh: number, maxHeight = MENU_MAX_HEIGHT): Placement {
  const m = VIEWPORT_MARGIN
  const maxWidth = Math.max(0, vw - 2 * m)
  const minWidth = Math.min(anchor.width, maxWidth)
  const width = Math.min(Math.max(menuWidth, minWidth), maxWidth)
  const below = Math.max(0, vh - anchor.bottom - MENU_GAP - m)
  const above = Math.max(0, anchor.top - MENU_GAP - m)
  const want = Math.min(menuHeight, maxHeight)
  const side: Placement['side'] = want <= below || below >= above ? 'below' : 'above'
  const room = side === 'below' ? below : above
  const height = Math.min(want, room)
  const left = Math.min(Math.max(anchor.left, m), Math.max(m, vw - m - width))
  const top = side === 'below' ? anchor.bottom + MENU_GAP : anchor.top - MENU_GAP - height
  return { side, top, left, minWidth, maxWidth, maxHeight: Math.min(maxHeight, room) }
}

// ---------------------------------------------------------------------------
// Shared hooks for anchored popups (CwSelect desktop menu, CwCombobox)

/** The open <dialog> that contains `el` (a modal makes everything outside it inert), else body. */
export function portalHostFor(el: Element | null): HTMLElement | null {
  if (typeof document === 'undefined') return null
  return (el?.closest('dialog[open]') as HTMLElement | null) ?? document.body
}

/**
 * Keeps a `position: fixed` popup anchored to `anchorRef` while open: recomputes on
 * scroll (any ancestor), resize, visual-viewport changes and content changes. Corrects
 * for a containing block (e.g. a transformed dialog) by measuring the result.
 */
export function useAnchoredPosition(open: boolean, anchorRef: RefObject<HTMLElement | null>, menuRef: RefObject<HTMLElement | null>, deps: unknown[] = []) {
  const place = useCallback(() => {
    const a = anchorRef.current
    const menu = menuRef.current
    if (!a || !menu) return
    const vv = window.visualViewport
    const vw = document.documentElement.clientWidth || window.innerWidth
    const vh = vv ? vv.height + vv.offsetTop : window.innerHeight
    const r = a.getBoundingClientRect()
    // Measure the natural size first.
    menu.style.maxHeight = ''
    menu.style.minWidth = ''
    menu.style.maxWidth = `${Math.max(0, vw - 2 * VIEWPORT_MARGIN)}px`
    menu.style.left = '0px'
    menu.style.top = '0px'
    const natural = menu.getBoundingClientRect()
    const p = placeMenu({ top: r.top, bottom: r.bottom, left: r.left, width: r.width }, natural.width, menu.scrollHeight, vw, vh)
    menu.style.minWidth = `${p.minWidth}px`
    menu.style.maxWidth = `${p.maxWidth}px`
    menu.style.maxHeight = `${p.maxHeight}px`
    menu.dataset.side = p.side
    menu.style.left = `${p.left}px`
    menu.style.top = `${p.top}px`
    // A containing block (transform/filter on an ancestor) offsets fixed boxes: compensate.
    const got = menu.getBoundingClientRect()
    const dx = got.left - p.left
    const dy = got.top - p.top
    const left = Math.min(Math.max(r.left, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - got.width))
    const top = p.side === 'below' ? p.top : r.top - MENU_GAP - got.height
    menu.style.left = `${left - dx}px`
    menu.style.top = `${top - dy}px`
  }, [anchorRef, menuRef])

  useLayoutEffect(() => {
    if (!open) return
    place()
    let frame = 0
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(place)
    }
    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, place, ...deps])
}

/**
 * While open, consume the enclosing sheet's back request (`cw-sheet-back`: Escape,
 * Android back, backdrop) so the popup closes first and the parent editor stays.
 */
export function useConsumeSheetBack(open: boolean, anchorRef: RefObject<HTMLElement | null>, onBack: () => void) {
  const cb = useRef(onBack)
  cb.current = onBack
  useEffect(() => {
    if (!open) return
    const d = anchorRef.current?.closest('dialog')
    if (!d) return
    const on = (e: Event) => {
      e.preventDefault()
      cb.current()
    }
    d.addEventListener('cw-sheet-back', on)
    return () => d.removeEventListener('cw-sheet-back', on)
  }, [open, anchorRef])
}

/** Pointer presses outside every given element call `onOutside`. */
export function useOutsidePress(open: boolean, refs: RefObject<HTMLElement | null>[], onOutside: () => void) {
  const cb = useRef(onOutside)
  cb.current = onOutside
  useEffect(() => {
    if (!open) return
    const on = (e: PointerEvent) => {
      const t = e.target as Node | null
      if (t && refs.some((r) => r.current?.contains(t))) return
      cb.current()
    }
    document.addEventListener('pointerdown', on, true)
    return () => document.removeEventListener('pointerdown', on, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
}

/** Stable DOM id for an option: list id plus its index in the full option list. */
export const optionDomId = (listId: string, index: number) => `${listId}-o${index}`

// ---------------------------------------------------------------------------
// CwSelect

export interface CwSelectProps<T extends string | number> {
  id: string
  label: string
  value: T
  options: readonly CwOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  /** Adds a labelled filter box before the list (long lists such as time zones). */
  searchable?: boolean
  /** Shown in the trigger when `value` matches no option. */
  placeholder?: string
  /** Submits the value through a hidden input next to the control. */
  name?: string
  /** Root class (e.g. `field` to stack label and trigger). */
  className?: string
  /** Extra class for the 48px trigger button. */
  triggerClassName?: string
  /** Keep the label for assistive tech only (a visible title already names the row). */
  hideLabel?: boolean
  /** Extra description ids for the trigger. */
  describedBy?: string
  /** Runs first on trigger keydown; `preventDefault()` skips the built-in handling. */
  onTriggerKeyDown?: (e: ReactKeyboardEvent<HTMLButtonElement>) => void
  /** `haptic.light()` once per change; off when `onChange` already vibrates. */
  haptics?: boolean
}

type Close = 'confirm' | 'keyboard' | 'pointer'

/**
 * M3 Expressive select. A 48px trigger opens a bottom Sheet below 600px and an anchored
 * menu above. Both expose one labelled listbox driven by `aria-activedescendant`.
 */
export function CwSelect<T extends string | number>({
  id,
  label,
  value,
  options,
  onChange,
  disabled,
  searchable,
  placeholder,
  name,
  className,
  triggerClassName,
  hideLabel,
  describedBy,
  onTriggerKeyDown,
  haptics = true,
}: CwSelectProps<T>) {
  const compact = useCompact()
  const uid = useId().replace(/:/g, '')
  const labelId = `${id}-label`
  const valueId = `${id}-value`
  const listId = `${id}-list-${uid}`
  const searchId = `${id}-search-${uid}`
  const statusId = `${id}-status-${uid}`

  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const [open, setOpen] = useState(false)
  /** Presentation fixed at open time so a resize never swaps it mid-interaction. */
  const [mode, setMode] = useState<'sheet' | 'menu'>('menu')
  const [sheetMounted, setSheetMounted] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(-1)
  const typed = useRef({ text: '', at: 0 })
  const restoreFocus = useRef(false)

  const selectedIndex = indexOfValue(options, value)
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined

  /** Visible rows keep their index in the full list for stable ids. */
  const rows = useMemo(() => {
    const all = options.map((o, index) => ({ ...o, index }))
    return searchable ? filterOptions(all, query) : all
  }, [options, searchable, query])

  const close = useCallback(
    (how: Close) => {
      restoreFocus.current = how !== 'pointer'
      setOpen(false)
      setQuery('')
      typed.current = { text: '', at: 0 }
    },
    [],
  )

  const openMenu = () => {
    if (disabled || open) return
    setMode(compact ? 'sheet' : 'menu')
    if (compact) setSheetMounted(true)
    const start = selectedIndex >= 0 && !options[selectedIndex].disabled ? selectedIndex : firstEnabled(options)
    setActive(start)
    setOpen(true)
  }

  // Keep the active row valid as the filter changes.
  useEffect(() => {
    if (!open) return
    if (rows.some((r) => r.index === active && !r.disabled)) return
    const sel = rows.find((r) => r.index === selectedIndex && !r.disabled)
    setActive(sel ? sel.index : (rows.find((r) => !r.disabled)?.index ?? -1))
  }, [rows, open, active, selectedIndex])

  // Move focus into the popup once it is shown (the sheet's showModal runs first: child effect).
  useEffect(() => {
    if (!open) return
    const target = searchable ? searchRef.current : listRef.current
    target?.focus({ preventScroll: mode === 'menu' })
  }, [open, mode, searchable])

  // Return focus to the trigger after a keyboard confirm/cancel (menu). The sheet restores its opener.
  useEffect(() => {
    if (open || !restoreFocus.current) return
    restoreFocus.current = false
    if (mode === 'menu') triggerRef.current?.focus()
  }, [open, mode])

  // Keep the active option in view and visually distinct from the selection.
  useEffect(() => {
    if (!open || active < 0) return
    const el = document.getElementById(optionDomId(listId, active))
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [open, active, listId])

  useAnchoredPosition(open && mode === 'menu', triggerRef, menuRef, [rows.length])
  useConsumeSheetBack(open && mode === 'menu', triggerRef, () => close('keyboard'))
  useOutsidePress(open && mode === 'menu', [triggerRef, menuRef], () => close('pointer'))

  const choose = (index: number) => {
    const o = options[index]
    if (!o || o.disabled || !open) return
    close('confirm')
    if (index !== selectedIndex) {
      onChange(o.value)
      if (haptics) haptic.light()
      // Native selects fire `input`; Sheet's draft heuristic listens for it.
      triggerRef.current?.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }

  const move = (to: number) => {
    if (to >= 0) setActive(to)
  }

  const visibleIndex = rows.findIndex((r) => r.index === active)

  const onListKey = (e: ReactKeyboardEvent<HTMLElement>) => {
    const fromSearch = e.currentTarget === searchRef.current
    let handled = true
    switch (e.key) {
      case 'ArrowDown':
        if (fromSearch) {
          listRef.current?.focus()
          if (visibleIndex < 0) move(rows[firstEnabled(rows)]?.index ?? -1)
        } else move(rows[stepEnabled(rows, visibleIndex, 1)]?.index ?? -1)
        break
      case 'ArrowUp':
        if (fromSearch) handled = false
        else if (visibleIndex <= firstEnabled(rows) && searchable) searchRef.current?.focus()
        else move(rows[stepEnabled(rows, visibleIndex, -1)]?.index ?? -1)
        break
      case 'Home':
        if (fromSearch) handled = false
        else move(rows[firstEnabled(rows)]?.index ?? -1)
        break
      case 'End':
        if (fromSearch) handled = false
        else move(rows[lastEnabled(rows)]?.index ?? -1)
        break
      case 'PageDown':
        if (fromSearch) handled = false
        else move(rows[Math.min(lastEnabled(rows), stepEnabledBy(rows, visibleIndex, 1, 8))]?.index ?? -1)
        break
      case 'PageUp':
        if (fromSearch) handled = false
        else move(rows[stepEnabledBy(rows, visibleIndex, -1, 8)]?.index ?? -1)
        break
      case 'Enter':
        if (active >= 0) choose(active)
        break
      case ' ':
        if (fromSearch) handled = false
        else if (active >= 0) choose(active)
        break
      case 'Escape':
        close('keyboard')
        break
      case 'Tab':
        // Desktop: Tab leaves the menu from the trigger's place in the order. The sheet is modal.
        if (mode === 'menu') {
          restoreFocus.current = false
          triggerRef.current?.focus()
          setOpen(false)
          setQuery('')
        }
        handled = false
        break
      default:
        handled = false
        if (!fromSearch && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const now = Date.now()
          const t = typed.current
          t.text = now - t.at > 500 ? e.key : t.text + e.key
          t.at = now
          const i = typeaheadIndex(rows, t.text, visibleIndex)
          if (i >= 0) move(rows[i].index)
          handled = true
        }
    }
    if (handled) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const onTriggerKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    onTriggerKeyDown?.(e)
    if (e.defaultPrevented) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      openMenu()
    }
    // Enter and Space open through the native button click.
  }

  const list = (
    <>
      {searchable && (
        <div className="cw-select__search">
          <label htmlFor={searchId} className="sr-only">
            Buscar en {label}
          </label>
          <Icon name="search" size={20} className="cw-select__search-icon" />
          <input
            ref={searchRef}
            id={searchId}
            type="search"
            className="input cw-select__search-input"
            placeholder="Buscar"
            autoComplete="off"
            spellCheck={false}
            value={query}
            aria-controls={listId}
            aria-describedby={statusId}
            data-draft="false"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onListKey}
          />
        </div>
      )}
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        className="cw-select__list"
        aria-labelledby={labelId}
        tabIndex={0}
        aria-activedescendant={active >= 0 && rows.some((r) => r.index === active) ? optionDomId(listId, active) : undefined}
        onKeyDown={onListKey}
      >
        {rows.map((o) => {
          const isSelected = o.index === selectedIndex
          return (
            <div
              key={o.index}
              id={optionDomId(listId, o.index)}
              role="option"
              className="cw-select__option"
              aria-selected={isSelected}
              aria-disabled={o.disabled || undefined}
              data-active={o.index === active || undefined}
              onPointerMove={() => !o.disabled && o.index !== active && setActive(o.index)}
              onClick={() => choose(o.index)}
            >
              {o.leading != null && (
                <span className="cw-select__leading" aria-hidden="true">
                  {o.leading}
                </span>
              )}
              <span className="cw-select__text">
                <span className="cw-select__label">{o.label}</span>
                {o.subtitle && <span className="cw-select__subtitle">{o.subtitle}</span>}
              </span>
              <span className="cw-select__check" aria-hidden="true">
                {isSelected && <Icon name="check" size={20} />}
              </span>
            </div>
          )
        })}
        {!rows.length && (
          <p className="cw-select__empty" aria-hidden="true">
            Sin resultados
          </p>
        )}
      </div>
      {searchable && (
        <span id={statusId} role="status" className="sr-only">
          {open ? resultsMessage(rows.length) : ''}
        </span>
      )}
    </>
  )

  const host = open && mode === 'menu' ? portalHostFor(triggerRef.current) : null

  return (
    <div className={`cw-select${className ? ' ' + className : ''}`}>
      <span id={labelId} className={hideLabel ? 'sr-only' : 'field-label'}>
        {label}
      </span>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        className={`input cw-select__trigger${triggerClassName ? ' ' + triggerClassName : ''}`}
        aria-haspopup={compact ? 'dialog' : 'listbox'}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-labelledby={`${labelId} ${valueId}`}
        aria-describedby={describedBy}
        disabled={disabled}
        data-placeholder={selected ? undefined : 'true'}
        onClick={() => (open ? close('pointer') : openMenu())}
        onKeyDown={onTriggerKey}
      >
        {selected?.leading != null && (
          <span className="cw-select__leading" aria-hidden="true">
            {selected.leading}
          </span>
        )}
        <span id={valueId} className="cw-select__value">
          {selected ? selected.label : (placeholder ?? '')}
        </span>
        <Icon name="expand_more" size={20} className="cw-select__chevron" />
      </button>
      {name !== undefined && <input type="hidden" name={name} value={String(value)} disabled={disabled} />}
      {host &&
        createPortal(
          <div ref={menuRef} className="cw-select__menu" data-searchable={searchable || undefined}>
            {list}
          </div>,
          host,
        )}
      {sheetMounted && (
        <Sheet open={open && mode === 'sheet'} onClose={() => open && mode === 'sheet' && close('keyboard')} title={label} className="cw-select-sheet">
          {mode === 'sheet' && list}
        </Sheet>
      )}
    </div>
  )
}

/** Up to `n` enabled steps in `dir` from `from` (PageUp/PageDown). */
function stepEnabledBy(options: readonly Pickable[], from: number, dir: 1 | -1, n: number): number {
  let i = from
  for (let k = 0; k < n; k++) {
    const next = stepEnabled(options, i, dir)
    if (next === i) break
    i = next
  }
  return i < 0 ? firstEnabled(options) : i
}
