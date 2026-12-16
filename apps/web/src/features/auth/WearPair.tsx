import { useCallback, useEffect, useRef, useState } from 'react'
import { api, auth, errorMessage, isNetworkError, isUnexpectedResponse } from '../../lib/api'
import type { WearPairCode } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { WatchStatusCard } from './WatchStatus'

/** `status`: a watch is already linked. `pair`: the six-digit code. `sent`: the code went over Bluetooth. */
export type WearView = 'status' | 'pair' | 'sent'

/** Six digits grouped 3+3, leading zeros preserved. Never logged. */
export function formatPairCode(code: string): string {
  const digits = code.replace(/\D/g, '').padStart(6, '0').slice(-6)
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

function pairFailure(e: unknown): string {
  if (isNetworkError(e)) return 'No pudimos conectar con el servidor. Comprueba la conexión y vuelve a intentarlo.'
  if (isUnexpectedResponse(e)) return 'El servidor no respondió como esperábamos. Vuelve a intentarlo.'
  return errorMessage(e)
}

/** Seconds left until `expiresAt`, recomputed from the wall clock (never from mount time). */
function secondsLeft(expiresAt: string | undefined, now: number): number {
  if (!expiresAt) return 0
  const t = Date.parse(expiresAt)
  return Number.isFinite(t) ? Math.max(0, Math.floor((t - now) / 1000)) : 0
}

interface Props {
  open: boolean
  onClose: () => void
  onOpenSettings?: () => void
  view?: WearView
  /** From `status`: link one more watch. */
  onPairAnother?: () => void
  /** From `status`: Mi cuenta › Dispositivos. */
  onManage?: () => void
}

export function WearPairDialog({ open, onClose, onOpenSettings, view = 'pair', onPairAnother, onManage }: Props) {
  const pairing = view === 'pair'
  const local = auth.mode !== 'remote'
  const [pair, setPair] = useState<WearPairCode | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  // Each open (and each regenerate) gets a ticket; older answers are dropped.
  const ticket = useRef(0)

  const generate = useCallback(async () => {
    const mine = ++ticket.current
    setLoading(true)
    setError(null)
    setPair(null)
    try {
      const next = await api.wearPairCreate()
      if (mine !== ticket.current) return
      if (!next || typeof next.code !== 'string' || typeof next.expires_at !== 'string') throw new Error('El servidor no respondió como esperábamos. Vuelve a intentarlo.')
      setNow(Date.now())
      setPair(next)
    } catch (e) {
      if (mine !== ticket.current) return
      setPair(null)
      setError(pairFailure(e))
    } finally {
      if (mine === ticket.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open && pairing && !local) {
      setNow(Date.now())
      void generate()
    } else {
      ticket.current++
      setPair(null)
      setError(null)
      setLoading(false)
    }
  }, [open, pairing, local, generate])

  const remaining = secondsLeft(pair?.expires_at, now)
  const expired = !!pair && remaining === 0

  // Tick only while a live code is on screen; recompute on return to foreground.
  useEffect(() => {
    if (!open || !pair || expired) return
    const tick = () => setNow(Date.now())
    tick()
    const id = setInterval(tick, 1000)
    const vis = () => document.visibilityState === 'visible' && tick()
    document.addEventListener('visibilitychange', vis)
    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', vis)
    }
  }, [open, pair, expired])

  const mm = Math.floor(remaining / 60)
  const ss = String(remaining % 60).padStart(2, '0')

  if (local) {
    return (
      <Sheet
        open={open}
        onClose={onClose}
        title="Vincular reloj Wear OS"
        footer={
          <>
            <button type="button" className="cw-button" data-tone="tonal" onClick={onClose}>
              Cancelar
            </button>
            {onOpenSettings && (
              <button
                type="button"
                className="cw-button"
                onClick={() => {
                  onClose()
                  onOpenSettings()
                }}
              >
                <Icon name="settings" size={20} /> Abrir ajustes
              </button>
            )}
          </>
        }
      >
        <div className="pair pair--local">
          <span className="pair-glyph" aria-hidden="true">
            <Icon name="watch_off" size={32} />
          </span>
          <p className="pair-title">Conecta un servidor para vincular tu reloj</p>
          <p className="muted">
            Ahora usas ChronoWeave solo en este dispositivo. El reloj sincroniza a través de un servidor: conéctate a uno desde Ajustes y vuelve aquí para obtener el código.
          </p>
        </div>
      </Sheet>
    )
  }

  if (!pairing) {
    return (
      <Sheet
        open={open}
        onClose={onClose}
        title="Reloj Wear OS"
        footer={
          <button type="button" className="cw-button" data-tone="tonal" onClick={onClose}>
            Listo
          </button>
        }
      >
        {view === 'sent' ? (
          <div className="pair">
            <span className="pair-glyph" aria-hidden="true">
              <Icon name="bluetooth_connected" size={32} />
            </span>
            <p className="pair-title">Código enviado al reloj cercano</p>
            <p className="muted">Termina la vinculación en el reloj.</p>
          </div>
        ) : (
          <WatchStatusCard onPairAnother={onPairAnother} onManage={onManage} />
        )}
      </Sheet>
    )
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Vincular reloj Wear OS"
      footer={
        <>
          <button type="button" className="cw-button" data-tone="tonal" onClick={onClose}>
            Cancelar
          </button>
          {(expired || error) && (
            <button type="button" className="cw-button" onClick={() => void generate()} disabled={loading}>
              <Icon name="refresh" size={20} /> Regenerar
            </button>
          )}
        </>
      }
    >
      <div className="pair">
        <p>
          En el reloj abre ChronoWeave y elige <strong>Vincular con código</strong>. Escribe estos seis dígitos:
        </p>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : (
          <output
            className="pair-code cw-timer"
            aria-label={pair ? (expired ? 'Código caducado' : `Código ${pair.code.split('').join(' ')}`) : 'Generando código'}
            aria-disabled={expired || undefined}
            data-expired={expired ? 'true' : undefined}
            data-loading={!pair ? 'true' : undefined}
          >
            {pair ? formatPairCode(pair.code) : '··· ···'}
          </output>
        )}
        {pair && (
          <p className="pair-expiry">
            {expired ? (
              <span role="status">El código caducó. Pulsa Regenerar para obtener otro.</span>
            ) : (
              <>
                Caduca en <span className="cw-timer">{mm}:{ss}</span>
              </>
            )}
          </p>
        )}
        <p className="muted small">El vínculo se confirma cuando el reloj lo acepta. Tras vincularlo verás tus actividades fijadas en la muñeca.</p>
      </div>
    </Sheet>
  )
}
