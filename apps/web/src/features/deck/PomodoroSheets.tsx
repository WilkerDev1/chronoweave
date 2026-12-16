// Pomodoro sheets: «¿En qué te estás enfocando?» (title, @project, #tags) and
// «Ajustes de Pomodoro» (durations, rounds, sound). Both save as you go, so
// closing never loses anything. They mount on <body>: the fullscreen overlay
// makes the shell inert and they must stay usable above it.

import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { haptic } from '../../lib/haptics'
import { updateEntry, useApp } from '../../lib/store'
import type { TimeEntry } from '../../lib/types'
import type { Assignment } from '../../components/AssignPicker'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { useMentions } from './ExpressComposer'
import { PomodoroRing } from './PomodoroRing'
import { DEFAULT_CYCLES, MAX_CYCLES, MAX_MINUTES, PRESETS, cleanTitle, fmtCountdown, presetConfig, presetIdOf, stepValue, validateCustom, type CustomInput, type PomodoroConfig, type PomodoroView } from './pomodoro'
import { getPomodoroDraft, setPomodoroConfig, setPomodoroDraft, usePomodoroConfig, usePomodoroSuggestion } from './pomodoroState'
import { setChimeEnabled, useChimeEnabled } from './pomodoroSound'

// ---------------------------------------------------------------------------
// Settings.
// ---------------------------------------------------------------------------

type Field = keyof CustomInput
type Form = Record<Field, string>

const FIELDS: ReadonlyArray<{ key: Field; label: string; hint: string; unit: string; step: number; max: number }> = [
  { key: 'focus', label: 'Enfoque', hint: 'Cada bloque de trabajo', unit: 'min', step: 5, max: MAX_MINUTES },
  { key: 'short', label: 'Descanso corto', hint: 'Entre bloques', unit: 'min', step: 1, max: MAX_MINUTES },
  { key: 'long', label: 'Descanso largo', hint: 'Al cerrar una serie', unit: 'min', step: 5, max: MAX_MINUTES },
  { key: 'cycles', label: 'Rondas por serie', hint: 'Bloques hasta el descanso largo', unit: 'rondas', step: 1, max: MAX_CYCLES },
]

const formOf = (c: PomodoroConfig): Form => ({
  focus: String(c.focus_seconds / 60),
  short: String(c.short_seconds / 60),
  long: String(c.long_seconds / 60),
  cycles: String(c.cycles_per_long_break ?? DEFAULT_CYCLES),
})

/**
 * «Ajustes de Pomodoro»: three tappable preset cards (focus figure first, break
 * second), then one stepper row per duration and the sound switch. Every valid
 * change applies at once; a goal's transient suggestion is only described here.
 */
