// Ajustes: grouped surface cards, one row per setting (icon chip · title and one-line
// subtitle · control). Account settings are a draft saved from the footer; theme mode,
// haptics and the Android notification belong to this device and apply at once.

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import '../../styles/settings.css'
import { api, auth, downloadBlob, errorMessage, serverHost } from '../../lib/api'
import { storage } from '../../lib/storage'
import { bumpData, flushOutbox, getState, getThemeMode, refreshAll, restoreEntry, saveSettings, setThemeMode, showSnack, useApp } from '../../lib/store'
import { haptic, isHapticsEnabled, setHapticsEnabled } from '../../lib/haptics'
import { isOngoingNotificationEnabled, setOngoingNotificationEnabled } from '../../lib/notifications'
import { useWatchStatus } from '../../lib/watch'
import { useResolvedTheme } from '../../lib/colors'
import { ACCENT_PRESETS, applyAppearance, contrastRatio, DEFAULT_ACCENT, DEFAULT_DENSITY, isReservedAccentHue, normalizeHex, previewCustomAccent, resolveAccent, type AccentPresetInfo } from '../../lib/theme'
import { elapsedMs } from '../../lib/timer'
import { fmtDuration, fmtTime, dayKey, fmtDateKey, listTimeZones, relativeTime, WEEKDAY_NAMES } from '../../lib/time'
import { browserTimeZone, type AccentPreset, type Density, type ThemeMode, type TimeEntry, type UserSettings } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import { CwSelect, type CwOption, type CwQuickPick } from '../../components/CwSelect'
import { zoneOption } from '../../lib/zones'
import { dirtyAttr } from '../../components/dirty'
import { monogram } from '../account/shared'
import { WatchStatusCard } from '../auth/WatchStatus'

export const THEME_OPTIONS: Array<{ id: ThemeMode; label: string; icon: string }> = [
  { id: 'system', label: 'Sistema', icon: 'brightness_auto' },
  { id: 'light', label: 'Claro', icon: 'light_mode' },
  { id: 'dark', label: 'Oscuro', icon: 'dark_mode' },
]

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

function Group({ id, titleId, title, children }: { id: string; titleId: string; title: string; children: ReactNode }) {
  return (
    <section className="settings-section" id={id} aria-labelledby={titleId}>
      <h3 id={titleId} className="settings-section__title" tabIndex={-1}>
        {title}
      </h3>
      <div className="set-card">{children}</div>
    </section>
  )
}

const Chip = ({ icon, tone }: { icon: string; tone?: 'secondary' | 'tertiary' | 'error' }) => (
  <span className="set-chip" data-tone={tone} aria-hidden="true">
    <Icon name={icon} size={20} />
  </span>
)

const Copy = ({ title, sub, id }: { title: ReactNode; sub?: ReactNode; id?: string }) => (
  <span className="set-copy">
    <span className="set-title">{title}</span>
    {sub && (
      <span className="set-sub" id={id}>
        {sub}
      </span>
    )}
  </span>
)

/** The whole row is the switch's label. */
function SwitchRow({ icon, title, sub, checked, onChange }: { icon: string; title: string; sub: ReactNode; checked: boolean; onChange: (on: boolean) => void }) {
  const id = useId()
  return (
    <label className="set-row set-row--tap">
      <Chip icon={icon} />
      <Copy title={<span id={`${id}-t`}>{title}</span>} sub={sub} id={`${id}-s`} />
      <input
        type="checkbox"
        role="switch"
        className="m3-switch"
        aria-labelledby={`${id}-t`}
        aria-describedby={`${id}-s`}
        checked={checked}
        onChange={(e) => {
          onChange(e.target.checked)
          haptic.light()
        }}
      />
    </label>
  )
}

