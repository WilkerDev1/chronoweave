import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { haptic } from '../lib/haptics'
import { ActivityMark, isSingleEmoji } from './ActivityMark'
import { Icon } from './Icon'
import './MenusPolish.css'

export interface EmojiChoice {
  emoji: string
  label: string
}

export interface EmojiGroup {
  id: string
  label: string
  items: EmojiChoice[]
}

/** Six groups of six. Rendered from the system emoji font: no downloads, no remote catalog. */
export const EMOJI_GROUPS: EmojiGroup[] = [
  {
    id: 'trabajo',
    label: 'Trabajo',
    items: [
      { emoji: '💼', label: 'Maletín' },
      { emoji: '📊', label: 'Gráfico de barras' },
      { emoji: '📈', label: 'Tendencia' },
      { emoji: '📅', label: 'Calendario' },
      { emoji: '✉️', label: 'Correo' },
      { emoji: '📞', label: 'Llamada' },
    ],
  },
  {
    id: 'codigo',
    label: 'Código',
    items: [
      { emoji: '💻', label: 'Portátil' },
      { emoji: '🖥️', label: 'Monitor' },
      { emoji: '⌨️', label: 'Teclado' },
      { emoji: '🐛', label: 'Error' },
      { emoji: '🚀', label: 'Lanzamiento' },
      { emoji: '🧪', label: 'Pruebas' },
    ],
  },
  {
    id: 'arte',
    label: 'Arte',
    items: [
      { emoji: '🎨', label: 'Paleta de pintor' },
      { emoji: '✏️', label: 'Lápiz' },
      { emoji: '📷', label: 'Cámara' },
      { emoji: '🎬', label: 'Vídeo' },
      { emoji: '🎵', label: 'Música' },
      { emoji: '🎸', label: 'Guitarra' },
    ],
  },
  {
    id: 'estudio',
    label: 'Estudio',
    items: [
      { emoji: '📚', label: 'Libros' },
      { emoji: '📝', label: 'Notas' },
      { emoji: '🎓', label: 'Graduación' },
      { emoji: '🧠', label: 'Cerebro' },
      { emoji: '🔬', label: 'Microscopio' },
      { emoji: '🌍', label: 'Idiomas' },
    ],
  },
  {
    id: 'salud',
    label: 'Salud',
    items: [
      { emoji: '🏃', label: 'Correr' },
      { emoji: '🏋️', label: 'Pesas' },
      { emoji: '🧘', label: 'Meditación' },
      { emoji: '🚴', label: 'Bicicleta' },
      { emoji: '🥗', label: 'Comida sana' },
      { emoji: '💧', label: 'Agua' },
    ],
  },
  {
    id: 'personal',
    label: 'Personal',
    items: [
      { emoji: '🏡', label: 'Casa' },
      { emoji: '🛒', label: 'Compras' },
      { emoji: '🧹', label: 'Limpieza' },
      { emoji: '👨‍👩‍👧', label: 'Familia' },
      { emoji: '☕', label: 'Café' },
      { emoji: '🎮', label: 'Juegos' },
    ],
  },
]

const FLAT = EMOJI_GROUPS.flatMap((g) => g.items)
const COLS = 6

interface Props {
  /** Stored icon: an emoji, a legacy Material key or null. */
  value: string | null | undefined
  onChange: (next: string | null) => void
  /** Activity color for the fallback dot and Material keys. */
  color?: string | null
  /** Accessible name of the trigger, e.g. «Distintivo de Diseño». */
  label?: string
  size?: number
  id?: string
  className?: string
  disabled?: boolean
  /** Shown in the trigger while there is no mark (defaults to an «add reaction» glyph). */
  placeholder?: ReactNode
}

/**
 * Compact emoji picker: pressing the activity mark opens six groups of six, a native
 * keyboard / paste field that accepts exactly one emoji, and «Quitar». Arrow keys move
 * through the grid, Escape closes and returns focus to the trigger. Inside a Sheet it
 * consumes the back request first so the sheet itself stays open.
 */