function SettingsPanel({ active, deviceOnly }: { active: boolean; deviceOnly: boolean }) {
  const config = usePomodoroConfig()
  const suggestion = usePomodoroSuggestion()
  const sound = useChimeEnabled()
  const uid = useId()
  const [form, setForm] = useState<Form>(() => formOf(config))
  const check = validateCustom(form)
  const errors = check.ok ? {} : check.errors
  const preset = presetIdOf(config)

  // Every valid combination applies at once; an unfinished number waits with its message.
  const apply = (next: Form) => {
    setForm(next)
    const r = validateCustom(next)
    if (r.ok) setPomodoroConfig(r.config)
  }

  return (
    <div className="cw-pomoset cw-pomoset--w5" data-dirty="false">
      {active && (
        <p className="cw-pomoset__note">
          <Icon name="info" size={18} /> Los cambios se aplican al próximo bloque.
        </p>
      )}
      {suggestion && (
        <p className="cw-pomoset__note" data-tone="goal">
          <Icon name="flag" size={18} filled />
          <span>
            Próximo bloque: <span className="cw-metric">{Math.round(suggestion.focus_seconds / 60)} min</span>
            {suggestion.goalName ? ` sugeridos por «${suggestion.goalName}»` : ' sugeridos por tu meta'}. Tus ajustes no cambian; elegir uno aquí la descarta.
          </span>
        </p>
      )}

      <section className="cw-pomoset__group" aria-labelledby={`${uid}-presets`}>
        <h3 className="cw-pomoset__heading" id={`${uid}-presets`}>
          Ritmos
        </h3>
        <div className="cw-pomoset__presets" role="group" aria-labelledby={`${uid}-presets`}>
          {PRESETS.map((p) => {
            const on = preset === p.id
            return (
              <button
                key={p.id}
                type="button"
                className="cw-pomoset__preset"
                aria-pressed={on}
                aria-label={`${p.focus} minutos de enfoque y ${p.short} de descanso`}
                onClick={() => {
                  apply(formOf(presetConfig(p, config.cycles_per_long_break)))
                  haptic.light()
                }}
              >
                <span className="cw-pomoset__preset-check" aria-hidden="true">
                  {on && <Icon name="check" size={18} />}
                </span>
                <span className="cw-pomoset__preset-focus cw-metric">{p.focus}</span>
                <span className="cw-pomoset__preset-unit">min enfoque</span>
                <span className="cw-pomoset__preset-break cw-metric">+{p.short} descanso</span>
              </button>
            )
          })}
        </div>
        {preset === 'custom' && <p className="cw-pomoset__custom">Ritmo propio: {Math.round(config.focus_seconds / 60)}/{Math.round(config.short_seconds / 60)}</p>}
      </section>

      <section className="cw-pomoset__group" aria-labelledby={`${uid}-custom`}>
        <h3 className="cw-pomoset__heading" id={`${uid}-custom`}>
          Ajuste fino
        </h3>
        <div className="cw-pomoset__rows">
          {FIELDS.map((f) => {
            const err = errors[f.key]
            const n = Number(form[f.key])
            const base = Number.isFinite(n) ? n : 0
            const bump = (dir: 1 | -1) => {
              apply({ ...form, [f.key]: String(stepValue(base, dir, f.step, f.max)) })
              haptic.tick()
            }
            return (
              <div key={f.key} className="cw-pomoset__row" role="group" aria-labelledby={`${uid}-${f.key}`} data-invalid={err ? 'true' : undefined}>
                <span className="cw-pomoset__text">
                  <span className="cw-pomoset__label" id={`${uid}-${f.key}`}>
                    {f.label}
                  </span>
                  <span className="cw-pomoset__hint">{f.hint}</span>
                </span>
                <span className="cw-pomoset__stepper">
                  <button type="button" className="cw-pomoset__step" aria-label={`Reducir: ${f.label}`} disabled={!err && n <= 1} onClick={() => bump(-1)}>
                    <Icon name="remove" size={22} />
                  </button>
                  <span className="cw-pomoset__value">
                    <input
                      className="cw-pomoset__input cw-metric"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete="off"
                      value={form[f.key]}
                      aria-labelledby={`${uid}-${f.key}`}
                      aria-invalid={err ? true : undefined}
                      aria-describedby={err ? `${uid}-${f.key}-err` : undefined}
                      onChange={(e) => apply({ ...form, [f.key]: e.target.value })}
                    />
                    <span className="cw-pomoset__value-unit" aria-hidden="true">
                      {f.unit}
                    </span>
                  </span>
                  <button type="button" className="cw-pomoset__step" aria-label={`Aumentar: ${f.label}`} disabled={!err && n >= f.max} onClick={() => bump(1)}>
                    <Icon name="add" size={22} />
                  </button>
                </span>
                {err && (
                  <span className="cw-pomo__err" id={`${uid}-${f.key}-err`} role="alert">
                    {err}
                  </span>
                )}
              </div>
            )
          })}
        </div>
      </section>

      <label className="cw-pomoset__sound">
        <span className="cw-pomoset__sound-icon" aria-hidden="true">
          <Icon name={sound ? 'notifications_active' : 'notifications_off'} size={22} />
        </span>
        <span className="cw-pomoset__text">
          <span className="cw-pomoset__label">Sonido al terminar</span>
          <span className="cw-pomoset__hint">{sound ? 'Una campana breve al cerrar cada fase' : 'Solo vibración y aviso en pantalla'}</span>
        </span>
        <input
          type="checkbox"
          role="switch"
          className="m3-switch"
          checked={sound}
          onChange={(e) => {
            setChimeEnabled(e.target.checked)
            haptic.light()
          }}
        />
      </label>
      {deviceOnly && (
        <p className="cw-pomoset__note">
          <Icon name="phone_android" size={18} /> Solo en este dispositivo: el servidor no admite ciclos Pomodoro. Los bloques se registran como temporizadores normales.
        </p>
      )}
    </div>
  )
}

