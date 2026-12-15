import { Component, type ErrorInfo, type ReactNode } from 'react'
import { storage } from '../lib/storage'
import { Icon } from './Icon'

interface Props {
  children: ReactNode
  /** `app` fills the viewport (last line of defence); `section` stays inside the shell. */
  variant?: 'app' | 'section'
  /** Any change (e.g. the current route) clears a caught error. */
  resetKey?: unknown
  label?: string
}

interface State {
  error: Error | null
}

/**
 * Catches render-time crashes so an unexpected payload never leaves a blank
 * page. Offers a reload and a reset of the local snapshot (`cw.cache.v1`).
 * The session and the offline outbox are kept, so no pending work is lost.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[cw] Error de interfaz capturado', error, info.componentStack)
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  private reload = () => {
    location.reload()
  }

  private clearCache = () => {
    storage.clearLocalCache()
    location.reload()
  }

  private retry = () => this.setState({ error: null })

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const app = this.props.variant !== 'section'
    return (
      <div className="error-boundary" data-variant={app ? 'app' : 'section'} role="alert" aria-live="assertive">
        <div className="error-card cw-card">
          <span className="error-card-icon" aria-hidden="true">
            <Icon name="error" size={32} />
          </span>
          <h2>{this.props.label ? `No se pudo mostrar ${this.props.label}` : 'Algo salió mal'}</h2>
          <p>
            La aplicación encontró un dato inesperado y detuvo esta vista para protegerte. Tus registros siguen a salvo: los cambios
            pendientes de sincronizar se conservan.
          </p>
          <details className="error-card-details">
            <summary>Detalles técnicos</summary>
            <code>{error.message || String(error)}</code>
          </details>
          <div className="error-card-actions">
            {!app && (
              <button type="button" className="cw-button" data-tone="tonal" onClick={this.retry}>
                <Icon name="refresh" size={20} /> Reintentar
              </button>
            )}
            <button type="button" className="cw-button" data-tone="tonal" onClick={this.clearCache}>
              <Icon name="delete_sweep" size={20} /> Limpiar caché local
            </button>
            <button type="button" className="cw-button" onClick={this.reload}>
              <Icon name="restart_alt" size={20} /> Recargar
            </button>
          </div>
        </div>
      </div>
    )
  }
}
