import { useId, useState } from 'react'
import { haptic } from '../../lib/haptics'
import { makeLookup } from '../../lib/lookup'
import { storage } from '../../lib/storage'
import { getState, useApp } from '../../lib/store'
import { todayKey } from '../../lib/time'
import type { Goal, GoalProgress } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { pomodoroView } from '../deck/pomodoro'
import { usePomodoro } from '../deck/Pomodoro'
import { navigateWithIntent } from '../../lib/navigation'
import { setPomodoroDraft, setPomodoroSuggestion, usePomodoroConfig } from '../deck/pomodoroState'
import { goalFocusMinutes, prepareFocus } from './prepareFocus'

/** Focuses «Iniciar enfoque» once the Pomodoro tab renders (routes mount lazily). Never presses it. */
function focusStartWhenReady() {
  let tries = 0
  const attempt = () => {
    const el = document.querySelector<HTMLElement>('.cw-pomo__primary')
    if (el) el.focus({ preventScroll: false })
    else if (++tries < 40) requestAnimationFrame(attempt)
  }
  requestAnimationFrame(attempt)
}

/**
 * «Completar con X min de enfoque»: prepares the next Pomodoro block (a one-off
 * suggestion; the saved preset is never overwritten) with what the goal still lacks and opens Timers on «Iniciar enfoque». Shown only for active daily or
 * weekly goals with 5:00–1:30:00 left. Re-validated at the tap; when a Pomodoro is in
 * course or paused, or the scope is gone, it explains why and changes nothing.
 */
export function GoalFocusChip({ goal, progress, variant = 'row' }: { goal: Goal; progress?: GoalProgress; variant?: 'row' | 'hero' }) {
  const { settings } = useApp()
  const config = usePomodoroConfig()
  // Session and linked entry only; the view state is recomputed at the tap.
  const pomo = usePomodoro(0)
  const [blocked, setBlocked] = useState<string | null>(null)
  const msgId = useId()
  const minutes = goalFocusMinutes(goal, progress, todayKey(settings.timezone))
  if (minutes == null) return null

  const prepare = () => {
    // Re-read everything at the tap: progress, catalog and the Pomodoro state may have moved.
    const s = getState()
    const g = s.goals.find((x) => x.id === goal.id) ?? goal
    const lk = makeLookup(s.catalog)
    const r = prepareFocus(g, s.progress[g.id], {
      config,
      // Transient: the block gets the goal's minutes, the saved preset stays untouched.
      setConfig: (c) => setPomodoroSuggestion({ focus_seconds: c.focus_seconds, goalId: g.id, goalName: g.name }),
      setDraft: setPomodoroDraft,
      setUi: (k, v) => storage.setUi(k, v),
      open: () => {
        navigateWithIntent({ route: 'deck', tab: 'pomodoro' })
        focusStartWhenReady()
      },
      catalog: { project: (id) => lk.project(id), task: (id) => lk.task(id), tag: (id) => lk.tag(id) },
      pomodoroState: pomo.session ? pomodoroView(pomo.session, pomo.entry, Date.now(), config).state : null,
      today: todayKey(s.settings.timezone),
    })
    if (r.ok) {
      setBlocked(null)
      haptic.confirm()
    } else {
      setBlocked(r.message)
      haptic.warning()
    }
  }

  return (
    <div className="goal-focus" data-variant={variant}>
      <button type="button" className="goal-focus-chip" aria-describedby={blocked ? msgId : undefined} onClick={prepare}>
        <Icon name="center_focus_strong" size={20} />
        <span>
          Completar con <span className="cw-metric">{minutes}</span> min de enfoque
        </span>
      </button>
      <p id={msgId} className="goal-focus-msg" role="status" aria-live="polite">
        {blocked && (
          <>
            <Icon name="pause_circle" size={18} />
            <span>{blocked}</span>
          </>
        )}
      </p>
    </div>
  )
}
