import type { ReactNode } from 'react'
import { Icon } from './Icon'

export function EmptyState({ icon, title, body, action }: { icon: string; title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <Icon name={icon} size={40} />
      <h3>{title}</h3>
      {body && <p>{body}</p>}
      {action}
    </div>
  )
}
