// Persistent Express bar (phones, Timers and Agenda): one in-flow region right
// above the navigation bar that replaces the page FAB and the separate live
// dock. Idle: «¿En qué trabajas…?» + a round ▶ that starts a timer in one tap.
// Active: «nombre · +N · hh:mm:ss», Pause/Resume, «Describir otro» and ▶
// «Iniciar otro» (or «Cambiar actividad» when only one timer is allowed).
//
// The bar measures itself into `--cw-dock-height` on .shell so snackbars and
// scroll padding stack above it. It hides behind any modal sheet.

import { useEffect, useMemo, useRef, useState } from 'react'
import '../../styles/express.css'
import { haptic } from '../../lib/haptics'
import { useLookup } from '../../lib/lookup'
import { ARM_MS } from '../../lib/singleTimer'
import { getState, pauseTimer, resumeTimer, showSnack, startTimer, useApp, useNow } from '../../lib/store'
import { elapsedMs } from '../../lib/timer'
import { fmtClock } from '../../lib/time'
import { swatchVar } from '../../lib/colors'
import { Icon } from '../../components/Icon'
import { ActivityMark, markFor } from '../../components/ActivityMark'
import { clearExpressDraft, ExpressComposer, getExpressDraft, useExpressDraft } from './ExpressComposer'
import { openActiveTimer, selectTimer, useLastSelectedTimer } from './ActiveTimerSheet'

/** Taps closer than this on ▶ count as one (the store also dedupes in-flight starts). */
const DOUBLE_TAP_MS = 900

