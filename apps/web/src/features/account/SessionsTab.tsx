import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { endSessionLocally } from '../../lib/store'
import { refreshWatch } from '../../lib/watch'
import { relativeTime } from '../../lib/time'
import type { AccountSession } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { WearPairDialog } from '../auth/WearPair'
import { accountFailure, PLATFORM, shortDate, stamp, Time, useStamp } from './shared'

interface Props {
  offline: boolean
  /** Bumped by other panels (password change) when the session list may have changed. */
  version: number
  announce: (msg: string) => void
  onForbidden: () => void
}

type Load = { status: 'loading' } | { status: 'ok' } | { status: 'error'; message: string }

const sessionName = (s: AccountSession) => s.device_name || PLATFORM[s.device_kind].label
const live = (s: AccountSession) => !s.expires_at || !Number.isFinite(Date.parse(s.expires_at)) || Date.parse(s.expires_at) > Date.now()
const used = (s: AccountSession) => Date.parse(s.last_used_at || s.created_at) || 0

function ordered(list: AccountSession[]): AccountSession[] {
  return list.filter(live).sort((a, b) => Number(b.is_current) - Number(a.is_current) || used(b) - used(a) || a.id.localeCompare(b.id))
}

const plural = (n: number) => (n === 1 ? '1 sesión activa' : `${n} sesiones activas`)

