import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Icon } from '../../components/Icon'
import { projectSwatches, useResolvedTheme } from '../../lib/colors'
import { NO_PROJECT, type DayBucket } from '../../lib/analytics'
import type { Lookup } from '../../lib/lookup'
import { colors } from '../../styles/tokens'
import { fmtDuration, fmtHours, fmtLongDay, fmtMonth, HOUR, parseKey, WEEKDAY_NAMES, WEEKDAY_SHORT, weekdayOfKey } from '../../lib/time'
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

const monthShort = new Intl.DateTimeFormat('es', { month: 'short', timeZone: 'UTC' })
const monthTick = (key: string) => {
  const { y, m } = parseKey(key)
  return monthShort.format(new Date(Date.UTC(y, m - 1, 15))).replace('.', '')
}

/** One-letter weekdays, Sunday first; X is the usual Spanish initial for miércoles. */
const WEEKDAY_INITIAL = ['D', 'L', 'M', 'X', 'J', 'V', 'S']

/** Smallest round step (hours) that covers `hours` with at most three gridline intervals. */
function hourStep(hours: number): number {
  for (const s of [1, 2, 3, 4, 6, 8, 12, 20, 30, 40, 50, 100, 150, 200, 250]) if (hours / s <= 3) return s
  return Math.ceil(hours / 300) * 100
}

/**
 * Stacked bars by project, one per day (or per month in the year view).
 * Colors come from tokens.ts for the resolved theme. Hover, focus or tap reveals
 * date, total and breakdown; with `onPick` a month column opens its days.
 */