export function ExpressBar({ onShowAll }: { onShowAll: () => void }) {
  const app = useApp()
  const lk = useLookup(app.catalog)
  const draft = useExpressDraft()
  const ref = useRef<HTMLDivElement>(null)
  const [composerOpen, setComposerOpen] = useState(false)
  const [armed, setArmed] = useState(false)
  const lastTap = useRef(0)
  const timers = useMemo(() => [...app.timers].sort((a, b) => a.start_time.localeCompare(b.start_time) || a.id.localeCompare(b.id)), [app.timers])
  const selected = useLastSelectedTimer(timers)
  const current = selected ?? timers[0]
  const now = useNow(1000, timers.length > 0)
  const single = !app.settings.allow_multiple_timers
  const starting = Object.keys(app.busy).some((k) => k.startsWith('start:'))

  // Publish the bar's height for snackbars and scroll padding; count the safe area once (the nav bar owns it).
  useEffect(() => {
    const el = ref.current
    const shell = el?.closest<HTMLElement>('.shell')
    if (!el || !shell) return
    const write = () => shell.style.setProperty('--cw-dock-height', `${Math.ceil(el.getBoundingClientRect().height)}px`)
    write()
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(write)
    ro?.observe(el)
    return () => {
      ro?.disconnect()
      shell.style.removeProperty('--cw-dock-height')
    }
  }, [])

  useEffect(() => {
    if (!armed) return
    const h = setTimeout(() => setArmed(false), ARM_MS)
    return () => clearTimeout(h)
  }, [armed])
  useEffect(() => setArmed(false), [timers.length])

  // The command palette (and other shell actions) can ask for the composer.
  useEffect(() => {
    const onCompose = () => setComposerOpen(true)
    window.addEventListener('cw-express-compose', onCompose)
    return () => window.removeEventListener('cw-express-compose', onCompose)
  }, [])

  const quickStart = async () => {
    const t = Date.now()
    if (starting || t - lastTap.current < DOUBLE_TAP_MS) return
    // One timer at a time: warn first, the second tap switches.
    if (single && timers.length > 0 && !armed) {
      setArmed(true)
      haptic.warning()
      return
    }
    lastTap.current = t
    setArmed(false)
    haptic.confirm()
    // Idle: ▶ starts what the bar shows — the draft typed in the composer (text, project,
    // task, tags) — instead of a blank timer that would leave it behind. Read at the tap.
    const idle = getState().timers.length === 0
    const d = idle ? getExpressDraft() : null
    const description = d?.description.trim() ?? ''
    const fields = d ? { description, project_id: d.project_id, task_id: d.project_id ? d.task_id : null, tag_ids: d.tag_ids } : { description: '' }
    const id = await startTimer({ ...fields, exclusive: false })
    if (!id) return
    if (d && (description || d.project_id || d.tag_ids.length)) clearExpressDraft()
    const start = getState().timers.find((x) => x.id === id)?.start_time ?? null
    selectTimer(id)
    const project = d?.project_id ? lk.projectName(d.project_id) : ''
    const label = description || project || 'Sin descripción'
    showSnack(`Temporizador iniciado · ${label}`, { actionLabel: 'Editar', action: () => openActiveTimer(id, start) })
  }

  const running = current?.state === 'running'
  const name = current ? current.description || lk.quick(current.quick_activity_id)?.name || 'Sin descripción' : ''
  const more = timers.length - 1
  const currentName = timers[0] ? timers[0].description || 'Sin descripción' : ''
  const mark = current ? markFor(lk, current) : null

  return (
    <>
    <div ref={ref} className="cw-express" data-state={current ? 'active' : 'idle'} data-timer={current?.state} role="region" aria-label="Inicio rápido">
      {current ? (
        <>
          <button
            type="button"
            className="cw-express__summary"
            onClick={() => {
              haptic.light()
              openActiveTimer(current.id)
            }}
            aria-haspopup="dialog"
            aria-label={`${name}, ${running ? 'en marcha' : 'en pausa'}, ${fmtClock(elapsedMs(current, now))}. Editar`}
          >
            <span className="cw-express__stripe" style={{ background: swatchVar(lk.swatch(current.project_id)) }} aria-hidden="true" />
            {!mark?.icon && (running ? <span className="live-dot" aria-hidden="true" /> : <span className="pause-bars" aria-hidden="true" />)}
            {mark?.icon && !running && <span className="pause-bars" aria-hidden="true" />}
            <span className="cw-express__text">
              <span className="cw-express__name">
                {mark?.icon && <ActivityMark icon={mark.icon} color={mark.color} size={18} className="cw-inline-mark" />}
                {name}
              </span>
              <span className="cw-timer cw-express__clock" aria-hidden="true">
                {fmtClock(elapsedMs(current, now))}
              </span>
            </span>
          </button>
          {more > 0 && (
            <button type="button" className="cw-express__count cw-metric" onClick={onShowAll} aria-label={`Ver los ${timers.length} temporizadores activos`}>
              +{more > 99 ? '99' : more}
            </button>
          )}
          <span className="cw-express__actions">
            <button
              type="button"
              className="cw-express__icon cw-express__toggle"
              data-state={current.state}
              aria-label={running ? `Pausar ${name}` : `Reanudar ${name}`}
              title={running ? 'Pausar' : 'Reanudar'}
              disabled={app.busy[`${running ? 'pause' : 'resume'}:${current.id}`]}
              onClick={() => {
                if (running) {
                  haptic.light()
                  void pauseTimer(current.id)
                } else {
                  haptic.confirm()
                  void resumeTimer(current.id)
                }
              }}
            >
              {/* Resume never reuses ▶: that glyph always means «new timer». */}
              <Icon name={running ? 'pause' : 'resume'} filled size={22} />
            </button>
            <button
              type="button"
              className="cw-express__icon"
              aria-label="Describir otro"
              title="Describir otro"
              aria-haspopup="dialog"
              onClick={() => {
                haptic.light()
                setComposerOpen(true)
              }}
            >
              <Icon name="edit" size={22} />
            </button>
            <button
              type="button"
              className="cw-express__go"
              data-armed={armed ? 'true' : undefined}
              aria-label={single ? (armed ? `Confirmar: detener «${currentName}» e iniciar otro` : 'Cambiar actividad') : 'Iniciar otro'}
              title={single ? 'Cambiar actividad' : 'Iniciar otro'}
              aria-describedby={armed ? 'cw-express-armed' : undefined}
              disabled={starting}
              onClick={() => void quickStart()}
            >
              <Icon name={single ? 'swap_horiz' : 'play_arrow'} filled size={26} />
            </button>
          </span>
          {armed && (
            <p className="cw-express__hint" id="cw-express-armed" role="status">
              Solo un temporizador a la vez: se detendrá «{currentName}». Toca de nuevo para cambiar.
            </p>
          )}
        </>
      ) : (
        <>
          <button type="button" className="cw-express__field" aria-haspopup="dialog" onClick={() => setComposerOpen(true)}>
            <Icon name="edit" size={20} />
            <span className="cw-express__placeholder" data-draft={draft.description || draft.project_id || draft.tag_ids.length ? 'true' : undefined}>
              {draft.description || (draft.project_id ? lk.projectName(draft.project_id) : draft.tag_ids.length ? draft.tag_ids.map((id) => `#${lk.tagName(id)}`).join(' ') : '¿En qué trabajas…?')}
            </span>
          </button>
          <button
            type="button"
            className="cw-express__go"
            aria-label={draft.description ? `Iniciar «${draft.description}»` : 'Iniciar temporizador'}
            title="Iniciar temporizador"
            disabled={starting}
            onClick={() => void quickStart()}
          >
            <Icon name="play_arrow" filled size={26} />
          </button>
        </>
      )}
    </div>
    {/* Outside the bar: the bar hides behind open dialogs and visibility is inherited. */}
    <ExpressComposer open={composerOpen} onClose={() => setComposerOpen(false)} />
    </>
  )
}
