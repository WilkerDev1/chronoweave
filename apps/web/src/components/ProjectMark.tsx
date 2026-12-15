import { SWATCH_GLYPHS, swatchVar, type ProjectColor } from '../lib/colors'

/** Project identity: colored stripe + shape glyph, never hue alone. */
export function ProjectMark({ swatch, name, size = 'md' }: { swatch: ProjectColor; name?: string; size?: 'sm' | 'md' }) {
  return (
    <span className={`project-mark project-mark--${size}`} style={{ color: swatchVar(swatch) }} title={name}>
      <span aria-hidden="true">{SWATCH_GLYPHS[swatch]}</span>
    </span>
  )
}

export function ProjectLabel({ swatch, name, task }: { swatch: ProjectColor; name: string; task?: string }) {
  return (
    <span className="project-label">
      <ProjectMark swatch={swatch} />
      <span className="project-label-name">{name}</span>
      {task && <span className="project-label-task">· {task}</span>}
    </span>
  )
}
