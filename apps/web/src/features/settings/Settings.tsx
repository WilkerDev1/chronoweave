import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { api, auth, downloadBlob, errorMessage, serverHost } from '../../lib/api'
import { storage } from '../../lib/storage'
import { bumpData, flushOutbox, getThemeMode, logout, refreshAll, restoreEntry, saveSettings, setThemeMode, showSnack, useApp } from '../../lib/store'
import { elapsedMs } from '../../lib/timer'
import { fmtDuration, fmtTime, dayKey, fmtDateKey, listTimeZones, relativeTime, WEEKDAY_NAMES } from '../../lib/time'
import { browserTimeZone, type ThemeMode, type TimeEntry, type UserSettings } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { dirtyAttr } from '../../components/dirty'

export const THEME_OPTIONS: Array<{ id: ThemeMode; label: string; icon: string }> = [
  { id: 'system', label: 'Sistema', icon: 'brightness_auto' },
  { id: 'light', label: 'Claro', icon: 'light_mode' },
  { id: 'dark', label: 'Oscuro', icon: 'dark_mode' },
]

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const app = useApp()
  const [draft, setDraft] = useState<UserSettings>(app.settings)
  const [server, setServer] = useState(storage.getServerUrl())
  const [trash, setTrash] = useState<TimeEntry[] | null>(null)
  const [trashError, setTrashError] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const zones = useMemo(() => listTimeZones(), [])
  const theme = getThemeMode()

  // What the dialog opened with: the dirty guard compares the draft against it.
  const [baseline, setBaseline] = useState(() => ({ settings: app.settings, server: storage.getServerUrl() }))

  useEffect(() => {
    if (open) {
      setDraft(app.settings)
      setServer(storage.getServerUrl())
      setBaseline({ settings: app.settings, server: storage.getServerUrl() })
      setTrash(null)
      setErrors({})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const set = <K extends keyof UserSettings>(k: K, v: UserSettings[K]) => {
    setDraft((d) => ({ ...d, [k]: v }))
    if (errors[k as string]) setErrors((prev) => omit(prev, k as string))
  }

  const validate = (): Record<string, string> => {
    const errs: Record<string, string> = {}
    if (!draft.workspace_name.trim()) errs.workspace_name = 'Escribe un nombre para el espacio de trabajo.'
    if (auth.mode === 'remote' && server.trim()) {
      try {
        const u = new URL(server.trim())
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol')
      } catch {
        errs.server = 'Escribe una dirección completa, por ejemplo https://mi-servidor:4311.'
      }
    }
    return errs
  }

  /** Bring the first invalid field into the scrolling body, clear of the fixed footer. */
  const revealFirstError = () => {
    requestAnimationFrame(() => {
      const first = rootRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')
      if (!first) return
      first.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
      first.focus({ preventScroll: true })
    })
  }

  const save = async () => {
    const errs = validate()
    setErrors(errs)
    if (Object.keys(errs).length) return revealFirstError()
    setSaving(true)
    try {
      await saveSettings({ ...draft, workspace_name: draft.workspace_name.trim() })
      if (auth.mode === 'remote' && server.trim() !== storage.getServerUrl()) {
        storage.setServerUrl(server.trim())
        showSnack('Servidor actualizado. Reconectando…')
        void refreshAll()
      }
      onClose()
    } catch {
      /* reported by the store */
    } finally {
      setSaving(false)
    }
  }

  const jump = (id: string) => (e: MouseEvent) => {
    // Hash routing owns location.hash: scroll instead of following the anchor.
    e.preventDefault()
    const el = document.getElementById(id)
    el?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    el?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true })
  }

  const loadTrash = async () => {
    setTrashError(null)
    try {
      setTrash(await api.trash())
    } catch (e) {
      setTrashError(errorMessage(e))
    }
  }

  const exportBackup = async () => {
    try {
      const doc = await api.backup()
      downloadBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `chronoweave-backup-${new Date().toISOString().slice(0, 10)}.json`)
    } catch (e) {
      showSnack(errorMessage(e), { tone: 'error' })
    }
  }

  const importBackup = async (file: File) => {
    setImporting(true)
    try {
      const doc = JSON.parse(await file.text())
      if (!doc || typeof doc !== 'object') throw new Error('El archivo no es una copia válida')
      await api.restoreBackup(doc)
      await refreshAll()
      bumpData()
      showSnack('Copia de seguridad restaurada')
    } catch (e) {
      showSnack(`No se pudo importar: ${errorMessage(e)}`, { tone: 'error' })
    } finally {
      setImporting(false)
    }
  }

  const s = app.sync

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Ajustes"
      wide
      footer={
        <>
          <button type="button" className="cw-button" data-tone="tonal" onClick={onClose}>
            Cancelar
          </button>
          <button type="button" className="cw-button" onClick={() => void save()} disabled={saving}>
            {saving ? 'Guardando…' : 'Guardar ajustes'}
          </button>
        </>
      }
    >
      <div className="settings" ref={rootRef} data-dirty={dirtyAttr({ settings: draft, server }, baseline)}>
        <nav className="settings-index" aria-label="Secciones de ajustes">
          <ul>
            {SECTIONS.map((sec) => (
              <li key={sec.id}>
                <a href={`#${sec.id}`} onClick={jump(sec.id)}>
                  <Icon name={sec.icon} size={20} /> <span>{sec.label}</span>
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="settings-groups">
        <section className="settings-section" id="ajustes-espacio" aria-labelledby="set-ws">
          <h3 id="set-ws" className="section-label" tabIndex={-1}>
            Espacio de trabajo
          </h3>
          <label className="field">
            <span className="field-label">Nombre</span>
            <input
              className="input"
              value={draft.workspace_name}
              onChange={(e) => set('workspace_name', e.target.value)}
              aria-invalid={!!errors.workspace_name}
              aria-describedby={errors.workspace_name ? 'err-ws-name' : undefined}
            />
            {errors.workspace_name && (
              <span className="field-error" id="err-ws-name">
                {errors.workspace_name}
              </span>
            )}
          </label>
          <div className="inline-add">
            <label className="field grow">
              <span className="field-label">Zona horaria</span>
              <select className="input" value={draft.timezone} onChange={(e) => set('timezone', e.target.value)}>
                {!zones.includes(draft.timezone) && <option value={draft.timezone}>{draft.timezone}</option>}
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="cw-button" data-tone="tonal" onClick={() => set('timezone', browserTimeZone())} disabled={draft.timezone === browserTimeZone()}>
              Usar la del dispositivo
            </button>
          </div>
        </section>

        <section className="settings-section" id="ajustes-formato" aria-labelledby="set-fmt">
          <h3 id="set-fmt" className="section-label" tabIndex={-1}>
            Formato y calendario
          </h3>
          <div className="field-row">
            <label className="field">
              <span className="field-label">La semana empieza</span>
              <select className="input" value={draft.week_start} onChange={(e) => set('week_start', Number(e.target.value))}>
                {WEEKDAY_NAMES.map((n, i) => (
                  <option key={n} value={i}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Hora</span>
              <select className="input" value={draft.time_format} onChange={(e) => set('time_format', e.target.value as UserSettings['time_format'])}>
                <option value="24h">24 horas ({fmtTime(Date.now(), draft.timezone, '24h')})</option>
                <option value="12h">12 horas ({fmtTime(Date.now(), draft.timezone, '12h')})</option>
              </select>
            </label>
          </div>
          <div className="field-row">
            <label className="field">
              <span className="field-label">Fecha</span>
              <select className="input" value={draft.date_format} onChange={(e) => set('date_format', e.target.value as UserSettings['date_format'])}>
                {(['dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd'] as const).map((f) => (
                  <option key={f} value={f}>
                    {fmtDateKey(dayKey(Date.now(), draft.timezone), f)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Duración</span>
              <select className="input" value={draft.duration_format} onChange={(e) => set('duration_format', e.target.value as UserSettings['duration_format'])}>
                {(['classic', 'clock', 'decimal'] as const).map((f) => (
                  <option key={f} value={f}>
                    {fmtDuration(5_580_000, f)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </section>

        <section className="settings-section" id="ajustes-apariencia" aria-labelledby="set-theme">
          <h3 id="set-theme" className="section-label" tabIndex={-1}>
            Apariencia
          </h3>
          <div className="cw-segments" role="group" aria-labelledby="set-theme">
            {THEME_OPTIONS.map((t) => (
              <button key={t.id} type="button" aria-pressed={theme === t.id} onClick={() => setThemeMode(t.id)}>
                <Icon name={t.icon} size={20} filled={theme === t.id} /> {t.label}
              </button>
            ))}
          </div>
        </section>

        <section className="settings-section" id="ajustes-temporizadores" aria-labelledby="set-timers">
          <h3 id="set-timers" className="section-label" tabIndex={-1}>
            Temporizadores
          </h3>
          <label className="check">
            <input type="checkbox" checked={draft.allow_multiple_timers} onChange={(e) => set('allow_multiple_timers', e.target.checked)} />
            Permitir varios temporizadores a la vez
          </label>
          <label className="check">
            <input type="checkbox" checked={draft.planned_project_color} onChange={(e) => set('planned_project_color', e.target.checked)} />
            Colorear bloques planificados con el color del proyecto
          </label>
          <label className="field">
            <span className="field-label">Avisar cuando un temporizador supere (horas, 0 = nunca)</span>
            <input
              className="input"
              type="number"
              min={0}
              max={72}
              value={draft.long_timer_hours}
              onChange={(e) => set('long_timer_hours', Math.min(72, Math.max(0, Number(e.target.value) || 0)))}
            />
          </label>
        </section>

        <section className="settings-section" id="ajustes-sync" aria-labelledby="set-sync">
          <h3 id="set-sync" className="section-label" tabIndex={-1}>
            Sincronización
          </h3>
          <p className="sync-state" data-status={s.status}>
            <Icon name={SYNC_ICON[s.status] ?? 'sync'} size={20} filled />
            <span>
              <strong>{SYNC_TEXT[s.status]}</strong>
              {auth.mode === 'remote' && <span className="muted"> · {SYNC_HINT[s.status]}</span>}
            </span>
          </p>
          {auth.mode === 'local' ? (
            <>
              <p className="muted">Modo solo dispositivo: los datos viven en este navegador. Exporta una copia para llevarlos a un servidor.</p>
              <div className="row-actions">
                <button
                  type="button"
                  className="cw-button"
                  data-tone="tonal"
                  onClick={() => {
                    onClose()
                    void logout()
                  }}
                >
                  <Icon name="dns" size={20} /> Conectar un servidor
                </button>
              </div>
            </>
          ) : (
            <>
              <dl className="kv">
                <dt>Servidor</dt>
                <dd>{serverHost()}</dd>
                <dt>Última sincronización</dt>
                <dd>{relativeTime(s.lastSyncAt)}</dd>
                <dt>Cambios pendientes</dt>
                <dd className="cw-metric">{s.pending}</dd>
                <dt>Tiempo real</dt>
                <dd>{s.live === 'open' ? 'Conectado' : s.live === 'connecting' ? 'Conectando' : 'Desconectado'}</dd>
              </dl>
              <div className="inline-add">
                <label className="field grow">
                  <span className="field-label">URL del servidor</span>
                  <input
                    className="input"
                    type="url"
                    inputMode="url"
                    value={server}
                    onChange={(e) => {
                      setServer(e.target.value)
                      if (errors.server) setErrors((prev) => omit(prev, 'server'))
                    }}
                    placeholder="https://mi-servidor:4311"
                    aria-invalid={!!errors.server}
                    aria-describedby={errors.server ? 'err-server' : undefined}
                  />
                  {errors.server && (
                    <span className="field-error" id="err-server">
                      {errors.server}
                    </span>
                  )}
                </label>
                <button type="button" className="cw-button" data-tone="tonal" onClick={() => void flushOutbox().then(refreshAll)}>
                  <Icon name="sync" size={20} /> Reintentar
                </button>
              </div>
            </>
          )}
        </section>

        <section className="settings-section" id="ajustes-papelera" aria-labelledby="set-trash">
          <h3 id="set-trash" className="section-label" tabIndex={-1}>
            Papelera
          </h3>
          {trash === null ? (
            <button type="button" className="cw-button" data-tone="tonal" onClick={() => void loadTrash()}>
              <Icon name="delete" size={20} /> Ver registros eliminados
            </button>
          ) : trash.length === 0 ? (
            <p className="muted">La papelera está vacía.</p>
          ) : (
            <ul className="plain-list">
              {trash.map((e) => (
                <li key={e.id} className="plain-row">
                  <span className="plain-name">{e.description || 'Sin descripción'}</span>
                  <span className="muted small">
                    {fmtDateKey(dayKey(Date.parse(e.start_time), app.settings.timezone), app.settings.date_format)} · {fmtDuration(elapsedMs(e), app.settings.duration_format)}
                  </span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="text-btn"
                    onClick={async () => {
                      await restoreEntry(e.id)
                      setTrash((t) => t?.filter((x) => x.id !== e.id) ?? null)
                    }}
                  >
                    Restaurar
                  </button>
                </li>
              ))}
            </ul>
          )}
          {trashError && (
            <p className="form-error" role="alert">
              {trashError}
            </p>
          )}
        </section>

        <section className="settings-section" id="ajustes-copia" aria-labelledby="set-backup">
          <h3 id="set-backup" className="section-label" tabIndex={-1}>
            Copia de seguridad
          </h3>
          <p className="muted small">JSON completo con catálogo, registros, objetivos y ajustes. No incluye archivos adjuntos ni credenciales.</p>
          <div className="row-actions">
            <button type="button" className="cw-button" data-tone="tonal" onClick={() => void exportBackup()}>
              <Icon name="download" size={20} /> Exportar
            </button>
            <button type="button" className="cw-button" data-tone="tonal" onClick={() => fileRef.current?.click()} disabled={importing}>
              <Icon name="upload" size={20} /> Importar
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (f) void importBackup(f)
              }}
            />
          </div>
        </section>

        <section className="settings-section" id="ajustes-cuenta" aria-labelledby="set-account">
          <h3 id="set-account" className="section-label" tabIndex={-1}>
            Cuenta
          </h3>
          <p>
            {app.user?.display_name} <span className="muted">{auth.mode === 'remote' ? app.user?.email : '(solo este dispositivo)'}</span>
          </p>
          <button
            type="button"
            className="cw-button btn-outline"
            onClick={() => {
              onClose()
              void logout()
            }}
          >
            <Icon name="logout" size={20} /> {auth.mode === 'local' ? 'Salir del modo local' : 'Cerrar sesión'}
          </button>
        </section>
        </div>
      </div>
    </Sheet>
  )
}

function omit(obj: Record<string, string>, key: string): Record<string, string> {
  const next = { ...obj }
  delete next[key]
  return next
}

const SECTIONS = [
  { id: 'ajustes-espacio', label: 'Espacio', icon: 'workspaces' },
  { id: 'ajustes-formato', label: 'Formato', icon: 'calendar_month' },
  { id: 'ajustes-apariencia', label: 'Apariencia', icon: 'palette' },
  { id: 'ajustes-temporizadores', label: 'Temporizadores', icon: 'timer' },
  { id: 'ajustes-sync', label: 'Sincronización', icon: 'sync' },
  { id: 'ajustes-papelera', label: 'Papelera', icon: 'delete' },
  { id: 'ajustes-copia', label: 'Copia de seguridad', icon: 'download' },
  { id: 'ajustes-cuenta', label: 'Cuenta', icon: 'account_circle' },
]

export const SYNC_ICON: Record<string, string> = {
  synced: 'cloud_done',
  syncing: 'sync',
  offline: 'cloud_off',
  error: 'error',
  conflict: 'sync_problem',
  local: 'smartphone',
}

export const SYNC_HINT: Record<string, string> = {
  synced: 'Todo está al día en el servidor.',
  syncing: 'Enviando y recibiendo cambios.',
  offline: 'Tus cambios se guardan aquí y se enviarán al reconectar.',
  error: 'El último intento falló. Tus datos locales siguen disponibles.',
  conflict: 'Un cambio choca con otro del servidor. Revisa y reintenta.',
  local: 'Los datos viven en este navegador.',
}

export const SYNC_TEXT: Record<string, string> = {
  synced: 'Sincronizado',
  syncing: 'Sincronizando',
  offline: 'Sin conexión',
  error: 'Error',
  conflict: 'Conflicto',
  local: 'Solo este dispositivo',
}
