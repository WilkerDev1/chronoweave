import { NO_PROJECT } from '../../lib/analytics'
import type { Lookup } from '../../lib/lookup'
import { addDays, fmtDayMonth, fmtLongDay, fmtWeekdayShort, parseKey } from '../../lib/time'
import type { DurationFormat } from '../../lib/types'
import { ProjectMark } from '../../components/ProjectMark'
import { cellDuration, exactDuration, weekNumberOf, type WeekMatrix } from './desktopReports'

function weekRange(start: string): string {
  const end = addDays(start, 6)
  const a = parseKey(start)
  const b = parseKey(end)
  return a.m === b.m ? `${a.d}–${fmtDayMonth(end)}` : `${fmtDayMonth(start)} – ${fmtDayMonth(end)}`
}

/**
 * «Matriz semanal»: one timesheet per displayed week. Fixed «Proyecto» column, dated
 * days, «Total» on the right and a footer of sums. Days outside the range stay visible,
 * dimmed and empty. Sums are unrounded; only the cells are formatted. Plans excluded.
 */
export function WeeklyMatrix({ weeks, lk, df, today, totalLogged }: { weeks: WeekMatrix[]; lk: Lookup; df: DurationFormat; today: string; totalLogged: number }) {
  const withData = weeks.filter((w) => w.total > 0)
  const grand = withData.reduce((acc, w) => acc + w.total, 0)
  const skipped = weeks.length - withData.length

  if (!withData.length)
    return (
      <p className="muted rd-empty" role="status">
        Sin tiempo registrado en {weeks.length === 1 ? 'esta semana' : 'estas semanas'} con los filtros actuales.
      </p>
    )

  return (
    <div className="rd-matrix">
      {withData.length > 1 && (
        <p className="rd-matrix-sum">
          <span>
            {withData.length} semanas · total <span className="cw-timer">{exactDuration(grand, df)}</span>
          </span>
          {skipped > 0 && (
            <span className="muted">
              {skipped} {skipped === 1 ? 'semana sin registros omitida' : 'semanas sin registros omitidas'}
            </span>
          )}
          {Math.abs(grand - totalLogged) > 999 && <span role="status">Total registrado: {exactDuration(totalLogged, df)}</span>}
        </p>
      )}
      {withData.map((w) => {
        const id = `rd-week-${w.weekStart}`
        return (
          <section key={w.weekStart} className="rd-week" aria-labelledby={id}>
            <h3 id={id} className="rd-week-title">
              <span className="rd-week-num">S{weekNumberOf(w.weekStart)}</span>
              <span>{weekRange(w.weekStart)}</span>
              <span className="cw-timer rd-week-total">{exactDuration(w.total, df)}</span>
            </h3>
            <div className="rd-scroll" role="region" aria-labelledby={id} tabIndex={0}>
              <table className="rd-table rd-table--matrix">
                <thead>
                  <tr>
                    <th scope="col" className="rd-sticky">
                      Proyecto
                    </th>
                    {w.days.map((d) => (
                      <th
                        key={d.key}
                        scope="col"
                        className="rd-num"
                        data-out={d.inRange ? undefined : 'true'}
                        data-today={d.key === today ? 'true' : undefined}
                        title={fmtLongDay(d.key)}
                      >
                        <span className="rd-day">
                          <span>{fmtWeekdayShort(d.key)}</span>
                          <span className="cw-metric">{parseKey(d.key).d}</span>
                        </span>
                        {!d.inRange && <span className="sr-only"> (fuera del periodo)</span>}
                      </th>
                    ))}
                    <th scope="col" className="rd-num rd-total-col">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {w.rows.map((r) => {
                    const none = r.projectId === NO_PROJECT
                    return (
                      <tr key={r.projectId}>
                        <th scope="row" className="rd-sticky">
                          <span className="rd-proj">
                            <ProjectMark swatch={none ? 'slate' : lk.swatch(r.projectId)} size="sm" />
                            <span className="rd-proj-name">{none ? 'Sin proyecto' : lk.projectName(r.projectId)}</span>
                          </span>
                        </th>
                        {r.cells.map((ms, i) => (
                          <td key={w.days[i].key} className="rd-num cw-timer" data-out={w.days[i].inRange ? undefined : 'true'}>
                            {ms > 0 ? cellDuration(ms, df) : <span className="rd-zero" aria-label="Sin tiempo">—</span>}
                          </td>
                        ))}
                        <td className="rd-num rd-total-col cw-timer">{cellDuration(r.total, df)}</td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <th scope="row" className="rd-sticky">
                      Total
                    </th>
                    {w.totals.map((ms, i) => (
                      <td key={w.days[i].key} className="rd-num cw-timer" data-out={w.days[i].inRange ? undefined : 'true'}>
                        {ms > 0 ? cellDuration(ms, df) : <span className="rd-zero" aria-label="Sin tiempo">—</span>}
                      </td>
                    ))}
                    <td className="rd-num rd-total-col cw-timer">{cellDuration(w.total, df)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>
        )
      })}
    </div>
  )
}
