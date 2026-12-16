import { usePublicText } from '../../lib/publicLang'
import { memo, useEffect, useLayoutEffect, useRef, useState, type RefCallback } from 'react'
import { Icon } from '../../components/Icon'
import { useMotion } from './motion'

// Only the case turns. The minute scale remains anchored to twelve.
const points = Array.from({ length: 384 }, (_, i) => {
  const a = i * Math.PI / 192
  return { a, x: Math.cos(a), y: Math.sin(a) }
})

function rim(t: number) {
  const rotation = t * Math.PI / 45
  const amplitude = 6 + 2.5 * Math.sin(t)
  const phase = .55 * Math.sin(.62 * t)
  return points.map(({ a, x, y }, i) => {
    const r = 286 + Math.cos(16 * (a - rotation) + phase) * amplitude + Math.cos(8 * a + .79 * t) * 1.8
    return (i ? 'L' : 'M') + (300 + x * r).toFixed(2) + ' ' + (300 + y * r).toFixed(2)
  }).join('') + 'Z'
}

const initialRim = rim(0)
function turn(node: SVGPathElement, t: number) {
  node.setAttribute('d', rim(t))
}

const Bezel = memo(function Bezel({ path }: { path: RefCallback<SVGPathElement> }) {
  return (
    <svg className="lp-bezel" viewBox="0 0 600 600" aria-hidden="true">
      <path fill="var(--case)" ref={path} d={initialRim} />
      <circle cx="300" cy="300" r="265" fill="var(--cw-surface)" />
      <g fill="none" stroke="currentColor">
        <circle cx="300" cy="300" r="274" opacity=".5" />
        <circle cx="300" cy="300" r="255" opacity=".35" />
        {Array.from({ length: 120 }, (_, i) => (
          <path key={i} transform={`rotate(${i * 3} 300 300)`} d={`M300 53v${i % 10 ? 9 : 20}`}
            strokeWidth={i % 10 ? 1.5 : 4} opacity={i % 10 ? .55 : 1} strokeLinecap="round" />
        ))}
      </g>
    </svg>
  )
})

const digits = (seconds: number) => [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')

export function PomodoroDemo() {
  const t = usePublicText()
  const [rest, setRest] = useState(false)
  const duration = (rest ? 5 : 25) * 60_000
  const [remaining, setRemaining] = useState(duration)
  const [deadline, setDeadline] = useState<number | null>(() => Date.now() + duration)
  const [expanded, setExpanded] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const enlarge = useRef<HTMLButtonElement>(null)
  const running = deadline !== null
  const path = useMotion(turn, running ? 'running' : remaining === duration ? 'idle' : 'paused')
  const progress = remaining / duration
  const mode = rest ? t('Descanso', 'Break') : t('Enfoque', 'Focus')

  useEffect(() => {
    if (deadline === null) return
    let timeout: number
    const tick = () => {
      clearTimeout(timeout)
      if (document.hidden) return
      const left = Math.max(0, deadline - Date.now())
      setRemaining(left)
      if (!left) setDeadline(null)
      else timeout = window.setTimeout(tick, left % 1000 || 1000)
    }
    tick()
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearTimeout(timeout)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [deadline])

  useLayoutEffect(() => {
    if (expanded) dialog.current?.showModal()
  }, [expanded])

  function toggle() {
    if (deadline === null) {
      if (!remaining) setRemaining(duration)
      setDeadline(Date.now() + (remaining || duration))
    } else {
      setRemaining(Math.max(0, deadline - Date.now()))
      setDeadline(null)
    }
  }

  function reset(changeMode = false) {
    setDeadline(null)
    if (changeMode) setRest(!rest)
    setRemaining(changeMode ? (rest ? 25 : 5) * 60_000 : duration)
  }

  const dial = (
    <div className="lp-dial" data-sage={rest}>
      <Bezel path={path} />
      <svg className="lp-arc" viewBox="0 0 600 600" aria-hidden="true" fill="none" strokeWidth="13" strokeLinecap="round">
        <g transform="rotate(120 300 300)">
          <circle cx="300" cy="300" r="207" pathLength="360" stroke="var(--cw-surface-container-highest)" strokeDasharray="300 360" />
          {progress > 0 && <circle cx="300" cy="300" r="207" pathLength="360" stroke="currentColor" strokeDasharray={`${300 * progress} 360`} />}
          <circle cx="507" cy="300" r="11" fill="currentColor" stroke="var(--cw-surface)" strokeWidth="4" transform={`rotate(${300 * progress} 300 300)`} />
        </g>
      </svg>
      <div className="lp-face">
        <button id="lp-mode" className="lp-mode" onClick={() => reset(true)} aria-label={rest ? t('Descanso. Cambiar a enfoque de 25 minutos', 'Break. Switch to 25 minutes of focus') : t('Enfoque. Cambiar a descanso de 5 minutos', 'Focus. Switch to a 5-minute break')}>
          <Icon name={rest ? 'local_cafe' : 'filter_vintage'} filled size={19} />{mode}<Icon name="swap_horiz" size={18} />
        </button>
        <span role="timer" className="cw-timer">{digits(Math.ceil(remaining / 1000))}</span>
        <div className="lp-controls">
          <button aria-label={t('Reiniciar Pomodoro', 'Reset Pomodoro')} onClick={() => reset()}><Icon name="replay" /></button>
          <button className="lp-play" onClick={toggle} aria-label={running ? t('Pausar Pomodoro', 'Pause Pomodoro') : (remaining && remaining < duration ? t('Reanudar Pomodoro', 'Resume Pomodoro') : t('Iniciar Pomodoro', 'Start Pomodoro'))}>
            <Icon name={running ? 'pause' : 'play_arrow'} filled size={36} />
          </button>
          <button ref={enlarge} aria-label={expanded ? t('Salir de pantalla completa', 'Exit full screen') : t('Pantalla completa', 'Full screen')} onClick={() => expanded ? dialog.current?.close() : setExpanded(true)}>
            <Icon name={expanded ? 'fullscreen_exit' : 'fullscreen'} />
          </button>
        </div>
      </div>
      <span className="lp-phase" role="status">{!remaining ? t('Fin', 'Finished') : running ? t('En marcha', 'Running') : remaining < duration ? t('En pausa', 'Paused') : 'Pomodoro'}</span>
    </div>
  )
  return (
    <div className="lp-instrument" data-visual="">
      {!expanded && dial}
      <dialog className="lp-full" ref={dialog} aria-label={t('Pomodoro en pantalla completa', 'Full-screen Pomodoro')} onClose={() => {
        setExpanded(false)
        requestAnimationFrame(() => enlarge.current?.focus())
      }}>{expanded && dial}</dialog>
    </div>
  )
}
