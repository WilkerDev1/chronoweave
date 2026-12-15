import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import '../../styles/dials.css'
import { fmtDayMonth, fmtDuration, fmtWeekdayShort, pad } from '../../lib/time'
import type { TimeFormat } from '../../lib/types'
import { Icon } from '../Icon'
import { DialTicks, DialToggle, SweepArc, dialGeometry } from './DialFace'
import {
  TAU,
  addCivilMinutes,
  chordDistance,
  civilOffset,
  clamp,
  dayOffset,
  durationMs,
  fmtLaps,
  formatLocal,
  keyDelta,
  parseLocal,
  pointAt,
  splitDuration,
  validateRange,
  valueToAngle,
  type Civil,
} from './dialMath'
import { isCompactViewport, readPref, writePref } from './prefs'
import { useDialDrag, useDialSide, useKeyboardSession, type HandleModel } from './useDialDrag'

export type TimeRangeFieldProps = {
  start: string
  end: string
  tz: string
  kind: 'logged' | 'planned'
  active?: boolean
  onChange: (next: { start: string; end: string }) => void
  /** Initial clock scale when the viewer has not chosen one; defaults to 24 h. */
  timeFormat?: TimeFormat
  /** Accessible group name. */
  label?: string
}

type Mode = 'visual' | 'manual'
type Snap = '5' | '15'
type EndId = 'start' | 'end'

/** Handles closer than this (centre to centre, px) are separated radially. */
const COLLISION_PX = 48
/** Longest span a drag may reach, civil minutes. */
const SPAN_LIMIT = 14 * 1440

