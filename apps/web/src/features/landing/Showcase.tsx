import { usePublicText } from '../../lib/publicLang'
import { useRef, useState, type PointerEvent } from 'react'
import { Icon } from '../../components/Icon'

const weekFor = (t: ReturnType<typeof usePublicText>) => [
  [t('Lunes', 'Monday'), 9, 2, t('Planificación', 'Planning'), t('Definí las prioridades de la semana.', 'Set priorities for the week.')],
  [t('Martes', 'Tuesday'), 11, 1, t('Lectura', 'Reading'), t('Anoté las ideas principales.', 'Summarized the main ideas.')],
  [t('Miércoles', 'Wednesday'), 10, 3, t('Redacción', 'Writing'), t('Terminé el primer borrador.', 'Completed the first draft.')],
  [t('Jueves', 'Thursday'), 9, 1, t('Revisión', 'Review'), t('Corregí los datos del informe.', 'Corrected the figures in the report.')],
  [t('Viernes', 'Friday'), 12, 2, t('Documentación', 'Documentation'), t('Añadí las fuentes consultadas.', 'Added references.')],
  [t('Sábado', 'Saturday'), 11, 2, t('Presentación', 'Presentation'), t('Preparé las diapositivas.', 'Prepared the slides.')],
  [t('Domingo', 'Sunday'), 10, 1, t('Repaso', 'Rehearsal'), t('Ensayé la presentación.', 'Rehearsed the presentation.')],
] as const
const hour = (h: number) => String(h).padStart(2, '0') + ':00'

/** One illustrative week drives the planner, goal, journal and report together. */
export function Showcase() {
  const t = usePublicText()
  const week = weekFor(t)
  const [day, setDay] = useState(2)
  const [name, start, hours, task, note] = week[day]
  const [matrix, setMatrix] = useState(false)
  const total = week.slice(0, day + 1).reduce((sum, item) => sum + item[2], 0)
  const range = hour(start) + ' – ' + hour(start + hours)

  return (
    <section className="lp-section lp-show" id="funciones">
      <div className="wrap lp-wrap">
        <h2>{t('De la agenda a la bitácora', 'From planner to journal')}</h2>
        <p>{t('Elige un día para ver cuánto tiempo llevó cada tarea de la semana.', 'Choose a day to see how long each task took this week.')}</p>
        <div className="lp-grid" data-visual="">
          <article className="lp-planner">
            <h3>{t('Agenda y metas', 'Planner and goals')}</h3>
            <div className="lp-days" role="group" aria-label={t('Día de la semana', 'Day of the week')}>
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
              <div><strong>{total} {t('de', 'of')} 12 h</strong><div>{t('Meta semanal', 'Weekly goal')}</div></div>
            </div>
          </article>
          <article className="lp-journal">
            <h3>{t('El hilo del día', 'The thread of your day')}</h3>
            <p>{t('Guarda fotos, audios y notas junto a cada actividad.', 'Keep photos, audio and notes with each activity.')}</p>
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
            <h3>{t('Pomodoro a pantalla completa', 'Full-screen Pomodoro')}</h3>
            <p>{t('Elige un ritmo de 25/5, 50/10 o 45/15. Prueba aquí 25 minutos de enfoque y 5 de descanso.', 'Choose 25/5, 50/10 or 45/15. Try 25 minutes of focus and a 5-minute break here.')}</p>
            <a href="#lp-mode">
              {t('Probar el reloj', 'Try the timer')} <Icon name="arrow_upward" size={20} />
            </a>
          </article>
          <article className="lp-report">
            <h3>{t('Reportes', 'Reports')}</h3>
            <p>{t('Clasifica en dos toques y busca tus horas de concentración.', 'Categorize in two taps and find your most focused hours.')}</p>
            <button aria-pressed={matrix} onClick={() => setMatrix(!matrix)}>
              {matrix ? t('Ver resumen', 'Show summary') : t('Ver matriz semanal', 'Show weekly matrix')}<Icon name="swap_horiz" size={20} />
            </button>
            {matrix ? (
              <div className="lp-matrix" role="img" aria-label={t('Matriz semanal por hora. Los bloques de trabajo se concentran entre las 9 y las 14.', 'Weekly matrix by hour. Work sessions cluster between 9 am and 2 pm.')}>
                {week.map(([label, begin, duration]) => (
                  <div key={label}>
                    {Array.from({ length: 24 }, (_, i) => <i key={i} data-active={i >= begin && i < begin + duration} />)}
                  </div>
                ))}
              </div>
            ) : (
              <div className="lp-summary">
                <span>{t('Semana', 'Week')}<strong>12 h</strong></span>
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
  const t = usePublicText()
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
        <span>{t('Empecé hace…', 'Started … ago')}</span>
        <div className="lp-adjust">
          <button onClick={() => shift(-5)} disabled={!minutes} aria-label={t('Restar cinco minutos', 'Subtract five minutes')}><Icon name="remove" /></button>
          <strong className="cw-timer" aria-live="polite">{minutes} min</strong>
          <button onClick={() => shift(5)} disabled={minutes === 60} aria-label={t('Sumar cinco minutos', 'Add five minutes')}><Icon name="add" /></button>
        </div>
        <button className="lp-bookmark" aria-pressed={marked} onClick={() => setMarked(!marked)}>
          <Icon name={marked ? 'bookmark_added' : 'bookmark'} size={18} filled={marked} />
          {marked ? t('Momento marcado', 'Moment marked') : t('Marca este momento', 'Mark this moment')}
        </button>
      </div>
    </div>
  )
}
