import { useRef, useState, type PointerEvent } from 'react'
import { Icon } from '../../components/Icon'

const week = [
  ['Lunes', 9, 2, 'Planificación', 'Definí las prioridades de la semana.'],
  ['Martes', 11, 1, 'Lectura', 'Anoté las ideas principales.'],
  ['Miércoles', 10, 3, 'Redacción', 'Terminé el primer borrador.'],
  ['Jueves', 9, 1, 'Revisión', 'Corregí los datos del informe.'],
  ['Viernes', 12, 2, 'Documentación', 'Añadí las fuentes consultadas.'],
  ['Sábado', 11, 2, 'Presentación', 'Preparé las diapositivas.'],
  ['Domingo', 10, 1, 'Repaso', 'Ensayé la presentación.'],
] as const
const hour = (h: number) => String(h).padStart(2, '0') + ':00'

/** One illustrative week drives the planner, goal, journal and report together. */
export function Showcase() {
  const [day, setDay] = useState(2)
  const [name, start, hours, task, note] = week[day]
  const [matrix, setMatrix] = useState(false)
  const total = week.slice(0, day + 1).reduce((sum, item) => sum + item[2], 0)
  const range = hour(start) + ' – ' + hour(start + hours)

  return (
    <section className="lp-section lp-show" id="funciones">
      <div className="wrap lp-wrap">
        <h2>De la agenda a la bitácora</h2>
        <p>Elige un día para ver cuánto tiempo llevó cada tarea de la semana.</p>
        <div className="lp-grid" data-visual="">
          <article className="lp-planner">
            <h3>Agenda y metas</h3>
            <div className="lp-days" role="group" aria-label="Día de la semana">
              {week.map(([label, begin, duration], i) => (
                <button key={label} aria-pressed={i === day} onClick={() => setDay(i)}>
                  {label.slice(0, 3)}<span className="sr-only">{label.slice(3)}, {duration} h</span>
                  <span className="lp-block" style={{ top: (begin - 8) * 14 + 28 + 'px', height: duration * 14 }} />
                </button>
              ))}
            </div>
            <div className="lp-row" aria-live="polite">
              <div><strong>{name}</strong><div>{range}</div></div>
              <svg viewBox="0 0 60 60" aria-hidden="true">
                <circle cx="30" cy="30" r="24" />
                <circle cx="30" cy="30" r="24" pathLength="12" strokeDasharray={`${total} 12`} transform="rotate(-90 30 30)" />
              </svg>
              <div><strong>{total} de 12 h</strong><div>Meta semanal</div></div>
            </div>
          </article>
          <article className="lp-journal">
            <h3>El hilo del día</h3>
            <p>Guarda fotos, audios y notas junto a cada actividad.</p>
            <div className="lp-thread" aria-hidden="true">
              {Array.from({ length: 96 }, (_, i) => (
                <i key={i} data-active={i >= start * 4 && i < (start + hours) * 4} />
              ))}
            </div>
            <div className="lp-scale" aria-hidden="true">{[0, 6, 12, 18, 24].map(h => <span key={h}>{hour(h)}</span>)}</div>
            <div className="lp-entry">
              <strong>{task}</strong><span>{range}</span>
              <Icon name="image" size={20} /><Icon name="graphic_eq" size={20} />
            </div>
            <p>{note}</p>
          </article>
          <article className="lp-focus">
            <h3>Pomodoro a pantalla completa</h3>
            <p>Elige un ritmo de 25/5, 50/10 o 45/15. Prueba aquí 25 minutos de enfoque y 5 de descanso.</p>
            <a href="#lp-mode">
              Probar el reloj <Icon name="arrow_upward" size={20} />
            </a>
          </article>
          <article className="lp-report">
            <h3>Reportes</h3>
            <p>Clasifica en dos toques y busca tus horas de concentración.</p>
            <button aria-pressed={matrix} onClick={() => setMatrix(!matrix)}>
              {matrix ? 'Ver resumen' : 'Ver matriz semanal'}<Icon name="swap_horiz" size={20} />
            </button>
            {matrix ? (
              <div className="lp-matrix" role="img" aria-label="Matriz semanal por hora. Los bloques de trabajo se concentran entre las 9 y las 14.">
                {week.map(([label, begin, duration]) => (
                  <div key={label}>
                    {Array.from({ length: 24 }, (_, i) => <i key={i} data-active={i >= begin && i < begin + duration} />)}
                  </div>
                ))}
              </div>
            ) : (
              <div className="lp-summary">
                <span>Semana<strong>12 h</strong></span>
                <span>{name}<strong>{hours} h</strong></span>
              </div>
            )}
          </article>
        </div>
      </div>
    </section>
  )
}

export function Watch() {
  const [minutes, setMinutes] = useState(10)
  const [marked, setMarked] = useState(false)
  const shift = (amount: number) => setMinutes(m => Math.max(0, Math.min(60, m + amount)))
  const lastTick = useRef(0)
  const tickAt = (event: PointerEvent<SVGCircleElement>) => {
    const box = event.currentTarget.ownerSVGElement!.getBoundingClientRect()
    const angle = Math.atan2(event.clientX - box.x - box.width / 2, box.y + box.height / 2 - event.clientY)
    return Math.round(angle * 30 / Math.PI)
  }
  return (
    <div className="lp-wrist" data-visual="">
      <div className="lp-watch">
        <svg viewBox="0 0 300 300" aria-hidden="true">
          {Array.from({ length: 60 }, (_, i) => (
            <path key={i} d={i % 5 ? 'M150 6v5' : 'M150 6v10'} strokeWidth="2.5"
              transform={`rotate(${i * 6} 150 150)`} stroke={i >= 60 - minutes ? 'var(--cw-primary-fixed-dim)' : 'var(--cw-outline)'} />
          ))}
          <circle cx="150" cy="12" r="5" fill="var(--cw-primary-fixed-dim)" transform={`rotate(${-minutes * 6} 150 150)`} />
          <circle className="lp-crown" cx="150" cy="150" r="134" fill="none" stroke="transparent" strokeWidth="32"
            onPointerDown={event => {
              event.currentTarget.setPointerCapture(event.pointerId)
              lastTick.current = tickAt(event)
            }}
            onPointerMove={event => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
              const tick = tickAt(event)
              // Turning left adds elapsed minutes, even across the angle discontinuity.
              shift((lastTick.current - tick + 90) % 60 - 30)
              lastTick.current = tick
            }}
          />
        </svg>
        <Icon name="avg_pace" filled size={28} />
        <span>Empecé hace…</span>
        <div className="lp-adjust">
          <button onClick={() => shift(-5)} disabled={!minutes} aria-label="Restar cinco minutos"><Icon name="remove" /></button>
          <strong className="cw-timer" aria-live="polite">{minutes} min</strong>
          <button onClick={() => shift(5)} disabled={minutes === 60} aria-label="Sumar cinco minutos"><Icon name="add" /></button>
        </div>
        <button className="lp-bookmark" aria-pressed={marked} onClick={() => setMarked(!marked)}>
          <Icon name={marked ? 'bookmark_added' : 'bookmark'} size={18} filled={marked} />
          {marked ? 'Momento marcado' : 'Marca este momento'}
        </button>
      </div>
    </div>
  )
}