export function SessionsTab({ offline, version, announce, onForbidden }: Props) {
  const [sessions, setSessions] = useState<AccountSession[]>([])
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [target, setTarget] = useState<AccountSession | null>(null)
  const [othersOpen, setOthersOpen] = useState(false)
  const [wearOpen, setWearOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [sheetError, setSheetError] = useState<string | null>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const summaryRef = useRef<HTMLHeadingElement>(null)
  const seq = useRef(0)
  const isCurrent = useStamp()
  const id = useId()

  const reload = useCallback(async () => {
    const mine = ++seq.current
    const s = stamp()
    try {
      const list = await api.account.sessions()
      if (mine !== seq.current || !isCurrent(s)) return
      setSessions(ordered(list))
      setLoad({ status: 'ok' })
    } catch (e) {
      if (mine !== seq.current || !isCurrent(s)) return
      if ((e as { status?: number })?.status === 403) onForbidden()
      // Known sessions stay on screen; only the message changes.
      setLoad({ status: 'error', message: accountFailure(e, 'No pudimos cargar tus sesiones.') })
    }
  }, [isCurrent, onForbidden])

  useEffect(() => {
    void reload()
  }, [reload, version])

  // Recompute after returning to the foreground (expiry and "last used" drift).
  useEffect(() => {
    const vis = () => document.visibilityState === 'visible' && void reload()
    document.addEventListener('visibilitychange', vis)
    return () => document.removeEventListener('visibilitychange', vis)
  }, [reload])

  const others = sessions.filter((s) => !s.is_current).length
  const count = sessions.length

  /** After a row disappears, focus the next row's action, the previous one, or the summary. */
  const focusAfter = (index: number) => {
    requestAnimationFrame(() => {
      const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('.account-session-action')
      const next = buttons?.[index] ?? buttons?.[index - 1]
      if (next) next.focus()
      else summaryRef.current?.focus()
    })
  }

  const revoke = async () => {
    const t = target
    if (!t || busy) return
    const s = stamp()
    setBusy(true)
    setSheetError(null)
    try {
      await api.account.revokeSession(t.id)
      if (!isCurrent(s)) return
      if (t.is_current) {
        setTarget(null)
        endSessionLocally('Cerraste la sesión en este dispositivo.')
        return
      }
      const index = sessions.findIndex((x) => x.id === t.id)
      setSessions((list) => list.filter((x) => x.id !== t.id))
      setTarget(null)
      announce(`Sesión cerrada en ${sessionName(t)}`)
      focusAfter(index)
      if (t.device_kind === 'wear') void refreshWatch(true)
    } catch (e) {
      if (!isCurrent(s)) return
      setSheetError(accountFailure(e, 'No se pudo cerrar la sesión.'))
    } finally {
      if (isCurrent(s)) setBusy(false)
    }
  }

  const revokeOthers = async () => {
    if (busy) return
    const s = stamp()
    setBusy(true)
    setSheetError(null)
    try {
      const n = await api.account.revokeOtherSessions()
      if (!isCurrent(s)) return
      setSessions((list) => list.filter((x) => x.is_current))
      setOthersOpen(false)
      announce(n === 1 ? 'Se cerró 1 sesión en otro dispositivo' : `Se cerraron ${n} sesiones en otros dispositivos`)
      requestAnimationFrame(() => summaryRef.current?.focus())
      void reload()
      void refreshWatch(true)
    } catch (e) {
      if (!isCurrent(s)) return
      setSheetError(accountFailure(e, 'No se pudieron cerrar las otras sesiones.'))
    } finally {
      if (isCurrent(s)) setBusy(false)
    }
  }

  return (
    <div className="account-sessions">
      <section className="cw-card account-summary" aria-labelledby={`${id}-count`}>
        <div className="account-summary-copy">
          <h2 className="account-card-title account-card-title--flat cw-metric" id={`${id}-count`} ref={summaryRef} tabIndex={-1}>
            {load.status === 'loading' && !count ? 'Cargando sesiones…' : plural(count)}
          </h2>
          {load.status === 'ok' && others === 0 && <p className="muted small">Solo tienes abierta esta sesión</p>}
        </div>
        <div className="account-summary-actions">
          <button type="button" className="cw-button" onClick={() => setWearOpen(true)} disabled={offline}>
            <Icon name="watch" size={20} /> Vincular reloj Wear OS
          </button>
          <button
            type="button"
            className="cw-button"
            data-tone="tonal"
            disabled={offline || others === 0 || load.status === 'loading'}
            onClick={() => {
              setSheetError(null)
              setOthersOpen(true)
            }}
          >
            <Icon name="devices" size={20} /> Cerrar en otros dispositivos
          </button>
        </div>
      </section>

      {load.status === 'error' && (
        <div className="account-notice" data-tone="error" role="alert">
          <Icon name={offline ? 'cloud_off' : 'error'} size={24} />
          <div className="account-notice-copy">
            <p>{load.message}</p>
          </div>
          <button type="button" className="cw-button btn-outline" onClick={() => void reload()}>
            <Icon name="refresh" size={20} /> Reintentar
          </button>
        </div>
      )}

      {count > 0 && (
        <ul className="account-session-list" ref={listRef} aria-label="Sesiones activas">
          {sessions.map((s) => {
            const p = PLATFORM[s.device_kind]
            const name = sessionName(s)
            return (
              <li key={s.id} className="account-session" data-current={s.is_current ? 'true' : undefined}>
                <span className="account-session-glyph" aria-hidden="true">
                  <Icon name={p.icon} />
                </span>
                <div className="account-session-copy">
                  <p className="account-session-name">
                    <span className="account-session-device">{name}</span>
                    {s.is_current && (
                      <span className="account-chip account-chip--sm" data-tone="secondary">
                        <Icon name="check" size={16} /> Este dispositivo
                      </span>
                    )}
                  </p>
                  <p className="account-session-meta muted">
                    {name !== p.label && <span>{p.label} · </span>}
                    <Time iso={s.last_used_at || s.created_at}>Último uso {relativeTime(s.last_used_at || s.created_at)}</Time>
                    {' · '}
                    <Time iso={s.expires_at}>Caduca el {shortDate(s.expires_at)}</Time>
                  </p>
                </div>
                <button
                  type="button"
                  className="icon-btn account-session-action"
                  aria-label={`Cerrar sesión en ${name}`}
                  title={`Cerrar sesión en ${name}`}
                  disabled={offline}
                  onClick={() => {
                    setSheetError(null)
                    setTarget(s)
                  }}
                >
                  <Icon name="logout" />
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <Sheet
        open={!!target}
        onClose={() => {
          setTarget(null)
          setSheetError(null)
        }}
        title={target ? `Cerrar sesión en ${sessionName(target)}` : 'Cerrar sesión'}
        className="account-sheet"
        footer={
          <>
            <button type="button" className="cw-button btn-outline" onClick={() => setTarget(null)}>
              Cancelar
            </button>
            <button type="button" className="cw-button" data-tone="tonal" disabled={busy} onClick={() => void revoke()}>
              <Icon name="logout" size={20} /> {busy ? 'Cerrando…' : 'Cerrar sesión'}
            </button>
          </>
        }
      >
        {target && (
          <div className="account-sheet-body">
            <p className="account-sheet-target">
              <Icon name={PLATFORM[target.device_kind].icon} size={20} />
              <span>
                <strong>{sessionName(target)}</strong> · {PLATFORM[target.device_kind].label}
              </span>
            </p>
            <p>
              {target.is_current
                ? 'Es la sesión de este dispositivo. Volverás a la pantalla de acceso.'
                : target.device_kind === 'wear'
                  ? 'El reloj dejará de sincronizar hasta que lo vuelvas a vincular.'
                  : 'Ese dispositivo tendrá que iniciar sesión de nuevo.'}
            </p>
            {sheetError && <p className="form-error">{sheetError}</p>}
          </div>
        )}
      </Sheet>

      <Sheet
        open={othersOpen}
        onClose={() => setOthersOpen(false)}
        title="Cerrar en otros dispositivos"
        className="account-sheet"
        footer={
          <>
            <button type="button" className="cw-button btn-outline" onClick={() => setOthersOpen(false)}>
              Cancelar
            </button>
            <button type="button" className="cw-button" data-tone="tonal" disabled={busy || others === 0} onClick={() => void revokeOthers()}>
              <Icon name="devices" size={20} /> {busy ? 'Cerrando…' : others === 1 ? 'Cerrar 1 sesión' : `Cerrar ${others} sesiones`}
            </button>
          </>
        }
      >
        <div className="account-sheet-body">
          <p>
            Se cerrará{others === 1 ? ' 1 sesión' : `n ${others} sesiones`} en otros dispositivos, relojes incluidos. Esta sesión seguirá abierta.
          </p>
          {sheetError && <p className="form-error">{sheetError}</p>}
        </div>
      </Sheet>

      <WearPairDialog
        open={wearOpen}
        onClose={() => {
          setWearOpen(false)
          void reload()
          void refreshWatch(true)
        }}
      />
    </div>
  )
}
