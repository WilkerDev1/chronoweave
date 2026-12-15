import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import '../../styles/dials.css'
import { pad } from '../../lib/time'
import type { GoalPeriod } from '../../lib/types'
import { Icon } from '../Icon'
import { DialTicks, DialToggle, SweepArc, dialGeometry } from './DialFace'
import {
  GOAL_LAP_SECONDS,
  GOAL_MAX_SECONDS,
  GOAL_SNAP_SECONDS,
  clamp,
  fmtLaps,
  fmtPace,
  goalLaps,
  keyDelta,
  periodDays,
  pointAt,
  splitHM,
} from './dialMath'
import { isCompactViewport, readPref, writePref } from './prefs'
import { useDialDrag, useDialSide, useKeyboardSession, type HandleModel } from './useDialDrag'

export type GoalTargetFieldProps = {
  seconds: number
  period: GoalPeriod
  startDate: string
  endDate: string
  tz: string
  onChange: (seconds: number) => void
  /** Upper bound in seconds; defaults to the form's 8784 h. */
  max?: number
  /** Accessible group name. */
  label?: string
}

type Mode = 'visual' | 'manual'

const PRESETS = [1, 2, 5, 15, 40]
const LABELS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']
const PERIOD_NOUN: Record<GoalPeriod, string> = {
  daily: 'Diaria',
  weekly: 'Semanal',
  monthly: 'Mensual',
  custom: 'Personalizada',
}

const hmText = (s: number) => {
  const { h, m } = splitHM(s)
  return `${h} h ${pad(m)} min`
}

