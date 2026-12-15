import type { CSSProperties } from 'react'

interface Props {
  name: string
  filled?: boolean
  size?: number
  className?: string
  style?: CSSProperties
  label?: string
}

/** Material Symbols Rounded glyph. Decorative unless `label` is given. */
export function Icon({ name, filled, size = 24, className, style, label }: Props) {
  return (
    <span
      className={`material-symbols-rounded cw-icon${className ? ' ' + className : ''}`}
      data-filled={filled ? 'true' : undefined}
      style={{ fontSize: size, ...style }}
      aria-hidden={label ? undefined : true}
      role={label ? 'img' : undefined}
      aria-label={label}
    >
      {name}
    </span>
  )
}
