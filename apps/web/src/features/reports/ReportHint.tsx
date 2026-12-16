import { useMemo, useRef, useState } from 'react'
import { NO_PROJECT, type Report } from '../../lib/analytics'
import { haptic } from '../../lib/haptics'
import { navigateWithIntent } from '../../lib/navigation'
import { findEntry, getState, showSnack } from '../../lib/store'
import { dayKey, fmtDuration } from '../../lib/time'
import type { DurationFormat, TimeEntry } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { ClassifySheet } from './ClassifySheet'
import { deriveReportHint, groupUnassigned, unassignedEntryIds, type ClassifyGroup, type HintScope } from './reportHint'

/**
 * One local, actionable hint under «Total registrado», from the report's own range,
 * zone and filters: significant unassigned time first («Clasificar»), otherwise the
 * longest continuous block («Ver en Agenda»). Nothing without logged time.
 */
export function ReportHint({
  entries,
  report,
  from,
  to,
  projectIds,
  tagIds,
  df,
  fallbackFocusId,
}: {
  entries: TimeEntry[]
  report: Report
  from: number
  to: number
  projectIds: string[]
  tagIds: string[]
  df: DurationFormat
  /** Element focused when the hint is gone after closing the sheet. */
  fallbackFocusId: string
}) {
  const [groups, setGroups] = useState<ClassifyGroup[] | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const scope = useMemo<HintScope>(() => ({ from, to, projectIds, tagIds }), [from, to, projectIds, tagIds])
  const unassigned = report.projects.find((p) => p.id === NO_PROJECT)?.ms ?? 0
  const hint = useMemo(
    () => deriveReportHint(entries, report.totalLogged, unassigned, { ...scope, now: Date.now() }),
    [entries, report.totalLogged, unassigned, scope],
  )

  const classify = () => {
    const now = Date.now()
    const frozen = { ...scope, now }
    // Freeze the IDs (and their groups) as they are now: the list never jumps while applying.
    setGroups(groupUnassigned(entries, unassignedEntryIds(entries, frozen), frozen))
    haptic.light()
  }

  const locate = (entryId: string, start: number) => {
    const e = findEntry(entryId)
    if (!e) {
      showSnack('Ese registro ya no está disponible.')
      return
    }
    haptic.light()
    // Agenda jumps to the block's day (local to the account's zone) and opens it in the editor.
    const at = Number.isFinite(start) ? start : Date.parse(e.start_time)
    navigateWithIntent({ route: 'calendar', dateKey: dayKey(at, getState().settings.timezone), editEntryId: entryId })
  }

  const closeSheet = () => {
    setGroups(null)
    // The sheet restores focus to the hint; when it vanished (all classified), go to the total.
    requestAnimationFrame(() => {
      if (btn.current && document.contains(btn.current)) return
      document.getElementById(fallbackFocusId)?.focus({ preventScroll: false })
    })
  }

  return (
    <>
      {hint && (
        <button
          ref={btn}
          type="button"
          className="report-hint"
          data-kind={hint.kind}
          onClick={() => (hint.kind === 'classify' ? classify() : locate(hint.entryId, hint.start))}
          aria-haspopup={hint.kind === 'classify' ? 'dialog' : undefined}
        >
          <Icon name={hint.kind === 'classify' ? 'folder_open' : 'timer'} size={20} className="report-hint-icon" />
          <span className="report-hint-text">
            {hint.kind === 'classify' ? (
              <>
                <span className="cw-metric">{fmtDuration(hint.ms, df)}</span> sin proyecto
              </>
            ) : (
              <>
                Tu bloque más largo fue de <span className="cw-metric">{fmtDuration(hint.ms, df)}</span>
              </>
            )}
          </span>
          <span className="report-hint-action">
            <span aria-hidden="true">· </span>
            {hint.kind === 'classify' ? 'Clasificar' : 'Ver en Agenda'}
            <Icon name="chevron_right" size={20} />
          </span>
        </button>
      )}
      <ClassifySheet open={groups !== null} groups={groups ?? EMPTY} df={df} onClose={closeSheet} />
    </>
  )
}

const EMPTY: ClassifyGroup[] = []