/** Title and description sit beside a CwSelect; the title names it, the description describes it. */
function SelectRow<T extends string | number>({
  icon,
  title,
  sub,
  value,
  onChange,
  options,
  searchable,
  quickPicks,
  searchPlaceholder,
}: {
  icon: string
  title: string
  sub?: ReactNode
  value: T
  onChange: (v: T) => void
  options: readonly CwOption<T>[]
  searchable?: boolean
  quickPicks?: readonly CwQuickPick<T>[]
  searchPlaceholder?: string
}) {
  const id = useId().replace(/:/g, '')
  return (
    <div className="set-row">
      <Chip icon={icon} />
      <Copy title={<span aria-hidden="true">{title}</span>} sub={sub} id={sub ? `${id}-s` : undefined} />
      <CwSelect<T>
        id={`set-select-${id}`}
        className="set-select"
        label={title}
        hideLabel
        describedBy={sub ? `${id}-s` : undefined}
        value={value}
        onChange={onChange}
        options={options}
        searchable={searchable}
        quickPicks={quickPicks}
        searchPlaceholder={searchPlaceholder}
      />
    </div>
  )
}

function ActionRow({ icon, title, sub, onClick, disabled, trailing = 'chevron_right', tone }: { icon: string; title: string; sub?: ReactNode; onClick: () => void; disabled?: boolean; trailing?: string | null; tone?: 'error' }) {
  return (
    <button type="button" className="set-row set-row--tap" onClick={onClick} disabled={disabled}>
      <Chip icon={icon} tone={tone} />
      <Copy title={title} sub={sub} />
      {trailing && <Icon name={trailing} size={20} className="set-trail" />}
    </button>
  )
}

// ---------------------------------------------------------------------------

interface DialogProps {
  open: boolean
  onClose: () => void
  /** Mi cuenta. */
  onAccount: () => void
  /** Mi cuenta › Dispositivos. */
  onDevices: () => void
  /** Pairing steps (Bluetooth first on the phone, else the six-digit code). */
  onPairWatch: () => void
}

