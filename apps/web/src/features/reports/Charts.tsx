import { useLayoutEffect, useRef, useState } from 'react'
import { Icon } from '../../components/Icon'
import { projectSwatches, useResolvedTheme } from '../../lib/colors'
import { NO_PROJECT, type DayBucket } from '../../lib/analytics'
import type { Lookup } from '../../lib/lookup'
import { colors } from '../../styles/tokens'
import { fmtDuration, fmtHours, fmtLongDay, fmtWeekdayShort, HOUR, parseKey, WEEKDAY_NAMES, WEEKDAY_SHORT } from '../../lib/time'
import type { DurationFormat } from '../../lib/types'

/**
 * Measures the container before first paint and tracks it afterwards. The
 * chart never imposes an intrinsic width on its grid track (that fed back into
 * the measurement and pushed a 390px phone layout to 672px); it starts at
 * `min(containerWidth, 640)` and the SVG also scales through its viewBox.
 */
function useWidth<T extends HTMLElement>(): [React.RefObject<T>, number] {
  const ref = useRef<T>(null)
  const [w, setW] = useState(() => (typeof window !== 'undefined' ? Math.min(640, Math.max(240, window.innerWidth - 64)) : 320))
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = (width: number) => width > 0 && setW(Math.max(240, Math.floor(width)))
    measure(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([e]) => measure(e.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, w]
}

/** Daily stacked bars by project. Colors come from tokens.ts for the resolved theme. */
export function StackedBars({ days, lk, df }: { days: DayBucket[]; lk: Lookup; df: DurationFormat }) {
  const theme = useResolvedTheme()
  const c = colors[theme]
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const height = 240
  const pad = { l: 44, r: 8, t: 12, b: 28 }
  const innerW = width - pad.l - pad.r
  const innerH = height - pad.t - pad.b
  const maxMs = Math.max(HOUR, ...days.map((d) => d.total))
  const stepH = maxMs > 10 * HOUR ? 4 : maxMs > 4 * HOUR ? 2 : 1
  const topH = Math.ceil(maxMs / HOUR / stepH) * stepH
  const y = (ms: number) => innerH - (ms / (topH * HOUR)) * innerH
  const slot = innerW / days.length
  const barW = Math.max(4, Math.min(36, slot * 0.62))
  const projectOrder = [...new Set(days.flatMap((d) => [...d.byProject.keys()]))]
  const ink = (pid: string) => projectSwatches[theme][pid === NO_PROJECT ? 'slate' : lk.swatch(pid)]
  const labelEvery = days.length > 16 ? Math.ceil(days.length / 10) : 1

  return (
    <div className="chart" ref={ref}>
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="xMinYMin meet"
        role="img"
        aria-label="Horas registradas por día, apiladas por proyecto"
      >
        <g transform={`translate(${pad.l},${pad.t})`}>
          {Array.from({ length: topH / stepH + 1 }, (_, i) => i * stepH).map((h) => (
            <g key={h}>
              <line x1={0} x2={innerW} y1={y(h * HOUR)} y2={y(h * HOUR)} stroke={c.outlineVariant} strokeWidth={1} />
              <text x={-8} y={y(h * HOUR)} dy="0.32em" textAnchor="end" className="chart-tick" fill={c.onSurfaceVariant}>
                {h} h
              </text>
            </g>
          ))}
          {days.map((d, i) => {
            const x = i * slot + (slot - barW) / 2
            let acc = 0
            return (
              <g
                key={d.key}
                tabIndex={0}
                role="img"
                aria-label={`${fmtLongDay(d.key)}: ${fmtDuration(d.total, df)}`}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                className="chart-col"
              >
                <rect x={i * slot} y={0} width={slot} height={innerH} fill="transparent" />
                {d.total === 0 && <rect x={x} y={innerH - 2} width={barW} height={2} fill={c.outlineVariant} />}
                {projectOrder.map((pid) => {
                  const v = d.byProject.get(pid) ?? 0
                  if (!v) return null
                  const y0 = y(acc)
                  acc += v
                  const y1 = y(acc)
                  // Surface separator between stacked segments.
                  return <rect key={pid} x={x} y={y1} width={barW} height={Math.max(1, y0 - y1)} fill={ink(pid)} stroke={c.surface} strokeWidth={1} rx={2} />
                })}
                {i % labelEvery === 0 && (
                  <text x={i * slot + slot / 2} y={innerH + 18} textAnchor="middle" className="chart-tick" fill={c.onSurfaceVariant}>
                    {days.length > 10 ? parseKey(d.key).d : fmtWeekdayShort(d.key)}
                  </text>
                )}
              </g>
            )
          })}
        </g>
      </svg>
      {hover !== null && days[hover] && (
        <div
          className="chart-tip"
          role="tooltip"
          style={{ left: Math.max(0, Math.min(width - 200, pad.l + hover * slot + slot / 2 - 100)) }}
        >
          <strong>{fmtLongDay(days[hover].key)}</strong>
          <span className="cw-metric">{fmtDuration(days[hover].total, df)}</span>
          <ul>
            {[...days[hover].byProject.entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([pid, v]) => (
                <li key={pid}>
                  <span className="tip-swatch" style={{ background: ink(pid) }} />
                  {lk.projectName(pid === NO_PROJECT ? null : pid)} <span className="cw-metric">{fmtDuration(v, df)}</span>
                </li>
              ))}
            {days[hover].total === 0 && <li className="muted">Sin registros</li>}
          </ul>
        </div>
      )}
    </div>
  )
}

const levelOf = (v: number, max: number) => (v <= 0 || max <= 0 ? 0 : Math.min(5, Math.max(1, Math.ceil((v / max) * 5))))

/** 7 weekday rows × 24 local-hour columns with five stepped intensities. */
export function Heatmap({ data, max, weekStart, df }: { data: number[][]; max: number; weekStart: number; df: DurationFormat }) {
  const [asTable, setAsTable] = useState(false)
  const rows = Array.from({ length: 7 }, (_, i) => (weekStart + i) % 7)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [overflowing, setOverflowing] = useState(false)

  // The swipe hint only appears while the 24 hours do not fit.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const check = () => setOverflowing(el.scrollWidth > el.clientWidth + 1)
    check()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [asTable])
  return (
    <div className="heatmap-wrap">
      <div className="heatmap-head">
        <div className="heat-legend" aria-hidden="true">
          <span className="heat-cell" data-level="0" /> Sin datos
          {[1, 2, 3, 4, 5].map((l) => (
            <span key={l} className="heat-cell" data-level={l} />
          ))}
          Más
        </div>
        <button type="button" className="cw-chip" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
          {asTable ? <Icon name="check" size={18} /> : <Icon name="table" size={18} />} Ver como tabla
        </button>
      </div>
      {overflowing && (
        <p className="heat-hint muted small">
          <Icon name="swipe_left" size={18} /> Desliza para ver más horas
        </p>
      )}
      {asTable ? (
        <div className="table-scroll" ref={scrollRef} tabIndex={0} role="region" aria-label="Tabla de tiempo por día y hora">
          <table className="data-table">
            <caption className="sr-only">Tiempo registrado por día de la semana y hora local</caption>
            <thead>
              <tr>
                <th scope="col" className="sticky-col">
                  Día
                </th>
                {Array.from({ length: 24 }, (_, h) => (
                  <th key={h} scope="col">
                    {String(h).padStart(2, '0')}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((wd) => (
                <tr key={wd}>
                  <th scope="row" className="sticky-col">
                    {WEEKDAY_NAMES[wd]}
                  </th>
                  {data[wd].map((v, h) => (
                    <td key={h} className="cw-metric">
                      {v ? fmtDuration(v, 'clock') : '—'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="table-scroll heat-scroll" ref={scrollRef} tabIndex={0} role="region" aria-label="Mapa de calor, desplazable horizontalmente">
          <div className="heatmap" role="img" aria-label="Mapa de calor de productividad por día y hora. Usa «Ver como tabla» para los valores.">
            <span />
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} className="heat-hour">
                {h % 3 === 0 ? String(h).padStart(2, '0') : ''}
              </span>
            ))}
            {rows.map((wd) => (
              <HeatRow key={wd} wd={wd} values={data[wd]} max={max} df={df} />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function HeatRow({ wd, values, max, df }: { wd: number; values: number[]; max: number; df: DurationFormat }) {
  return (
    <>
      <span className="heat-day">{WEEKDAY_SHORT[wd]}</span>
      {values.map((v, h) => (
        <span key={h} className="heat-cell" data-level={levelOf(v, max)} title={`${WEEKDAY_NAMES[wd]} ${String(h).padStart(2, '0')}:00 · ${v ? fmtDuration(v, df) : 'sin datos'}`} />
      ))}
    </>
  )
}

export { fmtHours }