export function StackedBars({
  days,
  lk,
  df,
  granularity = 'day',
  onPick,
  height = 212,
}: {
  days: DayBucket[]
  lk: Lookup
  df: DurationFormat
  granularity?: 'day' | 'month'
  onPick?: (key: string) => void
  /** SVG height in px; the wide desktop Resumen aligns it with the distribution column. */
  height?: number
}) {
  const monthly = granularity === 'month'
  const longLabel = (key: string) => (monthly ? fmtMonth(key) : fmtLongDay(key))
  const theme = useResolvedTheme()
  const c = colors[theme]
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  // The hour scale sits on the right, so the bars start flush with the total above.
  const pad = { l: 0, r: 40, t: 10, b: monthly ? 24 : 38 }
  const innerW = width - pad.l - pad.r
  const innerH = height - pad.t - pad.b
  const maxMs = Math.max(HOUR, ...days.map((d) => d.total))
  const stepH = hourStep(maxMs / HOUR)
  const topH = Math.ceil(maxMs / HOUR / stepH) * stepH
  const y = (ms: number) => innerH - (ms / (topH * HOUR)) * innerH
  const slot = innerW / days.length
  const barW = Math.max(4, Math.min(36, slot * 0.62))
  const projectOrder = [...new Set(days.flatMap((d) => [...d.byProject.keys()]))]
  const ink = (pid: string) => projectSwatches[theme][pid === NO_PROJECT ? 'slate' : lk.swatch(pid)]
  // Month view: a tick every few days, always on the 1st and spaced evenly.
  const labelEvery = days.length > 16 ? Math.ceil(days.length / 8) : 1

  return (
    <div className="chart" ref={ref}>
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="xMinYMin meet"
        role="img"
        aria-label={monthly ? 'Horas registradas por mes, apiladas por proyecto' : 'Horas registradas por día, apiladas por proyecto'}
      >
        <g transform={`translate(${pad.l},${pad.t})`}>
          {Array.from({ length: topH / stepH + 1 }, (_, i) => i * stepH).map((h) => (
            <g key={h}>
              <line x1={0} x2={innerW} y1={y(h * HOUR)} y2={y(h * HOUR)} stroke={c.outlineVariant} strokeWidth={1} />
              <text x={innerW + pad.r} y={y(h * HOUR)} dy="0.32em" textAnchor="end" className="chart-tick" fill={c.onSurfaceVariant}>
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
                role={onPick ? 'button' : 'img'}
                aria-label={`${longLabel(d.key)}: ${fmtDuration(d.total, df)}${onPick ? '. Ver sus días' : ''}`}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={() => (onPick ? onPick(d.key) : setHover((h) => (h === i ? null : i)))}
                onKeyDown={(ev) => {
                  if (!onPick || (ev.key !== 'Enter' && ev.key !== ' ')) return
                  ev.preventDefault()
                  onPick(d.key)
                }}
                className="chart-col"
                data-pick={onPick ? 'true' : undefined}
              >
                <rect x={i * slot} y={0} width={slot} height={innerH} fill="transparent" />
                {projectOrder.map((pid) => {
                  const v = d.byProject.get(pid) ?? 0
                  if (!v) return null
                  const y0 = y(acc)
                  acc += v
                  const y1 = y(acc)
                  // Surface separator between stacked segments.
                  return <rect key={pid} x={x} y={y1} width={barW} height={Math.max(1, y0 - y1)} fill={ink(pid)} stroke={c.surfaceContainerLow} strokeWidth={1} rx={3} />
                })}
                {i % labelEvery === 0 &&
                  (monthly ? (
                    <text x={i * slot + slot / 2} y={innerH + 18} textAnchor="middle" className="chart-tick" fill={c.onSurfaceVariant}>
                      {monthTick(d.key)}
                    </text>
                  ) : (
                    <>
                      <text x={i * slot + slot / 2} y={innerH + 17} textAnchor="middle" className="chart-tick" fill={c.onSurfaceVariant}>
                        {WEEKDAY_INITIAL[weekdayOfKey(d.key)]}
                      </text>
                      <text x={i * slot + slot / 2} y={innerH + 32} textAnchor="middle" className="chart-tick" fill={c.onSurface}>
                        {parseKey(d.key).d}
                      </text>
                    </>
                  ))}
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
          <strong>{longLabel(days[hover].key)}</strong>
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

// ---------------------------------------------------------------------------
// Donut
// ---------------------------------------------------------------------------

export interface DonutSlice {
  id: string
  label: string
  value: number
  /** CSS color of the slice (a project swatch token). */
  ink: string
}

const DONUT_R = 92
const DONUT_STROKE = 26

/** Annular sector between two fractions of the turn, starting at 12 o'clock. */
function ringPath(a: number, b: number, outer: number, inner: number): string {
  const at = (f: number, r: number) => {
    const t = f * 2 * Math.PI - Math.PI / 2
    return `${(100 + r * Math.cos(t)).toFixed(3)} ${(100 + r * Math.sin(t)).toFixed(3)}`
  }
  // A full turn has no start point: two half rings instead.
  if (b - a > 0.9999) {
    const circle = (r: number, sweep: 0 | 1) => `M100 ${100 - r}A${r} ${r} 0 1 ${sweep} 100 ${100 + r}A${r} ${r} 0 1 ${sweep} 100 ${100 - r}Z`
    return circle(outer, 1) + circle(inner, 0)
  }
  const large = b - a > 0.5 ? 1 : 0
  return `M${at(a, outer)}A${outer} ${outer} 0 ${large} 1 ${at(b, outer)}L${at(b, inner)}A${inner} ${inner} 0 ${large} 0 ${at(a, inner)}Z`
}

/**
 * Share of each slice as a flat ring; gaps are a stroke in the card's own color. The
 * active slice grows 4 units outwards and `children` (its reading) fills the center.
 * Pointer only: the rows under it are buttons that expose the same selection to everyone.
 */
export function Donut({
  slices,
  activeId,
  label,
  onActive,
  onPick,
  children,
}: {
  slices: DonutSlice[]
  activeId: string | null
  label: string
  onActive: (id: string | null) => void
  onPick: (id: string) => void
  children: ReactNode
}) {
  const sum = slices.reduce((acc, s) => acc + s.value, 0) || 1
  let acc = 0
  return (
    <div className="donut">
      <svg viewBox="0 0 200 200" role="img" aria-label={label} onMouseLeave={() => onActive(null)}>
        {slices.map((s) => {
          const a = acc
          acc += s.value / sum
          const grow = slices.length > 1 && s.id === activeId ? 4 : 0
          return (
            <path
              key={s.id}
              className="donut-slice"
              data-gap={slices.length > 1 ? 'true' : undefined}
              d={ringPath(a, acc, DONUT_R + grow, DONUT_R - DONUT_STROKE)}
              fill={s.ink}
              onMouseEnter={() => onActive(s.id)}
              onClick={() => onPick(s.id)}
            />
          )
        })}
      </svg>
      <div className="donut-center">{children}</div>
    </div>
  )
}

/**
 * 12px proportion bar for a breakdown dominated by one slice (more than 85 %), where a
 * donut would be a single ring. Solid flexible segments separated by the card's own
 * surface; no space reserved for a circle. Pointer only, like the donut: the rows under
 * it are the buttons that expose the same selection to everyone.
 */
export function ProportionBar({
  slices,
  activeId,
  label,
  onActive,
  onPick,
}: {
  slices: DonutSlice[]
  activeId: string | null
  label: string
  onActive: (id: string | null) => void
  onPick: (id: string) => void
}) {
  const shown = slices.filter((s) => s.value > 0)
  return (
    <div className="pbar" role="img" aria-label={label} onMouseLeave={() => onActive(null)}>
      {shown.map((s) => (
        <span
          key={s.id}
          className="pbar-seg"
          data-active={shown.length > 1 && s.id === activeId ? 'true' : undefined}
          style={{ flexGrow: s.value, background: s.ink }}
          onMouseEnter={() => onActive(s.id)}
          onClick={() => onPick(s.id)}
        />
      ))}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Activity matrix
// ---------------------------------------------------------------------------

/**
 * Contribution matrix: one column per week, one row per weekday, stepped warm intensities.
 * `days` starts on the first weekday of the first week; days after `today` stay blank.
 * Hovering or tapping a day reads it out above the matrix.
 */
export function ActivityGrid({ days, today, df }: { days: DayBucket[]; today: string; df: DurationFormat }) {
  const past = days.filter((d) => d.key <= today)
  const [picked, setPicked] = useState<string | null>(null)
  const shown = past.find((d) => d.key === picked) ?? past[past.length - 1]
  const max = Math.max(0, ...past.map((d) => d.total))
  const weeks = Math.ceil(days.length / 7)
  const pick = (t: EventTarget) => {
    const key = (t as HTMLElement).dataset?.day
    if (key) setPicked(key)
  }
  // A month is named over its first column, unless the next name would collide with it.
  const monthAt = Array.from({ length: weeks }, (_, w) => days[w * 7].key.slice(0, 7))
  const starts = monthAt.map((m, w) => w === 0 || m !== monthAt[w - 1])
  const named = (w: number) => starts[w] && !starts[w + 1] && (w > 0 || !starts[w + 2])
  const active = past.filter((d) => d.total > 0)

  return (
    <div className="activity">
      <p className="activity-readout">
        {shown && (
          <>
            {fmtLongDay(shown.key)} <span className="cw-metric">{shown.total ? fmtDuration(shown.total, df) : 'sin registros'}</span>
          </>
        )}
      </p>
      <div
        className="activity-grid"
        style={{ ['--weeks' as string]: weeks }}
        role="img"
        aria-label={`Actividad de las últimas ${weeks} semanas: ${active.length} ${active.length === 1 ? 'día' : 'días'} con registro`}
        onMouseOver={(e) => pick(e.target)}
        onMouseLeave={() => setPicked(null)}
        onClick={(e) => pick(e.target)}
      >
        <span />
        {monthAt.map((m, w) => (
          <span key={m + w} className="activity-month">
            {named(w) ? monthTick(`${m}-01`) : ''}
          </span>
        ))}
        {Array.from({ length: 7 }, (_, r) => [
          <span key={`d${r}`} className="activity-day">
            {WEEKDAY_SHORT[weekdayOfKey(days[r].key)]}
          </span>,
          ...Array.from({ length: weeks }, (_, w) => {
            const d = days[w * 7 + r]
            if (d.key > today) return <span key={d.key} />
            return <span key={d.key} className="heat-cell" data-day={d.key} data-level={levelOf(d.total, max)} data-shown={d.key === shown?.key ? 'true' : undefined} />
          }),
        ])}
      </div>
      <ul className="sr-only">
        {active.map((d) => (
          <li key={d.key}>
            {fmtLongDay(d.key)}: {fmtDuration(d.total, df)}
          </li>
        ))}
      </ul>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Weekday × hour heatmap
// ---------------------------------------------------------------------------

export const levelOf = (v: number, max: number) => (v <= 0 || max <= 0 ? 0 : Math.min(5, Math.max(1, Math.ceil((v / max) * 5))))

/**
 * 7 weekday rows × 24 local-hour columns with five stepped intensities.
 * Weekdays the range has not reached yet are «sin datos» (outlined), distinct from a measured zero.
 */
export function Heatmap({
  data,
  max,
  weekStart,
  df,
  covered,
}: {
  data: number[][]
  max: number
  weekStart: number
  df: DurationFormat
  covered?: boolean[]
}) {
  const hasMissing = !!covered && covered.some((c) => !c)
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
          {hasMissing && (
            <>
              <span className="heat-cell" data-missing="true" /> Sin datos
            </>
          )}
          <span className="heat-cell" data-level="0" /> 0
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
                      {covered && !covered[wd] ? 'Sin datos' : v ? fmtDuration(v, 'clock') : '0:00'}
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
              <HeatRow key={wd} wd={wd} values={data[wd]} max={max} df={df} missing={!!covered && !covered[wd]} />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function HeatRow({ wd, values, max, df, missing }: { wd: number; values: number[]; max: number; df: DurationFormat; missing: boolean }) {
  return (
    <>
      <span className="heat-day">{WEEKDAY_SHORT[wd]}</span>
      {values.map((v, h) => (
        <span
          key={h}
          className="heat-cell"
          data-level={missing ? undefined : levelOf(v, max)}
          data-missing={missing ? 'true' : undefined}
          title={`${WEEKDAY_NAMES[wd]} ${String(h).padStart(2, '0')}:00 · ${missing ? 'sin datos en el rango' : v ? fmtDuration(v, df) : '0 min'}`}
        />
      ))}
    </>
  )
}

export { fmtHours }
