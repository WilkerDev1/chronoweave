import type { ReactNode } from 'react'
import { Icon } from '../Icon'
import { TAU, arcPath, pointAt } from './dialMath'

/** Track radius = side/2 − 28, centred in a square viewBox of the rendered size. */
export function dialGeometry(side: number) {
  const c = side / 2
  return { c, r: Math.max(40, c - 28) }
}

export interface DialTicksProps {
  c: number
  r: number
  /** Total tick marks (60). */
  count: number
  /** Every n-th tick is a major tick carrying a numeral. */
  majorEvery: number
  /** Every n-th tick is a bold anchor (12/3/6/9). */
  anchorEvery: number
  labels: string[]
  /** A handle drawn inside the track (offset handle): numerals under it are hidden. */
  occlude?: { x: number; y: number; radius: number } | null
}

/** Minute ticks and numerals, drawn inside the track. */
export function DialTicks({ c, r, count, majorEvery, anchorEvery, labels, occlude }: DialTicksProps) {
  const ticks: ReactNode[] = []
  for (let i = 0; i < count; i++) {
    const a = (i / count) * TAU
    const anchor = i % anchorEvery === 0
    const major = i % majorEvery === 0
    const outer = r - 12
    const inner = outer - (anchor ? 10 : major ? 7 : 4)
    const p0 = pointAt(c, c, outer, a)
    const p1 = pointAt(c, c, inner, a)
    ticks.push(
      <line
        key={i}
        className="cw-dial__tick"
        data-kind={anchor ? 'anchor' : major ? 'major' : undefined}
        x1={p0.x}
        y1={p0.y}
        x2={p1.x}
        y2={p1.y}
      />,
    )
  }
  const nr = r - 34
  const anchorRatio = anchorEvery / majorEvery
  return (
    <g aria-hidden="true">
      {ticks}
      {labels.map((label, i) => {
        const p = pointAt(c, c, nr, (i / labels.length) * TAU)
        if (occlude && Math.hypot(p.x - occlude.x, p.y - occlude.y) < occlude.radius) return null
        return (
          <text
            key={i}
            className="cw-dial__numeral"
            data-kind={i % anchorRatio === 0 ? 'anchor' : undefined}
            x={p.x}
            y={p.y}
            textAnchor="middle"
            dominantBaseline="central"
          >
            {label}
          </text>
        )
      })}
    </g>
  )
}

export interface SweepProps {
  c: number
  r: number
  from: number
  /** Residual sweep in radians within the current lap. */
  sweep: number
  /** Completed laps under the residual arc. */
  fullTurns: number
  /** Exact multiple of a lap: draw one complete ring in the strong ink. */
  fullRing: boolean
  tone: 'primary' | 'secondary'
  dashed?: boolean
}

/** Swept arc with completed laps as a full ring beneath the residual arc. */
export function SweepArc({ c, r, from, sweep, fullTurns, fullRing, tone, dashed }: SweepProps) {
  const common = { 'data-tone': tone, 'data-dashed': dashed ? 'true' : undefined }
  if (fullRing) return <circle className="cw-dial__arc" {...common} cx={c} cy={c} r={r} aria-hidden="true" />
  return (
    <g aria-hidden="true">
      {fullTurns > 0 && <circle className="cw-dial__lap" {...common} cx={c} cy={c} r={r} />}
      {sweep > 1e-6 && <path className="cw-dial__arc" {...common} d={arcPath(c, c, r, from, sweep)} />}
    </g>
  )
}

export interface DialToggleOption<T extends string> {
  value: T
  label: string
  icon?: string
}

/** M3 Expressive segmented toggle with independent aria-pressed buttons. */
export function DialToggle<T extends string>({
  label,
  value,
  options,
  onChange,
  size,
}: {
  label: string
  value: T
  options: DialToggleOption<T>[]
  onChange: (v: T) => void
  size?: 'compact'
}) {
  return (
    <div className="cw-segments cw-dial-toggle" role="group" aria-label={label} data-size={size}>
      {options.map((o) => {
        const on = o.value === value
        return (
          <button key={o.value} type="button" aria-pressed={on} onClick={() => onChange(o.value)}>
            {o.icon ? <Icon name={on ? 'check' : o.icon} size={18} filled={on} /> : on ? <Icon name="check" size={18} /> : null}
            <span>{o.label}</span>
          </button>
        )
      })}
    </div>
  )
}
