import { useMemo } from 'react'
import { swatchVar } from '../../lib/colors'
import type { Lookup } from '../../lib/lookup'
import { navigateWithIntent } from '../../lib/navigation'
import { describeScope, goalMatchesEntry, scopeIdentity } from '../../lib/scope'
import { fmtDuration } from '../../lib/time'
import type { DurationFormat, Goal, TimeEntry } from '../../lib/types'
import { ActivityMark } from '../../components/ActivityMark'
import { Icon } from '../../components/Icon'
import { activeGoals, progressRatio, useLiveGoalProgress } from '../catalog/scopeActions'
import { unionMs, type DaySlice } from './dayThread'
import '../../styles/wave5-front-b.css'

/** How many goals the closing shows at most. */
export const CLOSING_GOALS_MAX = 3

/**
 * Active goals that moved forward today (any of today's logged slices counts
 * toward them), most advanced today first, at most three.
 */
export function goalsProgressedToday(goals: Goal[], slices: readonly DaySlice[], entries: ReadonlyMap<string, TimeEntry>): Array<{ goal: Goal; todayMs: number }> {
  const out: Array<{ goal: Goal; todayMs: number }> = []
  for (const goal of activeGoals(goals)) {
    const mine = slices.filter((s) => {
      const e = entries.get(s.entryId)
      return !!e && e.kind === 'logged' && goalMatchesEntry(goal, e)
    })
    const ms = unionMs(mine)
    if (ms > 0) out.push({ goal, todayMs: ms })
  }
  return out.sort((a, b) => b.todayMs - a.todayMs).slice(0, CLOSING_GOALS_MAX)
}

/** «Metas que avanzaron hoy» inside «Cierre del día»: identity, live share and today's time; a tap opens Metas. */
export function ClosingGoals({ items, lk, df }: { items: Array<{ goal: Goal; todayMs: number }>; lk: Lookup; df: DurationFormat }) {
  const goals = useMemo(() => items.map((i) => i.goal), [items])
  const live = useLiveGoalProgress(goals)
  if (!items.length) return null
  return (
    <div className="w5b-closing-goals">
      <p className="w5b-closing-goals-title">
        <Icon name="flag" size={18} /> Metas que avanzaron hoy
      </p>
      <ul>
        {items.map(({ goal, todayMs }) => {
          const p = live[goal.id]
          const pct = Math.round(progressRatio(p) * 100)
          const identity = scopeIdentity(goal, lk)
          const scope = describeScope(goal, lk)
          return (
            <li key={goal.id}>
              <button
                type="button"
                className="w5b-closing-goal"
                style={{ ['--w5b-ink' as string]: swatchVar(identity.swatch) }}
                aria-label={`${goal.name}: ${p ? `${pct} %` : 'sin progreso'}, hoy ${fmtDuration(todayMs, df)}. Ver en Metas`}
                onClick={() => navigateWithIntent({ route: 'goals', highlightGoalId: goal.id })}
              >
                {identity.icon ? <ActivityMark icon={identity.icon} color={identity.color ?? undefined} size={18} /> : <span className="w5b-dot" aria-hidden="true" />}
                <span className="w5b-closing-goal-main">
                  <span className="w5b-closing-goal-name">{goal.name}</span>
                  <span className="w5b-closing-goal-scope">{scope.short}</span>
                </span>
                <span className="w5b-goal-bar" aria-hidden="true">
                  <span style={{ inlineSize: `${Math.min(100, pct)}%` }} />
                </span>
                <span className="w5b-closing-goal-val cw-metric">
                  {p ? `${pct} %` : '—'} · +{fmtDuration(todayMs, df)}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