export function SettingsDialog({ open, onClose, onAccount, onDevices, onPairWatch }: DialogProps) {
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
  /** Zone options: city as the label, region below, current offset as a right-aligned pill (all searchable, IANA id too). */
  const zoneList = useMemo<CwOption<string>[]>(() => zones.map((z) => zoneOption(z)), [zones])
  const theme = getThemeMode()
  const watch = useWatchStatus()
  const [haptics, setHaptics] = useState(isHapticsEnabled)
  const [ongoing, setOngoing] = useState(isOngoingNotificationEnabled)
  const [syncing, setSyncing] = useState(false)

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

  // Live preview of the drafted accent and density while the dialog is open; closing without
  // saving puts the saved look back (saving updates the store, which re-applies it).
  useEffect(() => {
    if (!open) return
    applyAppearance({ themeMode: theme, accentPreset: draft.accent_preset ?? null, customAccentHex: draft.custom_accent_hex ?? null, density: draft.density ?? null })
  }, [open, theme, draft.accent_preset, draft.custom_accent_hex, draft.density])
  const wasOpen = useRef(open)
  useEffect(() => {
    if (wasOpen.current && !open) {
      const saved = getState().settings
      applyAppearance({ themeMode: getThemeMode(), accentPreset: saved.accent_preset ?? null, customAccentHex: saved.custom_accent_hex ?? null, density: saved.density ?? null })
    }
    wasOpen.current = open
  }, [open])
  const [fallbackAck, setFallbackAck] = useState(false)
  useEffect(() => setFallbackAck(false), [draft.accent_preset, draft.custom_accent_hex])
  const customFallback = draft.accent_preset === 'custom' && previewCustomAccent(draft.custom_accent_hex ?? '').fallback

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
    // A custom color that cannot reach AA is shown as Copper Ember: say so once before saving.
    if (customFallback && !fallbackAck) {
      setFallbackAck(true)
      haptic.warning()
      document.getElementById('accent-fallback')?.scrollIntoView({ block: 'center' })
      return
    }
    setSaving(true)
    try {
      await saveSettings({ ...draft, workspace_name: draft.workspace_name.trim() })
      haptic.confirm()
      if (auth.mode === 'remote' && server.trim() !== storage.getServerUrl()) {
        storage.setServerUrl(server.trim())
        showSnack('Servidor actualizado. Reconectando…')
        void refreshAll()
      }
      cancel()
    } catch {
      /* reported by the store */
    } finally {
      setSaving(false)
    }
  }

  // Rows that lead to another screen ask the sheet to close first: with unsaved changes it
  // shows its guard, and the trip happens only once the sheet has really closed.
  const leaveTo = useRef<(() => void) | null>(null)
  const leave = (go: () => void) => {
    leaveTo.current = go
    rootRef.current?.closest('dialog')?.dispatchEvent(new Event('cw-sheet-request-close'))
  }
  useEffect(() => {
    const d = open ? rootRef.current?.closest('dialog') : null
    if (!d) return
    const stay = () => {
      leaveTo.current = null
    }
    d.addEventListener('cw-sheet-keep', stay)
    return () => d.removeEventListener('cw-sheet-keep', stay)
  }, [open])
  const closed = () => {
    const go = leaveTo.current
    leaveTo.current = null
    onClose()
    go?.()
  }
  const cancel = () => {
    leaveTo.current = null
    onClose()
  }
  const signOut = () => window.dispatchEvent(new Event('cw-request-signout'))

  const retrySync = async () => {
    setSyncing(true)
    try {
      await flushOutbox()
      await refreshAll()
    } finally {
      setSyncing(false)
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
  const local = auth.mode === 'local'
  const user = app.user
  const deviceZone = browserTimeZone()
  const deviceOpt = zoneOption(deviceZone)
  // Keep the current zone selectable even when this runtime does not list it.
  const zoneOptions = zones.includes(draft.timezone) ? zoneList : [zoneOption(draft.timezone), ...zoneList]
  const zonePicks: CwQuickPick<string>[] = draft.timezone !== deviceZone && zoneOptions.some((o) => o.value === deviceZone) ? [{ value: deviceZone, label: `Este dispositivo · ${deviceOpt.label}`, icon: 'my_location' }] : []
  const syncLine = [
    `Última vez ${relativeTime(s.lastSyncAt)}`,
    s.pending ? `${s.pending} ${s.pending === 1 ? 'cambio pendiente' : 'cambios pendientes'}` : null,
    s.live === 'open' ? 'En tiempo real' : null,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <Sheet
      open={open}
      onClose={closed}
      title="Ajustes"
      wide
      className="cw-settings-sheet"
      footer={
        <>
          <button type="button" className="cw-button" data-tone="tonal" onClick={cancel}>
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
          {/* ------------------------------------------------ Cuenta y sincronización */}
          <Group id="ajustes-cuenta" titleId="set-account" title="Cuenta y sincronización">
            <button type="button" className="set-row set-row--tap set-account" onClick={() => leave(onAccount)}>
              <span className="set-avatar" aria-hidden="true">
                {user?.avatar_url ? <img src={user.avatar_url} alt="" /> : monogram(user?.display_name, user?.email)}
              </span>
              <Copy title={user?.display_name || 'Mi cuenta'} sub={local ? 'Los datos viven en este dispositivo' : user?.email} />
              <span className="set-badge" data-tone={user?.is_admin && !local ? 'primary' : undefined}>
                {local ? 'Local' : user?.is_admin ? 'Admin' : 'Personal'}
              </span>
              <Icon name="chevron_right" size={20} className="set-trail" />
            </button>
            <div className="set-row">
              <Chip icon={SYNC_ICON[s.status] ?? 'sync'} />
              <span className="set-copy">
                <span className="set-title">
                  <span className="set-pill" data-status={s.status} role="status">
                    {SYNC_TEXT[s.status]}
                  </span>
                </span>
                <span className="set-sub">{local ? SYNC_HINT.local : s.status === 'synced' || s.status === 'syncing' ? syncLine : SYNC_HINT[s.status]}</span>
              </span>
              {!local && (
                <button type="button" className="icon-btn" aria-label="Sincronizar ahora" title="Sincronizar ahora" onClick={() => (haptic.light(), void retrySync())} disabled={syncing}>
                  <Icon name="sync" />
                </button>
              )}
            </div>
            <div className="set-row set-row--field">
              <Chip icon="workspaces" />
              <label className="field set-field">
                <span className="set-title">Nombre del espacio</span>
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
            </div>
            <ActionRow icon="logout" title={local ? 'Salir del modo local' : 'Cerrar sesión'} trailing={null} onClick={() => leave(signOut)} />
          </Group>

          {/* ------------------------------------------------ Reloj */}
          <Group id="ajustes-reloj" titleId="set-watch" title="Reloj Wear OS">
            {local ? (
              <div className="set-row">
                <Chip icon="watch_off" />
                <Copy title="Necesita un servidor" sub="El reloj sincroniza a través de tu servidor. Conecta uno en «Datos y servidor»." />
              </div>
            ) : watch.linked ? (
              <WatchStatusCard onPairAnother={onPairWatch} onManage={() => leave(onDevices)} />
            ) : (
              <ActionRow icon="watch" title="Vincular reloj" sub="Inicia y pausa desde la muñeca. Se vincula con un código de seis dígitos." onClick={onPairWatch} />
            )}
          </Group>

          {/* ------------------------------------------------ Apariencia */}
          <Group id="ajustes-apariencia" titleId="set-theme" title="Apariencia">
            <AppearanceSection
              theme={theme}
              accent={draft.accent_preset ?? DEFAULT_ACCENT}
              customHex={draft.custom_accent_hex ?? null}
              density={draft.density ?? DEFAULT_DENSITY}
              fallbackWarned={fallbackAck}
              onAccent={(accent, hex) => setDraft((d) => ({ ...d, accent_preset: accent, custom_accent_hex: hex === undefined ? d.custom_accent_hex : hex }))}
              onDensity={(density) => set('density', density)}
              onReset={() => {
                setThemeMode('system')
                setDraft((d) => ({ ...d, accent_preset: DEFAULT_ACCENT, custom_accent_hex: null, density: DEFAULT_DENSITY }))
              }}
            />
          </Group>

          {/* ------------------------------------------------ Temporizador y Pomodoro */}
          <Group id="ajustes-temporizadores" titleId="set-timers" title="Temporizador y Pomodoro">
            <SwitchRow
              icon="timer"
              title="Varios temporizadores a la vez"
              sub={draft.allow_multiple_timers ? 'Iniciar uno no detiene los demás.' : 'Iniciar uno detiene el que esté en marcha, con aviso.'}
              checked={draft.allow_multiple_timers}
              onChange={(on) => set('allow_multiple_timers', on)}
            />
            <SwitchRow
              icon="hourglass_empty"
              title="Recordatorio de inactividad"
              sub="Tras 10 min sin usar la app, te ofrece revisar el intervalo. Nunca descuenta tiempo."
              checked={draft.idle_reminder_enabled === true}
              onChange={(on) => set('idle_reminder_enabled', on)}
            />
            <SwitchRow
              icon="schedule"
              title="Formato de 24 horas"
              sub={`Ahora: ${fmtTime(Date.now(), draft.timezone, draft.time_format)}`}
              checked={draft.time_format === '24h'}
              onChange={(on) => set('time_format', on ? '24h' : '12h')}
            />
            <SelectRow<number>
              icon="calendar_month"
              title="Inicio de semana"
              sub="En Agenda, Metas y Reportes."
              value={draft.week_start}
              onChange={(v) => set('week_start', v)}
              options={WEEKDAY_NAMES.map((n, i) => ({ value: i, label: n }))}
            />
            <SelectRow<string>
              icon="public"
              title="Zona horaria"
              sub={draft.timezone === deviceZone ? `La misma que este dispositivo${deviceOpt.badge ? ` · ${deviceOpt.badge}` : ''}.` : `Este dispositivo usa ${deviceOpt.label}${deviceOpt.badge ? ` (${deviceOpt.badge})` : ''}.`}
              value={draft.timezone}
              onChange={(v) => set('timezone', v)}
              searchable
              searchPlaceholder="Buscar ciudad, región o GMT"
              quickPicks={zonePicks}
              options={zoneOptions}
            />
            {draft.timezone !== deviceZone && <ActionRow icon="my_location" title="Usar la zona del dispositivo" trailing={null} onClick={() => set('timezone', deviceZone)} />}
            <details className="set-more">
              <summary className="set-row set-row--tap">
                <Chip icon="tune" />
                <Copy title="Más opciones" sub="Fecha, duración, avisos y color de los planes." />
                <Icon name="expand_more" size={20} className="set-trail" />
              </summary>
              <SelectRow<UserSettings['date_format']>
                icon="event"
                title="Fecha"
                value={draft.date_format}
                onChange={(v) => set('date_format', v)}
                options={(['dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd'] as const).map((f) => ({ value: f, label: fmtDateKey(dayKey(Date.now(), draft.timezone), f), subtitle: f }))}
              />
              <SelectRow<UserSettings['duration_format']>
                icon="timelapse"
                title="Duración"
                value={draft.duration_format}
                onChange={(v) => set('duration_format', v)}
                options={(['classic', 'clock', 'decimal'] as const).map((f) => ({ value: f, label: fmtDuration(5_580_000, f) }))}
              />
              <label className="set-row">
                <Chip icon="alarm" />
                <Copy title="Aviso de temporizador largo" sub="Horas en marcha antes de avisar; 0 para nunca." />
                <input
                  className="input set-number"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={72}
                  value={draft.long_timer_hours}
                  onChange={(e) => set('long_timer_hours', Math.min(72, Math.max(0, Number(e.target.value) || 0)))}
                />
              </label>
              <SwitchRow
                icon="palette"
                title="Color en los planes"
                sub="Pinta los bloques planificados con el color de su proyecto."
                checked={draft.planned_project_color}
                onChange={(on) => set('planned_project_color', on)}
              />
            </details>
          </Group>

          {/* ------------------------------------------------ Notificaciones y háptica */}
          <Group id="ajustes-avisos" titleId="set-notif" title="Notificaciones y háptica">
            <SwitchRow
              icon="notifications_active"
              title="Temporizadores en la barra de estado"
              sub="Notificación persistente con los activos. En la app de Android."
              checked={ongoing}
              onChange={(on) => {
                setOngoing(on)
                setOngoingNotificationEnabled(on)
              }}
            />
            <SwitchRow
              icon="vibration"
              title="Respuesta háptica"
              sub="Vibraciones breves al iniciar, pausar y elegir. Solo en este dispositivo."
              checked={haptics}
              onChange={(on) => {
                setHaptics(on)
                setHapticsEnabled(on)
              }}
            />
          </Group>

          {/* ------------------------------------------------ Datos y servidor */}
          <Group id="ajustes-sync" titleId="set-sync" title="Datos y servidor">
            {local ? (
              <ActionRow icon="dns" title="Conectar un servidor" sub="Sincroniza con tus otros dispositivos. Exporta antes una copia para llevarte los datos." onClick={() => leave(signOut)} />
            ) : (
              <>
                <div className="set-row set-row--field">
                  <Chip icon="dns" />
                  <label className="field set-field">
                    <span className="set-title">Servidor</span>
                    <span className="set-sub">Conectado a {serverHost()}</span>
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
                </div>
                <ActionRow icon="smartphone" title="Modo solo local" sub="Cierra la sesión y elige usar solo este dispositivo en la pantalla de acceso." onClick={() => leave(signOut)} />
              </>
            )}
            <div id="ajustes-copia" className="set-sub-block">
              <div className="set-row">
                <Chip icon="database" />
                <Copy title="Copia de seguridad" sub="JSON con catálogo, registros, metas y ajustes. Sin adjuntos ni credenciales." />
              </div>
              <div className="set-actions">
                <button type="button" className="cw-button" data-tone="tonal" onClick={() => void exportBackup()}>
                  <Icon name="download" size={20} /> Exportar
                </button>
                <button type="button" className="cw-button" data-tone="tonal" onClick={() => fileRef.current?.click()} disabled={importing}>
                  <Icon name="upload" size={20} /> {importing ? 'Restaurando…' : 'Restaurar'}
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
            </div>
            {trash === null ? (
              <ActionRow icon="delete" title="Ver registros eliminados" sub="Recupera lo que borraste." trailing="expand_more" onClick={() => void loadTrash()} />
            ) : (
              <div className="set-sub-block">
                <div className="set-row">
                  <Chip icon="delete" />
                  <Copy title="Papelera" sub={trash.length === 0 ? 'La papelera está vacía.' : `${trash.length} ${trash.length === 1 ? 'registro eliminado' : 'registros eliminados'}`} />
                </div>
                {trash.length > 0 && (
                  <ul className="plain-list set-trash">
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
              </div>
            )}
            {trashError && (
              <p className="form-error set-error" role="alert">
                {trashError}
              </p>
            )}
          </Group>
        </div>
      </div>
    </Sheet>
  )
}

// ---------------------------------------------------------------------------
// Apariencia
// ---------------------------------------------------------------------------

const DENSITY_OPTIONS: Array<{ id: Density; label: string; icon: string }> = [
  { id: 'comfortable', label: 'Cómoda', icon: 'density_medium' },
  { id: 'compact', label: 'Compacta', icon: 'density_small' },
]

/** Readable ink for a swatch: white or near-black, whichever contrasts more. */
function inkOn(hex: string): string {
  return contrastRatio('#FFFFFF', hex) >= contrastRatio('#1C1B1A', hex) ? '#FFFFFF' : '#1C1B1A'
}

function AppearanceSection({
  theme,
  accent,
  customHex,
  density,
  fallbackWarned,
  onAccent,
  onDensity,
  onReset,
}: {
  theme: ThemeMode
  accent: AccentPreset
  customHex: string | null
  density: Density
  fallbackWarned: boolean
  onAccent: (accent: AccentPreset, hex?: string | null) => void
  onDensity: (d: Density) => void
  onReset: () => void
}) {
  const uid = useId()
  const tone = useResolvedTheme()
  const [customOpen, setCustomOpen] = useState(accent === 'custom')
  const [hexText, setHexText] = useState(customHex ?? '')
  const [hexError, setHexError] = useState<string | null>(null)
  const groupRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setHexText(customHex ?? '')
    if (accent === 'custom') setCustomOpen(true)
  }, [customHex, accent])

  const active = ACCENT_PRESETS.find((p) => p.id === accent)
  const swatchHex = (p: AccentPresetInfo) => (tone === 'dark' ? p.dark : p.light)
  const seed = normalizeHex(hexText) ?? customHex ?? (active ? active.light : ACCENT_PRESETS[0].light)
  const preview = previewCustomAccent(seed)
  const shown = accent === 'custom' ? preview[tone] : resolveAccent(accent, customHex, tone)

  const pickPreset = (p: AccentPresetInfo) => {
    haptic.light()
    onAccent(p.id)
  }

  const onSwatchKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = ACCENT_PRESETS.findIndex((p) => p.id === accent)
    let n = -1
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (Math.max(i, -1) + 1) % ACCENT_PRESETS.length
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (Math.max(i, 0) - 1 + ACCENT_PRESETS.length) % ACCENT_PRESETS.length
    else if (e.key === 'Home') n = 0
    else if (e.key === 'End') n = ACCENT_PRESETS.length - 1
    if (n < 0) return
    e.preventDefault()
    pickPreset(ACCENT_PRESETS[n])
    requestAnimationFrame(() => groupRef.current?.querySelectorAll<HTMLElement>('[role="radio"]')[n]?.focus())
  }

  const applyHex = (raw: string) => {
    setHexText(raw)
    const v = raw.trim()
    const hex = normalizeHex(v.startsWith('#') ? v : `#${v}`)
    if (!v) return setHexError(null)
    if (!hex) return setHexError('Usa el formato #RRGGBB, por ejemplo #2F6B4F.')
    setHexError(null)
    onAccent('custom', hex)
  }

  const badge =
    accent !== 'custom'
      ? null
      : preview.fallback
        ? { tone: 'warn', icon: 'warning', text: isReservedAccentHue(seed) ? 'Los tonos violeta y magenta no forman parte de ChronoWeave: se usará Copper Ember.' : 'Este color no alcanza el contraste AA: se usará Copper Ember.' }
        : preview.adjusted
          ? { tone: 'ok', icon: 'contrast', text: `Tono ajustado para cumplir WCAG AA · ${shown.contrast.toFixed(1)}:1` }
          : { tone: 'ok', icon: 'check_circle', text: `Contraste AA · ${shown.contrast.toFixed(1)}:1` }

  const previewStyle = {
    ['--pv-surface' as string]: 'var(--cw-surface-container-lowest)',
    ['--pv-on-surface' as string]: 'var(--cw-on-surface)',
    ['--pv-primary' as string]: shown.tokens.primary,
    ['--pv-on-primary' as string]: shown.tokens.onPrimary,
    ['--pv-primary-text' as string]: shown.tokens.primary,
    ['--pv-container' as string]: shown.tokens.primaryContainer,
    ['--pv-on-container' as string]: shown.tokens.onPrimaryContainer,
  } as CSSProperties

  return (
    <div className="appearance">
      <div className="field">
        <span className="field-label" id={`${uid}-mode`}>
          Modo
        </span>
        <div className="cw-segments" role="group" aria-labelledby={`${uid}-mode`}>
          {THEME_OPTIONS.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-pressed={theme === t.id}
              onClick={() => {
                haptic.light()
                setThemeMode(t.id)
              }}
            >
              <Icon name={t.icon} size={20} filled={theme === t.id} /> {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <span className="field-label" id={`${uid}-accent`}>
          Color de acento
        </span>
        <div ref={groupRef} className="appearance-swatches" role="radiogroup" aria-labelledby={`${uid}-accent`} onKeyDown={onSwatchKey}>
          {ACCENT_PRESETS.map((p, i) => {
            const on = accent === p.id
            const hex = swatchHex(p)
            return (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={on || (accent === 'custom' && i === 0) ? 0 : -1}
                className="accent-swatch"
                style={{ ['--sw' as string]: hex, ['--sw-on' as string]: inkOn(hex) } as CSSProperties}
                aria-label={`${p.label}, ${p.character}`}
                title={p.label}
                onClick={() => pickPreset(p)}
              >
                {on && <Icon name="check" size={22} />}
              </button>
            )
          })}
          <button
            type="button"
            className="accent-swatch accent-swatch--custom"
            aria-expanded={customOpen}
            aria-controls={`${uid}-custom`}
            aria-label={accent === 'custom' ? `Personalizar (activo: ${customHex ?? ''})` : 'Personalizar'}
            title="Personalizar"
            style={accent === 'custom' && customHex ? ({ ['--sw' as string]: shown.tokens.primary, ['--sw-on' as string]: shown.tokens.onPrimary } as CSSProperties) : undefined}
            data-active={accent === 'custom' ? 'true' : undefined}
            onClick={() => {
              haptic.light()
              setCustomOpen((o) => !o)
            }}
          >
            <Icon name={accent === 'custom' ? 'check' : 'tune'} size={22} />
          </button>
        </div>
        <p className="accent-current" aria-live="polite">
          {accent === 'custom' ? (
            <>
              <strong>Personalizado</strong> · {customHex}
            </>
          ) : active ? (
            <>
              <strong>{active.label}</strong> · {active.character}
              {active.id === DEFAULT_ACCENT && ' (predeterminada)'}
            </>
          ) : null}
        </p>
      </div>

      <div id={`${uid}-custom`} className="accent-custom" hidden={!customOpen}>
        {customOpen && (
          <>
            <div className="accent-custom-inputs">
              <label className="field">
                <span className="field-label">Color hexadecimal</span>
                <input
                  className="input accent-hex"
                  value={hexText}
                  placeholder="#2F6B4F"
                  maxLength={7}
                  spellCheck={false}
                  autoComplete="off"
                  inputMode="text"
                  aria-invalid={!!hexError}
                  aria-describedby={hexError ? `${uid}-hex-err` : undefined}
                  onChange={(e) => applyHex(e.target.value)}
                />
                {hexError && (
                  <span className="field-error" id={`${uid}-hex-err`}>
                    {hexError}
                  </span>
                )}
              </label>
              <label className="accent-native-label">
                <span className="sr-only">Elegir color</span>
                <input
                  type="color"
                  className="accent-native"
                  value={(normalizeHex(hexText) ?? seed).toLowerCase()}
                  onChange={(e) => applyHex(e.target.value.toUpperCase())}
                />
              </label>
            </div>
            <div className="accent-preview" style={previewStyle} aria-label="Vista previa del acento" role="group">
              <span className="accent-preview-btn">
                <Icon name="play_arrow" size={18} filled /> Iniciar
              </span>
              <span className="accent-preview-text">Texto de acento</span>
              <span className="accent-preview-pill">
                <Icon name="check" size={16} /> Seleccionado
              </span>
            </div>
          </>
        )}
      </div>
      {badge && (
        <p id="accent-fallback" className="contrast-badge" data-tone={badge.tone} role={badge.tone === 'warn' ? 'alert' : 'status'}>
          <Icon name={badge.icon} size={16} filled /> {badge.text}
          {badge.tone === 'warn' && fallbackWarned && ' Pulsa «Guardar ajustes» otra vez para confirmar.'}
        </p>
      )}

      <div className="field">
        <span className="field-label" id={`${uid}-density`}>
          Densidad
        </span>
        <div className="cw-segments" role="group" aria-labelledby={`${uid}-density`}>
          {DENSITY_OPTIONS.map((d) => (
            <button
              key={d.id}
              type="button"
              aria-pressed={density === d.id}
              onClick={() => {
                haptic.light()
                onDensity(d.id)
              }}
            >
              <Icon name={density === d.id ? 'check' : d.icon} size={20} /> {d.label}
            </button>
          ))}
        </div>
        <span className="muted small">Compacta acerca las filas; la tipografía, el reloj y los objetivos táctiles no cambian.</span>
      </div>

      <div className="row-actions">
        <button
          type="button"
          className="text-btn"
          onClick={() => {
            haptic.light()
            setCustomOpen(false)
            setHexText('')
            setHexError(null)
            onReset()
          }}
        >
          <Icon name="restart_alt" size={18} /> Restablecer apariencia
        </button>
      </div>
    </div>
  )
}

function omit(obj: Record<string, string>, key: string): Record<string, string> {
  const next = { ...obj }
  delete next[key]
  return next
}

const SECTIONS = [
  { id: 'ajustes-cuenta', label: 'Cuenta', icon: 'account_circle' },
  { id: 'ajustes-reloj', label: 'Reloj', icon: 'watch' },
  { id: 'ajustes-apariencia', label: 'Apariencia', icon: 'palette' },
  { id: 'ajustes-temporizadores', label: 'Temporizador', icon: 'timer' },
  { id: 'ajustes-avisos', label: 'Avisos', icon: 'notifications' },
  { id: 'ajustes-sync', label: 'Datos', icon: 'dns' },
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
