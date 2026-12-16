// The Pomodoro ring: a warm track and an arc that fills with the time already
// done. Recomputed every second from real elapsed time (no CSS loops).

import { PHASE_LABEL, fmtCountdown, ringDash, ringProgress, ringTone, type PomodoroView } from './pomodoro'

const SIZE = 240
const STROKE = 12
const R = (SIZE - STROKE) / 2

/** «Enfoque», «Descanso corto»…; the ready state already speaks about the next focus. */
export const phaseLabel = (v: PomodoroView) => PHASE_LABEL[v.phase === 'idle' ? 'focus' : v.phase]

/** Copper is also the ready color: the cap announces the focus about to start. */
export const viewTone = (v: PomodoroView) => {
  const t = ringTone(v.state)
  return t === 'neutral' ? 'primary' : t
}

export function PomodoroRing({ view: v, stateText }: { view: PomodoroView; stateText?: string }) {
  const dash = ringDash(R, ringProgress(v))
  const paused = v.state === 'focus_paused' || v.state === 'break_paused'
  return (
    <div
      className="cw-pomo__ring"
      data-tone={viewTone(v)}
      data-long={v.remainingMs >= 3_600_000 ? 'true' : undefined}
      role={stateText ? 'timer' : undefined}
      aria-live={stateText ? 'off' : undefined}
      aria-hidden={stateText ? undefined : true}
      aria-label={stateText ? `${phaseLabel(v)}, ronda ${v.ordinal} de ${v.perLong}. ${stateText}. Quedan ${fmtCountdown(v.remainingMs)}` : undefined}
    >
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true" focusable="false">
        <circle className="cw-pomo__track" cx={SIZE / 2} cy={SIZE / 2} r={R} strokeWidth={STROKE} />
        <circle
          className="cw-pomo__arc"
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={R}
          strokeWidth={STROKE}
          strokeLinecap="round"
          strokeDasharray={dash.length}
          strokeDashoffset={dash.offset}
          transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
        />
      </svg>
      <div className="cw-pomo__center" aria-hidden="true">
        <span className="cw-pomo__phase">
          {paused && <span className="pause-bars" />}
          {phaseLabel(v)}
        </span>
        <span className="cw-pomo__clock cw-timer">{fmtCountdown(v.remainingMs)}</span>
        <span className="cw-pomo__round cw-metric">
          Ronda {v.ordinal}/{v.perLong}
        </span>
      </div>
    </div>
  )
}