export function EmojiPicker({ value, onChange, color, label = 'Distintivo', size = 20, id, className, disabled, placeholder }: Props) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [flip, setFlip] = useState(false)
  /** Horizontal nudge (px) that keeps the panel 8px inside the viewport. */
  const [shift, setShift] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const errId = useId()
  const current = value?.trim() || null
  const activeIndex = Math.max(0, FLAT.findIndex((e) => e.emoji === current))

  const close = (refocus = true) => {
    setOpen(false)
    if (refocus) trigger.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    setTyped('')
    setError(null)
    const onDoc = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    // Escape / Android back inside a Sheet: close the picker, keep the sheet.
    const dialog = root.current?.closest('dialog')
    const onBack = (e: Event) => {
      e.preventDefault()
      close()
    }
    document.addEventListener('pointerdown', onDoc)
    dialog?.addEventListener('cw-sheet-back', onBack)
    return () => {
      document.removeEventListener('pointerdown', onDoc)
      dialog?.removeEventListener('cw-sheet-back', onBack)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const t = trigger.current?.getBoundingClientRect()
    const p = panel.current
    if (t && p) {
      const below = window.innerHeight - t.bottom
      setFlip(below < p.offsetHeight + 16 && t.top > below)
      // Measured at its natural spot (left edge on the trigger), then pulled inside the viewport.
      const vw = document.documentElement.clientWidth || window.innerWidth
      const w = p.offsetWidth
      const left = t.left
      const over = left + w - (vw - 8)
      setShift(over > 0 ? -Math.min(over, Math.max(0, left - 8)) : 0)
    }
    panel.current?.querySelectorAll<HTMLElement>('.emoji-cell')[activeIndex]?.focus({ preventScroll: true })
    panel.current?.scrollIntoView({ block: 'nearest' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const pick = (next: string | null) => {
    haptic.light()
    onChange(next)
    close()
  }

  const onGridKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const cells = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('.emoji-cell'))
    const i = cells.indexOf(document.activeElement as HTMLElement)
    if (i < 0) return
    let n = -1
    if (e.key === 'ArrowRight') n = Math.min(cells.length - 1, i + 1)
    else if (e.key === 'ArrowLeft') n = Math.max(0, i - 1)
    else if (e.key === 'ArrowDown') n = Math.min(cells.length - 1, i + COLS)
    else if (e.key === 'ArrowUp') n = Math.max(0, i - COLS)
    else if (e.key === 'Home') n = e.ctrlKey ? 0 : i - (i % COLS)
    else if (e.key === 'End') n = e.ctrlKey ? cells.length - 1 : Math.min(cells.length - 1, i - (i % COLS) + COLS - 1)
    if (n < 0) return
    e.preventDefault()
    cells[n].focus()
  }

  const onPanelKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    close()
  }

  const submitTyped = (raw: string) => {
    const v = raw.trim()
    if (!v) return setError(null)
    if (isSingleEmoji(v)) {
      setError(null)
      pick(v)
    } else setError('Usa un solo emoji, sin texto.')
  }

  const describe = current ? `${label}: ${current}` : `${label}: sin distintivo`

  return (
    <div className={`emoji-picker${className ? ' ' + className : ''}`} ref={root}>
      <button
        ref={trigger}
        id={id}
        type="button"
        className="emoji-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${describe}. Cambiar`}
        title="Cambiar distintivo"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        {current ? <ActivityMark icon={current} color={color} size={size} /> : placeholder ?? <Icon name="add_reaction" size={size} />}
      </button>
      {open && (
        <div
          ref={panel}
          id={panelId}
          className="emoji-panel"
          data-flip={flip ? 'true' : undefined}
          style={shift ? { insetInlineStart: `${shift}px` } : undefined}
          role="dialog"
          aria-label={`Elegir ${label.toLowerCase()}`}
          onKeyDown={onPanelKey}
        >
          <div className="emoji-grid" role="grid" aria-label="Emojis sugeridos" onKeyDown={onGridKey}>
            {EMOJI_GROUPS.map((g) => (
              <div key={g.id} className="emoji-row" role="row" aria-label={g.label}>
                <span className="emoji-group-label" role="rowheader">
                  {g.label}
                </span>
                {g.items.map((it) => {
                  const idx = FLAT.indexOf(it)
                  const selected = it.emoji === current
                  return (
                    <span key={it.emoji} role="gridcell" className="emoji-gridcell">
                      <button
                        type="button"
                        className="emoji-cell"
                        tabIndex={idx === activeIndex ? 0 : -1}
                        aria-pressed={selected}
                        aria-label={`${it.label} (${g.label})`}
                        title={it.label}
                        onClick={() => pick(it.emoji)}
                      >
                        <span aria-hidden="true">{it.emoji}</span>
                      </button>
                    </span>
                  )
                })}
              </div>
            ))}
          </div>
          <div className="emoji-own">
            <label className="emoji-own-field">
              <span className="sr-only">Escribe o pega un emoji</span>
              <input
                className="input emoji-own-input"
                value={typed}
                inputMode="text"
                enterKeyHint="done"
                autoComplete="off"
                spellCheck={false}
                placeholder="Otro emoji…"
                aria-invalid={!!error}
                aria-describedby={error ? errId : undefined}
                onChange={(e) => {
                  const v = e.target.value
                  setTyped(v)
                  // Keyboards and paste deliver a whole grapheme at once: accept it immediately.
                  if (isSingleEmoji(v)) submitTyped(v)
                  else if (error) setError(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    submitTyped(typed)
                  }
                }}
              />
            </label>
            <button type="button" className="text-btn emoji-remove" disabled={!current} onClick={() => pick(null)}>
              <Icon name="ink_eraser" size={18} /> Quitar
            </button>
          </div>
          {error && (
            <p className="field-error emoji-error" id={errId} role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