export function PomodoroSettingsSheet({ open, onClose, active, deviceOnly }: { open: boolean; onClose: () => void; active: boolean; deviceOnly: boolean }) {
  return createPortal(
    <Sheet open={open} onClose={onClose} title="Ajustes de Pomodoro" className="cw-pomo-sheet">
      <SettingsPanel active={active} deviceOnly={deviceOnly} />
    </Sheet>,
    document.body,
  )
}

// ---------------------------------------------------------------------------
// Title, project and tags.
// ---------------------------------------------------------------------------

/** What the sheet edits, fixed when it opens: a focus entry, or the next block (`null`). */
export type EditTarget = { entry: TimeEntry } | { entry: null }

export function PomodoroEditSheet({ target, onClose, view, active, deviceOnly }: { target: EditTarget | null; onClose: () => void; view: PomodoroView; active: boolean; deviceOnly: boolean }) {
  const [settings, setSettings] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const visited = useRef(false)
  const open = !!target
  useEffect(() => {
    if (open) return
    setSettings(false)
    visited.current = false
  }, [open])

  // Escape / Android back leaves the settings panel before closing the sheet.
  useEffect(() => {
    const dialog = root.current?.closest('dialog')
    if (!dialog || !settings) return
    root.current?.querySelector<HTMLElement>('.cw-pomoedit__back')?.focus()
    const onBack = (e: Event) => {
      e.preventDefault()
      setSettings(false)
    }
    dialog.addEventListener('cw-sheet-back', onBack)
    return () => dialog.removeEventListener('cw-sheet-back', onBack)
  }, [settings])

  return createPortal(
    <Sheet open={open} onClose={onClose} title={settings ? 'Ajustes de Pomodoro' : 'Enfoque'} className="cw-pomo-sheet" hideHead>
      {target && (
        <div ref={root} className="cw-pomoedit" data-dirty="false">
          <div className="cw-pomoedit__top">
            {settings ? (
              <button type="button" className="icon-btn cw-pomoedit__back" aria-label="Volver" onClick={() => setSettings(false)}>
                <Icon name="arrow_back" />
              </button>
            ) : (
              <button type="button" className="icon-btn" aria-label="Cerrar" onClick={onClose}>
                <Icon name="close" />
              </button>
            )}
            {settings && <span className="cw-pomoedit__title">Ajustes de Pomodoro</span>}
            <button
              type="button"
              className="cw-button cw-pomoedit__done"
              onClick={() => {
                haptic.light()
                onClose()
              }}
            >
              Listo
            </button>
          </div>
          {settings ? (
            <SettingsPanel active={active} deviceOnly={deviceOnly} />
          ) : (
            <EditForm
              entry={target.entry}
              view={view}
              autoFocus={!visited.current}
              onDone={onClose}
              onSettings={() => {
                visited.current = true
                haptic.light()
                setSettings(true)
              }}
            />
          )}
        </div>
      )}
    </Sheet>,
    document.body,
  )
}

/** Room for the ring preview: false while the on-screen keyboard (or a short window) leaves little space. */
function useRoomy(): boolean {
  const read = () => (window.visualViewport?.height ?? window.innerHeight) >= 620
  const [roomy, setRoomy] = useState(read)
  useEffect(() => {
    const vv = window.visualViewport
    const on = () => setRoomy(read())
    vv?.addEventListener('resize', on)
    window.addEventListener('resize', on)
    return () => {
      vv?.removeEventListener('resize', on)
      window.removeEventListener('resize', on)
    }
  }, [])
  return roomy
}

