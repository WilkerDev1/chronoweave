import { useEffect, useRef, useState } from 'react'
import { haptic } from '../../lib/haptics'
import { relativeTime } from '../../lib/time'
import { refreshWatch, syncWatchNow, useWatchStatus } from '../../lib/watch'
import { Icon } from '../../components/Icon'

const RESULT = {
  sent: 'Enviado al reloj.',
  server: 'Todo al día en el servidor. El reloj lo recibe en su próxima sincronización.',
  failed: 'No se pudo sincronizar. Comprueba la conexión y vuelve a intentarlo.',
} as const

/** A watch is already linked: who it is, when it last synced and one main action. */
export function WatchStatusCard({ onPairAnother, onManage }: { onPairAnother?: () => void; onManage?: () => void }) {
  const w = useWatchStatus()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<keyof typeof RESULT | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    void refreshWatch(true)
    return () => {
      mounted.current = false
    }
  }, [])

  const sync = async () => {
    haptic.confirm()
    setBusy(true)
    setResult(null)
    const r = await syncWatchNow().catch(() => 'failed' as const)
    if (r === 'failed') haptic.error()
    if (!mounted.current) return
    setBusy(false)
    setResult(r)
  }

  const last = w.lastSyncAt ? `Última sync ${relativeTime(w.lastSyncAt)}` : null
  const title = w.nearby ? `${w.name ?? 'Reloj'} · Conectado` : ['Reloj vinculado', last].filter(Boolean).join(' · ')
  const detail = [w.nearby ? last : w.name, w.count > 1 ? `${w.count} relojes en tu cuenta` : null].filter(Boolean).join(' · ')

  return (
    <div className="watch-status" data-nearby={w.nearby ? 'true' : undefined}>
      <div className="watch-status__head">
        <span className="watch-status__glyph" aria-hidden="true">
          <Icon name="watch" size={24} filled />
          <span className="watch-dot" />
        </span>
        <div className="watch-status__copy">
          <p className="watch-status__title">{title}</p>
          {detail && <p className="muted small">{detail}</p>}
        </div>
      </div>
      <button type="button" className="cw-button watch-status__sync" onClick={() => void sync()} disabled={busy}>
        <Icon name="sync" size={20} /> {busy ? 'Sincronizando…' : 'Sincronizar ahora'}
      </button>
      <p className="watch-status__result small" role="status" data-tone={result === 'failed' ? 'error' : undefined}>
        {result && RESULT[result]}
      </p>
      <div className="watch-status__links">
        {onPairAnother && (
          <button type="button" className="text-btn" onClick={onPairAnother}>
            Vincular otro reloj
          </button>
        )}
        {onManage && (
          <button type="button" className="text-btn" onClick={onManage}>
            Gestionar en Dispositivos
          </button>
        )}
      </div>
    </div>
  )
}