export function GoalTargetField({
  seconds,
  period,
  startDate,
  endDate,
  tz,
  onChange,
  max = GOAL_MAX_SECONDS,
  label = 'Meta de tiempo',
}: GoalTargetFieldProps): JSX.Element {
  const uid = useId()
  const ids = { label: `${uid}-label`, help: `${uid}-help`, error: `${uid}-error`, hours: `${uid}-h`, mins: `${uid}-m` }
  const [mode, setModeState] = useState<Mode>(() => (isCompactViewport() ? 'manual' : readPref<Mode>('goal-mode', ['visual', 'manual'], 'visual')))
  const setMode = (m: Mode) => (setModeState(m), writePref('goal-mode', m))
  const [announce, setAnnounce] = useState('')

  const value = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const latest = useRef({ value, onChange })
  latest.current = { value, onChange }

  const days = periodDays(period, startDate, endDate, tz)
  const pace = fmtPace(value, days)
  const zero = value <= 0
  const laps = goalLaps(value)

  const describe = (v = latest.current.value) => {
    const p = fmtPace(v, days)
    return `Meta ${hmText(v)}${p ? `, ${p.replace('≈', 'unas')}` : ''}.${v <= 0 ? ' Elige una meta mayor que cero.' : ''}`
  }

  const read = (): HandleModel => ({
    value,
    min: 0,
    max,
    write: (v) => latest.current.onChange(Math.round(v)),
  })

  const svgRef = useRef<SVGSVGElement | null>(null)
  const { ref: stageRef, side } = useDialSide()
  const { c, r } = dialGeometry(side)
  const drag = useDialDrag({
    svgRef,
    side,
    perTurn: GOAL_LAP_SECONDS,
    step: GOAL_SNAP_SECONDS,
    read,
    onSettle: () => setTimeout(() => setAnnounce(describe()), 0),
  })
  const kb = useKeyboardSession(
    value,
    (v) => latest.current.onChange(v),
    () => setAnnounce(describe()),
    (a, b) => a === b,
  )

  const onKeyDown = (ev: KeyboardEvent<HTMLDivElement>) => {
    if (kb.escape(ev)) return
    let next: number | null = null
    const d = keyDelta(ev.key, ev.shiftKey, { unit: 60, step: GOAL_SNAP_SECONDS, page: 3600 })
    if (d != null) next = value + d
    else if (ev.key === 'Home') next = 0
    else if (ev.key === 'End') next = max
    if (next == null) return
    ev.preventDefault()
    next = clamp(next, 0, max)
    if (next !== value) {
      onChange(next)
      kb.touched()
    }
  }

  // ---- manual fields: local text so a field can be emptied while typing ----
  const split = splitHM(value)
  const [hText, setHText] = useState(String(split.h))
  const [mText, setMText] = useState(String(split.m))
  useEffect(() => {
    const parsedH = Number(hText || 0)
    const parsedM = Number(mText || 0)
    if (parsedH * 3600 + parsedM * 60 !== Math.floor(value / 60) * 60) {
      setHText(String(split.h))
      setMText(String(split.m))
    }
    // Resync only when the controlled value changes from outside.
  }, [value])
  const emitManual = (h: string, m: string) => {
    const hours = Math.max(0, Math.floor(Number(h) || 0))
    const mins = clamp(Math.floor(Number(m) || 0), 0, 59)
    onChange(clamp(hours * 3600 + mins * 60, 0, max))
  }

  const p = pointAt(c, c, r, laps.angle)
  const sweep = laps.angle
  const describedBy = [ids.help, zero ? ids.error : ''].filter(Boolean).join(' ')

  return (
    <div className="cw-dial-field" role="group" aria-labelledby={ids.label} data-kind="goal" data-mode={mode}>
      <div className="cw-dial-field__head">
        <span className="field-label" id={ids.label}>
          {label}
        </span>
        <DialToggle
          label="Presentación de la meta"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'visual', label: 'Dial visual', icon: 'donut_large' },
            { value: 'manual', label: 'Manual', icon: 'edit' },
          ]}
        />
      </div>

      {mode === 'visual' ? (
        <div className="cw-dial" data-kind="goal" data-dragging={drag.dragging ? 'true' : undefined}>
          <div className="cw-dial__stage" ref={stageRef}>
            <svg ref={svgRef} className="cw-dial__svg" viewBox={`0 0 ${side} ${side}`} width={side} height={side} aria-hidden="true" focusable="false">
              <circle className="cw-dial__track" cx={c} cy={c} r={r} />
              <DialTicks c={c} r={r} count={60} majorEvery={6} anchorEvery={30} labels={LABELS} />
              <SweepArc c={c} r={r} from={0} sweep={sweep} fullTurns={laps.fullTurns} fullRing={laps.fullRing} tone="secondary" />
              <circle className="cw-dial__hit" cx={c} cy={c} r={r} {...drag.track('goal')} />
            </svg>

            <div className="cw-dial__center" aria-hidden="true">
              <span className="cw-dial__duration">
                {split.h}
                <small>h</small> {pad(split.m)}
                <small>min</small>
              </span>
              <span className="cw-dial__span">{PERIOD_NOUN[period]}</span>
              <span className="cw-dial__badges">
                {laps.laps >= 1 && (
                  <span className="cw-dial__badge" data-tone="laps">
                    {fmtLaps(laps.laps)}
                  </span>
                )}
              </span>
            </div>

            <div
              role="slider"
              tabIndex={0}
              className="cw-dial__handle"
              data-tone="secondary"
              data-selected="true"
              data-dragging={drag.dragging ? 'true' : undefined}
              style={{ left: p.x, top: p.y }}
              aria-label="Meta"
              aria-valuemin={0}
              aria-valuemax={max}
              aria-valuenow={value}
              aria-valuetext={`${hmText(value)}${pace ? `, ${pace.replace('≈', 'unas')}` : ''}`}
              aria-invalid={zero || undefined}
              aria-describedby={describedBy}
              onFocus={kb.onFocus}
              onBlur={kb.onBlur}
              onKeyDown={onKeyDown}
              {...drag.handle('goal')}
            >
              <Icon name="flag" filled size={22} />
            </div>
          </div>
          <p className="cw-dial__caption">
            <span>10 h por vuelta · arrastra o usa las flechas</span>
          </p>
        </div>
      ) : (
        <div className="cw-dial-manual">
          <div className="cw-dial-manual__row" data-cols="2">
            <label className="field">
              <span className="field-label">Horas</span>
              <input
                id={ids.hours}
                className="input"
                type="number"
                inputMode="numeric"
                min={0}
                max={Math.floor(max / 3600)}
                value={hText}
                aria-invalid={zero || undefined}
                aria-describedby={describedBy}
                onChange={(ev) => {
                  setHText(ev.target.value)
                  emitManual(ev.target.value, mText)
                }}
              />
            </label>
            <label className="field">
              <span className="field-label">Minutos</span>
              <input
                id={ids.mins}
                className="input"
                type="number"
                inputMode="numeric"
                min={0}
                max={59}
                step={1}
                value={mText}
                aria-invalid={zero || undefined}
                aria-describedby={describedBy}
                onChange={(ev) => {
                  setMText(ev.target.value)
                  emitManual(hText, ev.target.value)
                }}
              />
            </label>
          </div>
        </div>
      )}

      <div className="cw-dial-presets" role="group" aria-label="Metas rápidas">
        {PRESETS.map((h) => {
          const on = value === h * 3600
          return (
            <button key={h} type="button" className="cw-chip cw-dial-chip" aria-pressed={on} onClick={() => onChange(Math.min(max, h * 3600))}>
              {on && <Icon name="check" size={18} />}
              {h}h
            </button>
          )
        })}
      </div>

      <p className="cw-dial-pace" id={ids.help}>
        <Icon name="speed" size={18} />
        {pace ? (
          <span>
            <strong className="cw-dial__mono">{pace}</strong> · {days === 1 ? '1 día' : `${days} días`} {period === 'monthly' ? 'del mes' : 'del período'} · {tz}
          </span>
        ) : (
          <span>Elige un rango de fechas válido para ver el ritmo diario.</span>
        )}
      </p>

      {zero && (
        <p className="cw-dial-issue" data-level="error" id={ids.error}>
          <Icon name="error" size={18} /> Elige una meta mayor que cero.
        </p>
      )}

      <p className="cw-dial-sr" role="status" aria-live="polite">
        {announce}
      </p>
    </div>
  )
}
