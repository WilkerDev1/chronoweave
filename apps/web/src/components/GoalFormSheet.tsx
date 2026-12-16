// The one goal form («Nueva meta» / «Editar meta»), used by Metas and by any
// screen that creates a goal from a scope (`navigateWithIntent({ route:
// 'goals', createFilter })`). Saves `goalScopeBody(filter)`: the `filter`
// object always travels, so the server replaces or clears a combined scope.

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { haptic } from '../lib/haptics'
import { useLookup, type Lookup } from '../lib/lookup'
import { canonicalFilter, compactFilter, describeScope, effectiveGoalFilter, goalScopeBody } from '../lib/scope'
import { deleteGoal, saveGoal, useApp } from '../lib/store'
import { todayKey } from '../lib/time'
import type { Goal, GoalFilter, GoalInput, GoalPeriod } from '../lib/types'
import { dirtyAttr } from './dirty'
import { GoalTargetField } from './dials/GoalTargetField'
import { GoalScopePicker } from './GoalScopePicker'
import { Icon } from './Icon'
import { Sheet } from './Sheet'

const PERIODS: ReadonlyArray<{ id: GoalPeriod; label: string; adj: string }> = [
  { id: 'daily', label: 'Diario', adj: 'diario' },
  { id: 'weekly', label: 'Semanal', adj: 'semanal' },
  { id: 'monthly', label: 'Mensual', adj: 'mensual' },
  { id: 'custom', label: 'Fechas', adj: 'por fechas' },
]
const DEFAULT_TARGET = 20 * 3600

/** Name offered while the title is empty: the scope's short form, or «Tiempo semanal». */
export function suggestGoalName(filter: GoalFilter | null | undefined, period: GoalPeriod, lk: Pick<Lookup, 'project' | 'task' | 'tag'>): string {
  const d = describeScope(canonicalFilter(filter), lk)
  const adj = PERIODS.find((p) => p.id === period)?.adj ?? ''
  return d.kind === 'all' ? `Tiempo ${adj}`.trim() : d.short
}

export interface GoalFormSheetProps {
  open: boolean
  /** The goal to edit; `null` creates one. */
  goal: Goal | null
  /** Scope a new goal starts with (e.g. «Crear meta» from a project). */
  initialFilter?: GoalFilter | null
  onClose: () => void
  /** After a successful save (create or edit). */
  onSaved?: () => void
}

interface Draft {
  name: string
  seconds: number
  period: GoalPeriod
  filter: GoalFilter
  startDate: string
  endDate: string
}

export function GoalFormSheet({ open, goal, initialFilter, onClose, onSaved }: GoalFormSheetProps) {
  const formId = useId()
  // A fresh form each time the sheet opens (or switches goal).
  const [session, setSession] = useState(0)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) setSession((n) => n + 1)
    wasOpen.current = open
  }, [open])

  const g = goal
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={g ? 'Editar meta' : 'Nueva meta'}
      className="cw-goal-sheet"
      footer={
        <>
          {g && (
            <>
              <button
                type="button"
                className="cw-button btn-danger"
                onClick={() => {
                  haptic.warning()
                  void deleteGoal(g.id)
                  onClose()
                }}
              >
                Eliminar
              </button>
              <button
                type="button"
                className="cw-button"
                data-tone="tonal"
                onClick={() => {
                  void saveGoal(g.id, { archived: true })
                  onClose()
                }}
              >
                <Icon name="archive" size={20} /> Archivar
              </button>
            </>
          )}
          <span className="spacer" />
          <button type="submit" form={formId} className="cw-button">
            {g ? 'Guardar' : 'Crear meta'}
          </button>
        </>
      }
    >
      {open && <GoalFormBody key={`${session}:${g?.id ?? 'new'}`} formId={formId} goal={g} initialFilter={initialFilter} onDone={onClose} onSaved={onSaved} />}
    </Sheet>
  )
}

