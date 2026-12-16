import { useState } from 'react'
import { NO_PROJECT, type Report } from '../../lib/analytics'
import { haptic } from '../../lib/haptics'
import type { Lookup } from '../../lib/lookup'
import type { DurationFormat } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { ProjectMark } from '../../components/ProjectMark'
import { exactDuration } from './desktopReports'

const percent = (share: number) => (share > 0 && share < 0.01 ? '<1 %' : `${Math.round(share * 100)} %`)
const rowTotal = (ms: number, df: DurationFormat) => (ms > 0 && ms < 60_000 ? '<1 min' : exactDuration(ms, df))

/** Full-width project → task drill-down with duration and share of «Total registrado». */
export function BreakdownTable({ report, lk, df }: { report: Report; lk: Lookup; df: DurationFormat }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set())
  const sum = Math.max(1, report.totalLogged)
  const all = report.projects.length > 0 && report.projects.every((p) => open.has(p.id))
  const toggle = (id: string) => {
    haptic.light()
    setOpen((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }

  return (
    <section className="report-section rd-breakdown" aria-labelledby="rd-breakdown-title">
      <div className="rd-section-head">
        <h2 id="rd-breakdown-title" className="report-section-title">
          <Icon name="account_tree" size={20} /> Desglose por proyecto y tarea
        </h2>
        {report.projects.length > 1 && (
          <button
            type="button"
            className="cw-button btn-outline rd-expand-all"
            onClick={() => (setOpen(all ? new Set() : new Set(report.projects.map((p) => p.id))), haptic.light())}
          >
            <Icon name={all ? 'unfold_less' : 'unfold_more'} size={20} /> {all ? 'Plegar todo' : 'Desplegar todo'}
          </button>
        )}
      </div>
      <div className="rd-scroll" role="region" aria-labelledby="rd-breakdown-title" tabIndex={0}>
        <table className="rd-table rd-table--breakdown">
          <thead>
            <tr>
              <th scope="col">Proyecto / tarea</th>
              <th scope="col" className="rd-num">
                Duración
              </th>
              <th scope="col" className="rd-num">
                %
              </th>
            </tr>
          </thead>
          <tbody>
            {report.projects.map((p) => {
              const none = p.id === NO_PROJECT
              const name = none ? 'Sin proyecto' : lk.projectName(p.id)
              const expanded = open.has(p.id)
              return [
                <tr key={p.id} className="rd-bd-project">
                  <th scope="row">
                    <button type="button" className="rd-bd-toggle" aria-expanded={expanded} onClick={() => toggle(p.id)}>
                      <Icon name={expanded ? 'expand_less' : 'expand_more'} size={20} />
                      <ProjectMark swatch={none ? 'slate' : lk.swatch(p.id)} size="sm" />
                      <span className="rd-proj-name">{name}</span>
                      <span className="muted rd-bd-count">
                        {p.children.length} {p.children.length === 1 ? 'tarea' : 'tareas'}
                      </span>
                    </button>
                  </th>
                  <td className="rd-num cw-timer">{rowTotal(p.ms, df)}</td>
                  <td className="rd-num cw-metric">
                    <span className="rd-share">
                      <span className="rd-share-track" aria-hidden="true">
                        <span className="rd-share-fill" style={{ inlineSize: `${Math.min(100, (p.ms / sum) * 100)}%` }} />
                      </span>
                      {percent(p.ms / sum)}
                    </span>
                  </td>
                </tr>,
                ...(expanded
                  ? p.children.map((t) => (
                      <tr key={`${p.id}/${t.id}`} className="rd-bd-task">
                        <th scope="row">
                          <span className="rd-bd-task-name">{t.id === NO_PROJECT ? 'Sin tarea' : lk.taskName(t.id) || 'Tarea eliminada'}</span>
                        </th>
                        <td className="rd-num cw-timer">{rowTotal(t.ms, df)}</td>
                        <td className="rd-num cw-metric muted">{percent(t.ms / sum)}</td>
                      </tr>
                    ))
                  : []),
              ]
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total registrado</th>
              <td className="rd-num cw-timer">{exactDuration(report.totalLogged, df)}</td>
              <td className="rd-num cw-metric">100 %</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  )
}
