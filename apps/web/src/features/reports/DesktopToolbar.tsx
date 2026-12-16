import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { haptic } from '../../lib/haptics'
import { Icon } from '../../components/Icon'

export interface FilterOption {
  id: string
  label: string
  mark?: ReactNode
}

/**
 * «Proyecto» / «Etiqueta» in the wide toolbar: a disclosure button and an anchored,
 * non-modal panel of checkboxes that apply at once. Escape or a click outside closes it
 * and returns focus to the button. With many options a search field narrows the list.
 */
export function FilterMenu({
  label,
  icon,
  options,
  selected,
  onChange,
  emptyText,
}: {
  label: string
  icon: string
  options: FilterOption[]
  selected: string[]
  onChange: (ids: string[]) => void
  emptyText: string
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      setOpen(false)
      btnRef.current?.focus()
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    requestAnimationFrame(() => ref.current?.querySelector<HTMLInputElement>('.rd-filter-panel input')?.focus())
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (!open) setQ('')
  }, [open])

  const names = selected.map((id) => options.find((o) => o.id === id)?.label).filter(Boolean) as string[]
  const summary = !selected.length ? label : selected.length === 1 && names[0] ? names[0] : `${label} · ${selected.length}`
  const needle = q.trim().toLocaleLowerCase('es')
  const visible = needle ? options.filter((o) => o.label.toLocaleLowerCase('es').includes(needle)) : options
  const toggle = (id: string) => {
    haptic.light()
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id])
  }

  return (
    <div className="rd-filter" ref={ref}>
      <button
        ref={btnRef}
        type="button"
        className="report-pill rd-filter-btn"
        data-active={selected.length ? 'true' : undefined}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={selected.length ? `${label}: ${names.join(', ') || selected.length}` : `${label}: todos`}
        title={names.join(', ') || undefined}
        onClick={() => (setOpen((o) => !o), haptic.light())}
      >
        <Icon name={icon} size={20} />
        <span className="rd-filter-text">{summary}</span>
        <Icon name="arrow_drop_down" size={20} />
      </button>
      {open && (
        <div id={panelId} className="menu rd-filter-panel" role="group" aria-label={`Filtrar por ${label.toLowerCase()}`}>
          {options.length > 8 && (
            <label className="rd-filter-search">
              <Icon name="search" size={20} />
              <span className="sr-only">Buscar {label.toLowerCase()}</span>
              <input className="input" type="search" value={q} placeholder="Buscar" onChange={(e) => setQ(e.target.value)} />
            </label>
          )}
          {!options.length && <p className="muted rd-filter-empty">{emptyText}</p>}
          {options.length > 0 && !visible.length && <p className="muted rd-filter-empty">Sin coincidencias</p>}
          <div className="rd-filter-list">
            {visible.map((o) => (
              <label key={o.id} className="rd-filter-option">
                <input type="checkbox" checked={selected.includes(o.id)} onChange={() => toggle(o.id)} />
                {o.mark}
                <span className="rd-filter-name">{o.label}</span>
              </label>
            ))}
          </div>
          {selected.length > 0 && (
            <button type="button" className="cw-button btn-outline rd-filter-clear" onClick={() => (onChange([]), haptic.light())}>
              <Icon name="filter_alt_off" size={20} /> Quitar filtro
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** Live «Descripción» search: case-insensitive substring, Escape clears it. */
export function DescriptionSearch({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="rd-search">
      <Icon name="search" size={20} className="rd-search-icon" />
      <span className="sr-only">Filtrar por descripción</span>
      <input
        className="input"
        type="search"
        value={value}
        placeholder="Descripción"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault()
            e.stopPropagation()
            onChange('')
          }
        }}
      />
    </label>
  )
}
