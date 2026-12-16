// The Pomodoro dial: a fluted M3 bezel, sixty minute marks and an arc that
// unwinds with the time left. Bezel and marks never move; the arc and its tip
// are recomputed every second from real elapsed time (no CSS loops).

import { memo, type ReactNode } from 'react'
import { Icon } from '../../components/Icon'
import { PHASE_LABEL, fmtCountdown, ringProgress, ringTone, type PomodoroView } from './pomodoro'

const C = 300
/** Arc radius and its opening: 300° of travel, open at six o'clock for the round label. */
const ARC_R = 207
const ARC_SPAN = 300
const ARC_START = 120

const polar = (deg: number, r: number) => {
  const a = (deg * Math.PI) / 180
  return `${(C + Math.sin(a) * r).toFixed(1)} ${(C - Math.cos(a) * r).toFixed(1)}`
}

/** Sixteen soft flutes: the «cookie» silhouette. */
const RIM =
  Array.from({ length: 480 }, (_, i) => {
    const deg = i * 0.75
    return `${i ? 'L' : 'M'}${polar(deg, 288 + Math.cos((16 * deg * Math.PI) / 180) * 7)}`
  }).join('') + 'Z'

/** Sixty marks, one per minute: twelve hours long, forty-eight short. */
const marks = (major: boolean) =>
  Array.from({ length: 60 }, (_, i) => i)
    .filter((i) => (i % 5 === 0) === major)
    .map((i) => `M${polar(i * 6, 248)}L${polar(i * 6, major ? 228 : 238)}`)
    .join('')
const MAJOR = marks(true)
const MINOR = marks(false)

const Bezel = memo(function Bezel() {
  return (
    <svg className="cw-horo__bezel" viewBox="0 0 600 600" aria-hidden="true" focusable="false">
      <path className="cw-horo__rim" d={RIM} />
      <circle className="cw-horo__face" cx={C} cy={C} r={265} />
      <circle className="cw-horo__line" cx={C} cy={C} r={274} />
      <circle className="cw-horo__line" cx={C} cy={C} r={256} />
      <path className="cw-horo__minor" d={MINOR} />
      <path className="cw-horo__major" d={MAJOR} />
    </svg>
  )
})

/** «Enfoque», «Descanso corto»…; the ready state already speaks about the next focus. */
export const phaseLabel = (v: PomodoroView) => PHASE_LABEL[v.phase === 'idle' ? 'focus' : v.phase]

/** Copper is also the ready color: the dial announces the focus about to start. */
export const viewTone = (v: PomodoroView) => {
  const t = ringTone(v.state)
  return t === 'neutral' ? 'primary' : t
}

export interface PomodoroRingProps {
  view: PomodoroView
  /** Spoken state. Without it the dial is a decorative preview. */
  stateText?: string
  /** Ready only: the phase pill turns the dial to the next duration. */
  onCycle?: () => void
  /** Spoken name of that pill («Enfoque 25/5. Cambiar duración»). */
  cycleLabel?: string
  /** Round buttons framed inside the dial. */
  controls?: ReactNode
}

export function PomodoroRing({ view: v, stateText, onCycle, cycleLabel, controls }: PomodoroRingProps) {
  const left = 1 - ringProgress(v)
  const sweep = ARC_SPAN * left
  const paused = v.state === 'focus_paused' || v.state === 'break_paused'
  const onBreak = v.phase === 'short_break' || v.phase === 'long_break'
  const pill = (
    <span className="cw-horo__pill">
      {paused ? <span className="pause-bars" aria-hidden="true" /> : <Icon name={onBreak ? 'local_cafe' : 'filter_vintage'} filled size={18} />}
      {phaseLabel(v)}
      {onCycle && <Icon name="swap_horiz" size={18} />}
    </span>
  )
  return (
    <div
      className="cw-horo"
      data-tone={viewTone(v)}
      data-long={v.remainingMs >= 3_600_000 ? 'true' : undefined}
      data-preview={controls ? undefined : 'true'}
      aria-hidden={stateText ? undefined : true}
    >
      <Bezel />
      <svg className="cw-horo__dial" viewBox="0 0 600 600" aria-hidden="true" focusable="false">
        <g transform={`rotate(${ARC_START} ${C} ${C})`}>
          <circle className="cw-horo__track" cx={C} cy={C} r={ARC_R} pathLength={360} strokeDasharray={`${ARC_SPAN} 360`} />
          {left > 0 && <circle className="cw-horo__arc" cx={C} cy={C} r={ARC_R} pathLength={360} strokeDasharray={`${sweep.toFixed(2)} 360`} />}
          <g className="cw-horo__hand" style={{ transform: `rotate(${sweep.toFixed(2)}deg)` }}>
            <circle className="cw-horo__tip" cx={C + ARC_R} cy={C} r={12} />
          </g>
        </g>
      </svg>
      <div className="cw-horo__center">
        {onCycle ? (
          <button type="button" className="cw-horo__mode" aria-label={cycleLabel} title="Cambiar duración" onClick={onCycle}>
            {pill}
          </button>
        ) : (
          <span className="cw-horo__mode">{pill}</span>
        )}
        <span
          className="cw-horo__clock cw-timer"
          role={stateText ? 'timer' : undefined}
          aria-live={stateText ? 'off' : undefined}
          aria-label={stateText ? `${phaseLabel(v)}, ronda ${v.ordinal} de ${v.perLong}. ${stateText}. Quedan ${fmtCountdown(v.remainingMs)}` : undefined}
        >
          {fmtCountdown(v.remainingMs)}
        </span>
        {controls && <div className="cw-horo__controls">{controls}</div>}
      </div>
      <span className="cw-horo__round cw-metric" aria-hidden="true">
        {paused ? 'En pausa' : `Ronda ${v.ordinal}/${v.perLong}`}
      </span>
    </div>
  )
}