function EditForm({ entry: opened, view, autoFocus, onDone, onSettings }: { entry: TimeEntry | null; view: PomodoroView; autoFocus: boolean; onDone: () => void; onSettings: () => void }) {
  const app = useApp()
  const roomy = useRoomy()
  const [initial] = useState(() => {
    if (!opened) return getPomodoroDraft()
    // Current copy: the settings round trip may have saved edits since the sheet opened.
    const e = app.timers.find((t) => t.id === opened.id || t.start_time === opened.start_time) ?? app.entries[opened.id] ?? opened
    return { description: e.description, project_id: e.project_id ?? null, task_id: e.task_id ?? null, tag_ids: e.tag_ids }
  })
  const [description, setDescription] = useState(initial.description)
  const [assign, setAssign] = useState<Assignment>({ project_id: initial.project_id, task_id: initial.task_id, tag_ids: initial.tag_ids })
  const now = useRef({ description, assign })
  const saved = useRef({ description: initial.description, assign: JSON.stringify(assign) })

  const flush = () => {
    const title = cleanTitle(now.current.description)
    const a = now.current.assign
    const key = JSON.stringify(a)
    const patch: Parameters<typeof updateEntry>[1] = {}
    if (title !== saved.current.description) patch.description = title
    if (key !== saved.current.assign) Object.assign(patch, a)
    if (!Object.keys(patch).length) return
    saved.current = { description: title, assign: key }
    // The next block continues with the same title, project and tags.
    setPomodoroDraft({ description: title, ...a })
    if (opened) {
      updateEntry(opened.id, patch).catch(() => {
        /* reported by the store; the refetch restores the server copy */
      })
    }
  }
  const latest = useRef(flush)
  latest.current = flush
  useEffect(() => {
    const h = setTimeout(() => latest.current(), 600)
    return () => clearTimeout(h)
  }, [description])
  useEffect(() => () => latest.current(), [])

  const m = useMentions({
    value: description,
    onChange: (text) => {
      now.current.description = text
      setDescription(text)
    },
    assign,
    onAssign: (a) => {
      now.current.assign = a
      setAssign(a)
      latest.current()
    },
    onSubmit: onDone,
  })

  // An empty title goes straight to typing; an existing one is shown first.
  useEffect(() => {
    if (!autoFocus || initial.description) return
    const frame = requestAnimationFrame(() => m.inputProps.ref.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <>
      <div className="cw-pomoedit__main">
        <p className="cw-timer cw-pomoedit__clock" aria-label={`Quedan ${fmtCountdown(view.remainingMs)}`}>
          {fmtCountdown(view.remainingMs)}
        </p>
        <label>
          <span className="sr-only">Descripción. Escribe @ para proyecto o # para etiquetas</span>
          <input {...m.inputProps} enterKeyHint="done" className="cw-pomoedit__input" placeholder="¿En qué te estás enfocando?" />
        </label>
      </div>
      {m.listbox}
      {m.chips}
      <div className="cw-xc__tools">
        <button type="button" className="cw-pomoedit__add" onPointerDown={(e) => e.preventDefault()} onClick={() => m.insert('@')}>
          <span aria-hidden="true">@</span> Añadir proyecto
        </button>
        <button type="button" className="cw-pomoedit__add" onPointerDown={(e) => e.preventDefault()} onClick={() => m.insert('#')}>
          <span aria-hidden="true">#</span> Añadir etiquetas
        </button>
      </div>
      {m.status}
      <div className="cw-pomoedit__card">
        {roomy && !m.open && <PomodoroRing view={view} />}
        <button type="button" className="cw-pomoedit__settings" onClick={onSettings}>
          Ajustes de Pomodoro <Icon name="chevron_right" size={20} />
        </button>
      </div>
    </>
  )
}