function GoalFormBody({ formId, goal: g, initialFilter, onDone, onSaved }: { formId: string; goal: Goal | null; initialFilter?: GoalFilter | null; onDone: () => void; onSaved?: () => void }) {
  const { catalog, settings } = useApp()
  const lk = useLookup(catalog)
  const today = todayKey(settings.timezone)
  const initial = useMemo<Draft>(
    () => ({
      name: g?.name ?? '',
      seconds: g?.target_seconds ?? DEFAULT_TARGET,
      period: g?.period ?? 'weekly',
      filter: g ? compactFilter(effectiveGoalFilter(g)) : compactFilter(canonicalFilter(initialFilter)),
      startDate: g?.start_date?.slice(0, 10) ?? today,
      endDate: g?.end_date?.slice(0, 10) ?? today,
    }),
    // The form keeps its own baseline for the whole session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
  const [d, setD] = useState<Draft>(initial)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const set = (patch: Partial<Draft>) => {
    setError(null)
    setD((cur) => ({ ...cur, ...patch }))
  }
  const suggestion = suggestGoalName(d.filter, d.period, lk)
  const dirty = dirtyAttr(d, initial)

  const submit = async () => {
    if (saving) return
    const fail = (msg: string) => {
      haptic.error()
      setError(msg)
    }
    const name = d.name.trim() || suggestion
    if (!name) return fail('Ponle un nombre a la meta.')
    if (d.seconds <= 0) return fail('La meta debe ser mayor que cero.')
    if (d.period === 'custom' && d.endDate < d.startDate) return fail('La fecha final no puede ser anterior a la inicial.')
    const body: GoalInput = {
      name,
      target_seconds: d.seconds,
      period: d.period,
      // Always the explicit filter object: `{}` clears an older combined scope.
      ...goalScopeBody(d.filter),
      start_date: d.period === 'custom' ? d.startDate : null,
      end_date: d.period === 'custom' ? d.endDate : null,
      archived: g?.archived ?? false,
    }
    setSaving(true)
    try {
      await saveGoal(g?.id ?? null, body)
      haptic.confirm()
      onSaved?.()
      onDone()
    } catch {
      /* reported by the store */
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      id={formId}
      className="form-stack cw-goal-form"
      data-dirty={dirty}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <GoalScopePicker value={d.filter} onChange={(filter) => set({ filter })} />

      <label className="field">
        <span className="field-label">Nombre</span>
        <input className="input" value={d.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} placeholder={suggestion || 'Ej.: Escritura profunda'} />
      </label>
      {!d.name.trim() && suggestion && (
        <p className="cw-goal-form__suggest">
          <span>
            Se llamará <strong>«{suggestion}»</strong> si lo dejas vacío.
          </span>
          <button type="button" className="text-btn" onClick={() => set({ name: suggestion })}>
            Usar
          </button>
        </p>
      )}

      <div className="field">
        <span className="field-label" id={`${formId}-period`}>
          Periodo
        </span>
        <div className="cw-segments" role="group" aria-labelledby={`${formId}-period`}>
          {PERIODS.map((p) => (
            <button key={p.id} type="button" aria-pressed={d.period === p.id} onClick={() => set({ period: p.id })}>
              {p.label}
            </button>
          ))}
        </div>
      </div>
      {d.period === 'custom' && (
        <div className="field-row">
          <label className="field">
            <span className="field-label">Desde</span>
            <input className="input" type="date" value={d.startDate} onChange={(e) => set({ startDate: e.target.value })} />
          </label>
          <label className="field">
            <span className="field-label">Hasta</span>
            <input className="input" type="date" value={d.endDate} onChange={(e) => set({ endDate: e.target.value })} />
          </label>
        </div>
      )}

      <GoalTargetField seconds={d.seconds} period={d.period} startDate={d.startDate} endDate={d.endDate} tz={settings.timezone} onChange={(seconds) => set({ seconds })} />

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </form>
  )
}
