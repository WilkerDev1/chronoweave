import { useMemo } from 'react'
import { NO_PROJECT } from '../../lib/analytics'
import { swatchVar } from '../../lib/colors'
import { haptic } from '../../lib/haptics'
import type { Lookup } from '../../lib/lookup'
import { navigateWithIntent } from '../../lib/navigation'
import { canonicalFilter, compactFilter, describeScope, scopeIdentity } from '../../lib/scope'
import { useApp } from '../../lib/store'
import { fmtDuration } from '../../lib/time'
import type { DurationFormat, GoalFilter } from '../../lib/types'
import { ActivityMark } from '../../components/ActivityMark'
import { Icon } from '../../components/Icon'
import { goalsForSelection, progressRatio, useLiveGoalProgress } from '../catalog/scopeActions'
import '../../styles/wave5-front-b.css'

/** Goals list stays short: the rest is one tap away in Metas. */
const MAX_GOALS = 4

/**
 * Goal filter equivalent to the report's filter, or null when a goal cannot
 * express it (several projects, or «Sin proyecto»). Tags match any of them,
 * like the report.
 */
export function reportCreateFilter(projectIds: string[], tagIds: string[]): GoalFilter | null {
  if (projectIds.includes(NO_PROJECT) || projectIds.length > 1) return null
  return compactFilter(canonicalFilter({ project_id: projectIds[0] ?? null, tag_ids: tagIds, tag_match: 'any' }))
}

/**
 * «Metas de este filtro»: active goals whose scope fits inside the report's
 * project / tag selection, with live progress, and «Crear meta con este filtro».
 */
export function ReportGoals({ projectIds, tagIds, lk, df }: { projectIds: string[]; tagIds: string[]; lk: Lookup; df: DurationFormat }) {
  const app = useApp()
  const realProjects = useMemo(() => projectIds.filter((id) => id !== NO_PROJECT), [projectIds])
  const goals = useMemo(
    () => (projectIds.includes(NO_PROJECT) && !realProjects.length ? [] : goalsForSelection(app.goals, realProjects, tagIds, lk)),
    [app.goals, projectIds, realProjects, tagIds, lk],
  )
  const live = useLiveGoalProgress(goals)
  const createFilter = reportCreateFilter(projectIds, tagIds)
  const filtered = projectIds.length > 0 || tagIds.length > 0
  const shown = goals.slice(0, MAX_GOALS)
  const filterText = createFilter ? describeScope(createFilter, lk).short : null

  return (
    <section className="report-section w5b-report-goals" aria-labelledby="w5b-report-goals-title">
      <header className="w5b-report-goals-head">
        <h2 id="w5b-report-goals-title" className="report-section-title">
          <Icon name="flag" size={20} /> {filtered ? 'Metas de este filtro' : 'Metas activas'}
          <span className="cw-metric w5b-count">{goals.length}</span>
        </h2>
        <button
          type="button"
          className="cw-button w5b-create-goal"
          data-tone="tonal"
          disabled={!createFilter}
          title={createFilter ? undefined : 'Una meta abarca un solo proyecto: deja uno (o ninguno) en el filtro.'}
          onClick={() => {
            if (!createFilter) return
            haptic.light()
            navigateWithIntent({ route: 'goals', createFilter })
          }}
        >
          <Icon name="add" size={18} /> Crear meta con este filtro
        </button>
      </header>
      {!createFilter && <p className="w5b-report-goals-note">Una meta abarca un solo proyecto y no puede contar «Sin proyecto»: deja uno en el filtro para crearla.</p>}
      {shown.length === 0 ? (
        <p className="w5b-report-goals-empty">
          {filtered ? `Ninguna meta activa cuenta ${filterText ? `«${filterText}»` : 'este filtro'}.` : 'Aún no tienes metas activas.'}
        </p>
      ) : (
        <ul className="w5b-report-goals-list">
          {shown.map((g) => {
            const p = live[g.id]
            const pct = Math.round(progressRatio(p) * 100)
            const identity = scopeIdentity(g, lk)
            const scope = describeScope(g, lk)
            return (
              <li key={g.id}>
                <button
                  type="button"
                  className="w5b-report-goal"
                  style={{ ['--w5b-ink' as string]: swatchVar(identity.swatch) }}
                  aria-label={`${g.name}: ${p ? `${pct} %` : 'sin progreso'}. ${scope.aria}. Ver en Metas`}
                  onClick={() => navigateWithIntent({ route: 'goals', highlightGoalId: g.id })}
                >
                  {identity.icon ? <ActivityMark icon={identity.icon} color={identity.color ?? undefined} size={18} /> : <span className="w5b-dot" aria-hidden="true" />}
                  <span className="w5b-report-goal-main">
                    <span className="w5b-report-goal-name">{g.name}</span>
                    <span className="w5b-report-goal-scope">{scope.short}</span>
                  </span>
                  <span className="w5b-goal-bar" aria-hidden="true">
                    <span style={{ inlineSize: `${Math.min(100, pct)}%` }} />
                  </span>
                  <span className="w5b-report-goal-val cw-metric">
                    {p ? `${fmtDuration(p.actual_seconds * 1000, df)} / ${fmtDuration(p.target_seconds * 1000, df)}` : `Objetivo ${fmtDuration(g.target_seconds * 1000, df)}`}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {goals.length > MAX_GOALS && (
        <a className="text-btn w5b-report-goals-all" href="#/objetivos">
          Ver {goals.length - MAX_GOALS} más en Metas <Icon name="arrow_forward" size={18} />
        </a>
      )}
    </section>
  )
}