const H12 = ['12', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']
const H24 = ['0', '2', '4', '6', '8', '10', '12', '14', '16', '18', '20', '22']

function clock(c: Civil, cycle: TimeFormat): string {
  const h = Math.floor(c.minutes / 60)
  const m = pad(c.minutes % 60)
  return cycle === '12h' ? `${h % 12 || 12}:${m}` : `${pad(h)}:${m}`
}
const meridiem = (c: Civil) => (c.minutes < 720 ? 'a. m.' : 'p. m.')
const clockFull = (c: Civil, cycle: TimeFormat) => (cycle === '12h' ? `${clock(c, cycle)} ${meridiem(c)}` : clock(c, cycle))
const dayLabel = (c: Civil) => `${fmtWeekdayShort(c.key)} ${fmtDayMonth(c.key)}`

export function TimeRangeField({
  start,
  end,
  tz,
  kind,
  active = false,
  onChange,
  timeFormat,
  label = 'Inicio y fin',
}: TimeRangeFieldProps): JSX.Element {
  const uid = useId()
  const ids = { label: `${uid}-label`, issues: `${uid}-issues`, summary: `${uid}-summary`, start: `${uid}-start`, end: `${uid}-end` }
  const [mode, setModeState] = useState<Mode>(() => (isCompactViewport() ? 'manual' : readPref<Mode>('time-mode', ['visual', 'manual'], 'visual')))
  const [cycle, setCycleState] = useState<TimeFormat>(() => readPref<TimeFormat>('time-cycle', ['12h', '24h'], timeFormat ?? '24h'))
  const [snap, setSnapState] = useState<Snap>(() => readPref<Snap>('time-snap', ['5', '15'], '5'))
  const [selected, setSelected] = useState<EndId>('start')
  const [announce, setAnnounce] = useState('')
  const which: EndId = active ? 'start' : selected

  const setMode = (m: Mode) => (setModeState(m), writePref('time-mode', m))
  const setCycle = (c: TimeFormat) => (setCycleState(c), writePref('time-cycle', c))
  const setSnap = (s: Snap) => (setSnapState(s), writePref('time-snap', s))

  const latest = useRef({ start, end, onChange })
  latest.current = { start, end, onChange }

  const s = parseLocal(start)
  const e = parseLocal(end)
  const valid = !!s && !!e
  const perTurn = cycle === '12h' ? 720 : 1440
  const step = Number(snap)
  const anchorKey = s?.key ?? ''
  const startRel = s?.minutes ?? 0
  const endRel = valid ? civilOffset(anchorKey, end) : startRel
  const span = endRel - startRel
  const durMs = valid ? durationMs(start, end, tz) : NaN
  const days = valid ? dayOffset(start, end) : 0
  const issues = useMemo(() => validateRange(start, end, tz, active), [start, end, tz, active])
  const errors = issues.filter((i) => i.level === 'error')
  const notes = issues.filter((i) => i.level === 'note')
  const invalidField = (f: EndId) => errors.some((i) => i.field === f || i.field === 'range')

  const summaryText = (st = latest.current.start, en = latest.current.end) => {
    const a = parseLocal(st)
    const b = parseLocal(en)
    if (!a || !b) return 'Intervalo incompleto.'
    const d = durationMs(st, en, tz)
    const fin = active ? 'ahora, en curso' : `${dayLabel(b)}, ${clockFull(b, cycle)}`
    const errs = validateRange(st, en, tz, active).filter((i) => i.level === 'error')
    return `Inicio ${dayLabel(a)}, ${clockFull(a, cycle)}; fin ${fin}; duración ${d >= 0 ? fmtDuration(d) : 'no válida'}. ${errs[0]?.message ?? ''}`.trim()
  }

  const writeStart = (key: string) => (v: number) => {
    const L = latest.current
    L.onChange({ start: formatLocal(key, v), end: L.end })
  }
  const writeEnd = (key: string) => (v: number) => {
    const L = latest.current
    L.onChange({ start: L.start, end: formatLocal(key, v) })
  }

  const read = (id: string): HandleModel | null => {
    if (!valid) return null
    // Bounds always contain the current value: an inverted or over-long range (still
    // blocked by validation) must not report aria-valuenow outside min/max nor jump to
    // a bound on the first key press or drag. Moving back toward a valid range is free.
    if (id === 'start')
      return { value: startRel, min: Math.min(startRel, endRel - SPAN_LIMIT), max: Math.max(startRel, endRel), write: writeStart(anchorKey) }
    if (id === 'end' && !active)
      return { value: endRel, min: Math.min(endRel, startRel), max: Math.max(endRel, startRel + SPAN_LIMIT), write: writeEnd(anchorKey) }
    return null
  }

  const svgRef = useRef<SVGSVGElement | null>(null)
  const { ref: stageRef, side } = useDialSide()
  const { c, r } = dialGeometry(side)
  const drag = useDialDrag({
    svgRef,
    side,
    perTurn,
    step,
    read,
    onGrab: (id) => setSelected(id as EndId),
    onSettle: () => setTimeout(() => setAnnounce(summaryText()), 0),
  })

  const kb = useKeyboardSession(
    { start, end },
    (v) => latest.current.onChange(v),
    () => setAnnounce(summaryText()),
    (a, b) => a.start === b.start && a.end === b.end,
  )

  const onKeyDown = (id: EndId) => (ev: KeyboardEvent<HTMLDivElement>) => {
    if (kb.escape(ev)) return
    const model = read(id)
    const own = id === 'start' ? s : e
    if (!model || !own) return
    let next: number | null = null
    const d = keyDelta(ev.key, ev.shiftKey, { unit: 1, step, page: 60 })
    if (d != null) next = model.value + d
    else if (ev.key === 'Home' || ev.key === 'End') {
      const dayStart = model.value - own.minutes
      next = ev.key === 'Home' ? dayStart : dayStart + 1439
    }
    if (next == null) return
    ev.preventDefault()
    next = clamp(next, model.min, model.max)
    if (next !== model.value) {
      model.write(next)
      kb.touched()
    }
  }

  const toggleMeridiem = (id: EndId, to: 'am' | 'pm') => {
    const c0 = id === 'start' ? s : e
    if (!c0) return
    const isAm = c0.minutes < 720
    if ((to === 'am') === isAm) return
    const shift = isAm ? 720 : -720
    if (id === 'start') onChange({ start: addCivilMinutes(start, shift), end })
    else onChange({ start, end: addCivilMinutes(end, shift) })
  }

  // ---- geometry -----------------------------------------------------------
  const aStart = valueToAngle(startRel, perTurn)
  const aEnd = valueToAngle(endRel, perTurn)
  const laps = span > 0 ? Math.floor(span / perTurn) : 0
  const residual = span > 0 ? span - laps * perTurn : 0
  const fullRing = span > 0 && residual === 0
  const sweep = (residual / perTurn) * TAU
  const collide = !active && valid && chordDistance(r, aStart, aEnd) < COLLISION_PX
  const innerR = r - COLLISION_PX
  const radiusOf = (id: EndId) => (collide && id !== which ? innerR : r)
  const pStart = pointAt(c, c, radiusOf('start'), aStart)
  const pEnd = pointAt(c, c, radiusOf('end'), aEnd)
  const offsetId: EndId | null = collide ? (which === 'start' ? 'end' : 'start') : null
  const tone = kind === 'planned' ? 'secondary' : 'primary'
  const dur = splitDuration(durMs)

  const showVisual = mode === 'visual' && valid

  const handle = (id: EndId) => {
    const c0 = id === 'start' ? s! : e!
    const p = id === 'start' ? pStart : pEnd
    const model = read(id)!
    const name = id === 'start' ? 'Inicio' : 'Fin'
    return (
      <div
        key={id}
        id={ids[id]}
        role="slider"
        tabIndex={0}
        className="cw-dial__handle"
        data-end={id}
        data-tone={tone}
        data-selected={which === id ? 'true' : undefined}
        data-offset={offsetId === id ? 'true' : undefined}
        data-dragging={drag.dragging === id ? 'true' : undefined}
        style={{ left: p.x, top: p.y }}
        aria-label={name}
        aria-valuemin={Math.round(model.min)}
        aria-valuemax={Math.round(model.max)}
        aria-valuenow={Math.round(model.value)}
        aria-valuetext={`${dayLabel(c0)}, ${clockFull(c0, cycle)}`}
        aria-invalid={invalidField(id) || undefined}
        aria-describedby={errors.length || notes.length ? ids.issues : undefined}
        onFocus={() => {
          setSelected(id)
          kb.onFocus()
        }}
        onBlur={kb.onBlur}
        onKeyDown={onKeyDown(id)}
        {...drag.handle(id)}
      >
        <Icon name={id === 'start' ? 'play_arrow' : 'flag'} filled size={22} />
      </div>
    )
  }

  const endpointButton = (id: EndId) => {
    const c0 = id === 'start' ? s : e
    return (
      <button
        key={id}
        type="button"
        className="cw-dial-end"
        aria-pressed={which === id}
        aria-controls={showVisual ? ids[id] : undefined}
        onClick={() => setSelected(id)}
      >
        <Icon name={id === 'start' ? 'play_arrow' : 'flag'} filled={which === id} size={20} />
        <span className="cw-dial-end__label">{id === 'start' ? 'Inicio' : 'Fin'}</span>
        <span className="cw-dial-end__time">{c0 ? clockFull(c0, cycle) : '—'}</span>
      </button>
    )
  }

  const selectedCivil = which === 'start' ? s : e

  return (
    <div className="cw-dial-field" role="group" aria-labelledby={ids.label} data-kind={kind} data-mode={showVisual ? 'visual' : 'manual'}>
      <div className="cw-dial-field__head">
        <span className="field-label" id={ids.label}>
          {label}
        </span>
        <DialToggle
          label="Presentación del intervalo"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'visual', label: 'Reloj visual', icon: 'schedule' },
            { value: 'manual', label: 'Manual', icon: 'edit_calendar' },
          ]}
        />
      </div>

      {showVisual ? (
        <div className="cw-dial" data-kind={kind} data-dragging={drag.dragging ? 'true' : undefined}>
          {!active && (
            <div className="cw-dial-ends" role="group" aria-label="Extremo que mueve el reloj">
              {endpointButton('start')}
              {endpointButton('end')}
            </div>
          )}

          <div className="cw-dial__stage" ref={stageRef}>
            <svg ref={svgRef} className="cw-dial__svg" viewBox={`0 0 ${side} ${side}`} width={side} height={side} aria-hidden="true" focusable="false">
              <circle className="cw-dial__track" cx={c} cy={c} r={r} />
              <DialTicks
                c={c}
                r={r}
                count={60}
                majorEvery={5}
                anchorEvery={15}
                labels={cycle === '12h' ? H12 : H24}
                // The offset handle (44 px) sits on the numeral ring: hide what it would cover.
                occlude={offsetId ? { ...(offsetId === 'start' ? pStart : pEnd), radius: 22 + 12 } : null}
              />
              <SweepArc c={c} r={r} from={aStart} sweep={sweep} fullTurns={laps} fullRing={fullRing} tone={tone} dashed={kind === 'planned'} />
              {offsetId && (
                <g className="cw-dial__leader-group">
                  {(() => {
                    const a = offsetId === 'start' ? aStart : aEnd
                    const real = pointAt(c, c, r, a)
                    const moved = pointAt(c, c, innerR + 22, a)
                    return (
                      <>
                        <line className="cw-dial__leader" x1={real.x} y1={real.y} x2={moved.x} y2={moved.y} />
                        <circle className="cw-dial__anchor" data-tone={tone} cx={real.x} cy={real.y} r={4} />
                      </>
                    )
                  })()}
                </g>
              )}
              {active && (() => {
                const p = pointAt(c, c, r, aEnd)
                return <circle className="cw-dial__now" data-tone={tone} cx={p.x} cy={p.y} r={7} />
              })()}
              <circle className="cw-dial__hit" cx={c} cy={c} r={r} {...drag.track(which)} />
            </svg>

            <div className="cw-dial__center" aria-hidden="true">
              <span className="cw-dial__duration">
                {dur ? (
                  <>
                    {dur.h}
                    <small>h</small> {pad(dur.m)}
                    <small>min</small>
                  </>
                ) : (
                  '—'
                )}
              </span>
              <span className="cw-dial__span">
                {clock(s!, cycle)} → {active ? 'ahora' : clock(e!, cycle)}
              </span>
              {cycle === '12h' && (
                <span className="cw-dial__meridiem">
                  {active ? meridiem(s!) : `${meridiem(s!)} → ${meridiem(e!)}`}
                </span>
              )}
              <span className="cw-dial__badges">
                {active && <span className="cw-dial__badge">En curso</span>}
                {days > 0 && (
                  <span className="cw-dial__badge" data-tone="day">
                    +{days} {days === 1 ? 'día' : 'días'}
                  </span>
                )}
                {laps >= 1 && <span className="cw-dial__badge">{fmtLaps(span / perTurn)}</span>}
              </span>
            </div>

            {handle('start')}
            {!active && handle('end')}
          </div>

          <p className="cw-dial__caption">
            <span>
              {dayLabel(s!)} {clockFull(s!, cycle)} → {active ? 'ahora' : `${dayLabel(e!)} ${clockFull(e!, cycle)}`}
            </span>
            <span className="cw-dial__zone">
              <Icon name="public" size={16} /> {tz}
            </span>
          </p>

          <div className="cw-dial__options">
            <DialToggle
              label="Escala del reloj"
              size="compact"
              value={cycle}
              onChange={setCycle}
              options={[
                { value: '12h', label: '12 h' },
                { value: '24h', label: '24 h' },
              ]}
            />
            <DialToggle
              label="Paso al arrastrar"
              size="compact"
              value={snap}
              onChange={setSnap}
              options={[
                { value: '5', label: '5 min' },
                { value: '15', label: '15 min' },
              ]}
            />
            {cycle === '12h' && selectedCivil && (
              <DialToggle
                label={`Mitad del día del ${which === 'start' ? 'inicio' : 'fin'}`}
                size="compact"
                value={selectedCivil.minutes < 720 ? 'am' : 'pm'}
                onChange={(v) => toggleMeridiem(which, v)}
                options={[
                  { value: 'am', label: 'a. m.' },
                  { value: 'pm', label: 'p. m.' },
                ]}
              />
            )}
          </div>
          <p className="cw-dial-sr" id={ids.summary}>
            {summaryText(start, end)}
          </p>
        </div>
      ) : (
        <div className="cw-dial-manual">
          {mode === 'visual' && !valid && <p className="cw-dial-issue" data-level="note">Completa inicio y fin para usar el reloj visual.</p>}
          <div className="cw-dial-manual__row">
            <label className="field">
              <span className="field-label">Inicio</span>
              <input
                className="input"
                type="datetime-local"
                value={start}
                required
                aria-invalid={invalidField('start') || undefined}
                aria-describedby={errors.length || notes.length ? ids.issues : undefined}
                onChange={(ev) => ev.target.value && onChange({ start: ev.target.value, end })}
              />
            </label>
            <label className="field">
              <span className="field-label">{active ? 'Fin (en curso)' : 'Fin'}</span>
              <input
                className="input"
                type="datetime-local"
                value={end}
                required={!active}
                disabled={active}
                aria-invalid={(!active && invalidField('end')) || undefined}
                aria-describedby={errors.length || notes.length ? ids.issues : undefined}
                onChange={(ev) => ev.target.value && onChange({ start, end: ev.target.value })}
              />
            </label>
          </div>
          {!active && (
            <div className="cw-dial-manual__chips" role="group" aria-label="Alargar el fin">
              {[
                { m: 15, t: '+15m', a: '15 minutos' },
                { m: 30, t: '+30m', a: '30 minutos' },
                { m: 60, t: '+1h', a: '1 hora' },
              ].map((o) => (
                <button
                  key={o.m}
                  type="button"
                  className="cw-chip cw-dial-chip"
                  aria-label={`Sumar ${o.a} al fin`}
                  onClick={() => onChange({ start, end: addCivilMinutes(e ? end : start, o.m) })}
                >
                  <Icon name="more_time" size={18} /> {o.t}
                </button>
              ))}
            </div>
          )}
          <p className="cw-dial-manual__summary">
            <span>
              Duración <strong className="cw-dial__mono">{durMs >= 0 ? fmtDuration(durMs) : '—'}</strong>
            </span>
            {days > 0 && (
              <span className="cw-dial__badge" data-tone="day">
                +{days} {days === 1 ? 'día' : 'días'}
              </span>
            )}
            <span className="cw-dial__zone">
              <Icon name="public" size={16} /> {tz}
            </span>
          </p>
        </div>
      )}

      {(errors.length > 0 || notes.length > 0) && (
        <div className="cw-dial-issues" id={ids.issues}>
          {errors.map((i) => (
            <p key={i.field + i.message} className="cw-dial-issue" data-level="error">
              <Icon name="error" size={18} /> {i.message}
            </p>
          ))}
          {notes.map((i) => (
            <p key={i.field + i.message} className="cw-dial-issue" data-level="note">
              <Icon name="info" size={18} /> {i.message}
            </p>
          ))}
        </div>
      )}

      <p className="cw-dial-sr" role="status" aria-live="polite">
        {announce}
      </p>
    </div>
  )
}
