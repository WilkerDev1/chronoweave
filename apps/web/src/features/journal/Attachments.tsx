import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { downloadBlob, errorMessage } from '../../lib/api'
import { createTrackedUrl, getAttachmentBlob, revokeTrackedUrl } from '../../lib/attachmentCache'
import { haptic } from '../../lib/haptics'
import { deleteAttachment, MAX_ATTACHMENT_BYTES, showSnack, uploadAttachment } from '../../lib/store'
import { fmtBytes } from '../../lib/time'
import { attachmentExt, attachmentMime, attachmentName, attachmentSize, type AttachmentMeta, type TimeEntry } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'
import '../../styles/multimedia.css'

/**
 * Pickers offered by «Adjuntar». On Android (Wry's `RustWebChromeClient`) each input
 * becomes one `ACTION_GET_CONTENT` / `ACTION_IMAGE_CAPTURE` intent; on desktop and in
 * browsers they open the native file dialog.
 */
const ACCEPT_MEDIA = 'image/*,audio/*,application/pdf,.pdf,.txt,.csv,.docx,.xlsx'
const ACCEPT_CAMERA = 'image/*'

// Bounded LRU (8 blobs / 20 MiB) shared with the store, which clears it on sign-out.
export { clearAttachmentCache, getAttachmentBlob } from '../../lib/attachmentCache'

export function useBlobUrl(att: AttachmentMeta | null, enabled = true): { url: string | null; blob: Blob | null; error: string | null } {
  const attId = att?.id ?? null
  const [res, setRes] = useState<{ url: string | null; blob: Blob | null; error: string | null }>({ url: null, blob: null, error: null })
  useEffect(() => {
    setRes({ url: null, blob: null, error: null })
    if (!attId || !enabled) return
    let url: string | null = null
    let alive = true
    getAttachmentBlob(attId).then(
      (blob) => {
        if (!alive) return
        url = createTrackedUrl(blob)
        setRes({ url, blob, error: null })
      },
      (e) => alive && setRes({ url: null, blob: null, error: errorMessage(e) }),
    )
    return () => {
      alive = false
      revokeTrackedUrl(url)
    }
  }, [attId, enabled])
  return res
}

export function fileIcon(mime: string): string {
  if (mime.startsWith('image/')) return 'image'
  if (mime === 'application/pdf') return 'picture_as_pdf'
  if (mime.startsWith('text/') || mime.includes('json')) return 'description'
  if (mime.startsWith('audio/')) return 'audio_file'
  if (mime.startsWith('video/')) return 'video_file'
  if (mime.includes('zip') || mime.includes('compressed')) return 'folder_zip'
  return 'draft'
}

export const isImage = (a: AttachmentMeta) => attachmentMime(a).startsWith('image/')
export const isAudio = (a: AttachmentMeta) => attachmentMime(a).startsWith('audio/')

/** `m:ss` (or `h:mm:ss`) for media positions. */
export function fmtMediaTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const s = Math.floor(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

export function Thumb({ att }: { att: AttachmentMeta }) {
  const mime = attachmentMime(att)
  const image = mime.startsWith('image/')
  const { url } = useBlobUrl(att, image)
  if (image && url) return <img src={url} alt="" className="att-thumb-img" decoding="async" />
  return (
    <span className="att-thumb-icon">
      <Icon name={fileIcon(mime)} size={32} />
      <small>{mime === 'application/pdf' ? 'PDF' : attachmentExt(att)}</small>
    </span>
  )
}

// ---------------------------------------------------------------------------
// Compact audio player
// ---------------------------------------------------------------------------

/** Only one attachment plays at a time across the whole app. */
let playing: { token: symbol; stop: () => void } | null = null

type AudioPhase = 'idle' | 'loading' | 'playing' | 'paused' | 'failed'

/**
 * «Reproducir · 0:42» pill. Fetches the authenticated bytes on the first tap (never
 * autoplays, never preloads), pauses whichever attachment was playing, and revokes its
 * blob URL on unmount. A codec the WebView cannot decode degrades to «Descargar».
 */
export function AudioPill({ att, large }: { att: AttachmentMeta; large?: boolean }) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const urlRef = useRef<string | null>(null)
  const blobRef = useRef<Blob | null>(null)
  const token = useRef(Symbol('audio'))
  const alive = useRef(true)
  const [phase, setPhase] = useState<AudioPhase>('idle')
  const [pos, setPos] = useState(0)
  const [dur, setDur] = useState<number | null>(null)
  const name = attachmentName(att) || 'audio'

  const stop = useCallback(() => {
    audioRef.current?.pause()
  }, [])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      const a = audioRef.current
      if (a) {
        a.pause()
        a.removeAttribute('src')
        a.load()
      }
      revokeTrackedUrl(urlRef.current)
      urlRef.current = null
      if (playing?.token === token.current) playing = null
    }
  }, [])

  const claim = () => {
    if (playing && playing.token !== token.current) playing.stop()
    playing = { token: token.current, stop }
  }

  const fail = () => {
    audioRef.current?.pause()
    setPhase('failed')
    haptic.error()
  }

  const toggle = async () => {
    haptic.light()
    const a = audioRef.current
    if (phase === 'playing') {
      a?.pause()
      return
    }
    if (phase === 'loading') return
    try {
      if (!a) return
      if (!urlRef.current) {
        setPhase('loading')
        const blob = await getAttachmentBlob(att.id)
        if (!alive.current) return
        blobRef.current = blob
        urlRef.current = createTrackedUrl(blob)
        a.src = urlRef.current
      }
      claim()
      await a.play()
    } catch (e) {
      // NotAllowedError only means the gesture was lost; anything else is a decode failure.
      if (e instanceof DOMException && e.name === 'AbortError') return
      if (e instanceof DOMException && e.name === 'NotAllowedError') {
        setPhase('paused')
        return
      }
      if (!urlRef.current) {
        setPhase('idle')
        haptic.error()
        showSnack(errorMessage(e), { tone: 'error' })
        return
      }
      fail()
    }
  }

  const download = async () => {
    try {
      const blob = blobRef.current ?? (await getAttachmentBlob(att.id))
      downloadBlob(blob, name)
    } catch (e) {
      haptic.error()
      showSnack(errorMessage(e), { tone: 'error' })
    }
  }

  const total = dur !== null && Number.isFinite(dur) && dur > 0 ? dur : null
  const active = phase === 'playing' || phase === 'paused'
  const label =
    phase === 'loading'
      ? 'Cargando…'
      : phase === 'playing'
        ? 'Pausar'
        : phase === 'paused'
          ? 'Seguir'
          : 'Reproducir'

  return (
    <div className="mm-audio" data-phase={phase} data-size={large ? 'large' : undefined} data-draft="false">
      <audio
        ref={audioRef}
        preload="none"
        onPlay={() => setPhase('playing')}
        onPause={() => setPhase((p) => (p === 'failed' ? p : 'paused'))}
        onEnded={() => {
          setPhase('paused')
          setPos(0)
          if (audioRef.current) audioRef.current.currentTime = 0
          if (playing?.token === token.current) playing = null
        }}
        onLoadedMetadata={(e) => setDur(e.currentTarget.duration)}
        onDurationChange={(e) => setDur(e.currentTarget.duration)}
        onTimeUpdate={(e) => setPos(e.currentTarget.currentTime)}
        onError={() => urlRef.current && fail()}
      />
      {phase === 'failed' ? (
        <>
          <span className="mm-audio-fail">
            <Icon name="music_off" size={18} /> No se puede reproducir
          </span>
          <button type="button" className="mm-audio-btn mm-audio-btn--text" onClick={() => void download()}>
            <Icon name="download" size={18} /> Descargar
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="mm-audio-btn"
            aria-label={`${label} ${name}`}
            aria-pressed={phase === 'playing'}
            aria-busy={phase === 'loading' || undefined}
            onClick={() => void toggle()}
          >
            <Icon name={phase === 'playing' ? 'pause' : phase === 'loading' ? 'hourglass_empty' : 'play_arrow'} size={20} filled />
            {!active && (
              <span className="mm-audio-label">
                {label}
                {total !== null && <span className="cw-metric"> · {fmtMediaTime(total)}</span>}
              </span>
            )}
          </button>
          {active && (
            <>
              <span className="mm-audio-track" style={{ ['--mm-fill' as string]: `${total ? Math.min(100, (pos / total) * 100) : 0}%` }}>
                <span className="mm-audio-fill" aria-hidden="true" />
                <input
                  className="mm-audio-seek"
                  type="range"
                  min={0}
                  max={total ?? 0}
                  step="any"
                  value={Math.min(pos, total ?? pos)}
                  disabled={total === null}
                  aria-label={`Posición en ${name}`}
                  aria-valuetext={`${fmtMediaTime(pos)} de ${total === null ? '—' : fmtMediaTime(total)}`}
                  onChange={(e) => {
                    const v = Number(e.target.value)
                    setPos(v)
                    if (audioRef.current) audioRef.current.currentTime = v
                  }}
                />
              </span>
              <span className="mm-audio-time cw-metric" aria-hidden="true">
                {fmtMediaTime(pos)}
                {total !== null && ` / ${fmtMediaTime(total)}`}
              </span>
            </>
          )}
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Image lightbox
// ---------------------------------------------------------------------------

const MIN_ZOOM = 1
const MAX_ZOOM = 6
const STEP = 1.5
const DOUBLE_TAP_MS = 300

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

interface View {
  z: number
  x: number
  y: number
}

/**
 * Full-screen viewer on a dark scrim. The original file is fetched only when opened.
 * Pinch, double tap, wheel, the toolbar or the keyboard (`+` `-` `0`, arrows pan) zoom
 * and pan. Escape and the Android back gesture arrive as the dialog's `cancel`; focus
 * returns to the control that opened it.
 */
export function ImageLightbox({ att, onClose }: { att: AttachmentMeta | null; onClose: () => void }) {
  // Mounted only while open, so long lists never carry idle dialogs.
  return att ? <LightboxDialog key={att.id} att={att} onClose={onClose} /> : null
}

function LightboxDialog({ att, onClose }: { att: AttachmentMeta; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const { url, blob, error } = useBlobUrl(att)
  const [view, setView] = useState<View>({ z: 1, x: 0, y: 0 })
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const gesture = useRef<{ dist: number; z: number; mx: number; my: number; vx: number; vy: number } | null>(null)
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null)
  const titleId = useId()
  const name = attachmentName(att) || 'Imagen'

  useEffect(() => {
    const d = ref.current
    if (!d) return
    opener.current = document.activeElement as HTMLElement | null
    try {
      d.showModal()
    } catch {
      d.setAttribute('open', '')
    }
    const raf = requestAnimationFrame(() => d.querySelector<HTMLElement>('.mm-lightbox-close')?.focus())
    // Escape / Android back arrive as `cancel`; the toolbar × calls close() directly.
    const onCancel = (e: Event) => {
      e.preventDefault()
      d.close()
    }
    const onCloseEv = () => onCloseRef.current()
    d.addEventListener('cancel', onCancel)
    d.addEventListener('close', onCloseEv)
    return () => {
      cancelAnimationFrame(raf)
      d.removeEventListener('cancel', onCancel)
      d.removeEventListener('close', onCloseEv)
      if (d.open) d.close()
      // Back to the thumbnail / card that opened the viewer.
      const o = opener.current
      opener.current = null
      if (o && typeof o.focus === 'function' && document.contains(o)) o.focus({ preventScroll: true })
    }
  }, [])

  /** Zoom to `z`, keeping stage point (px, py) — relative to the stage centre — fixed. */
  const zoomAt = useCallback((z: number, px = 0, py = 0) => {
    setView((v) => {
      const nz = clamp(z, MIN_ZOOM, MAX_ZOOM)
      if (nz === MIN_ZOOM) return { z: 1, x: 0, y: 0 }
      const k = nz / v.z
      return bound({ z: nz, x: px - (px - v.x) * k, y: py - (py - v.y) * k })
    })
  }, [])

  /** Keep the image from being panned completely off screen. */
  const bound = (v: View): View => {
    const s = stageRef.current
    if (!s) return v
    const mx = (s.clientWidth * (v.z - 1)) / 2
    const my = (s.clientHeight * (v.z - 1)) / 2
    return { z: v.z, x: clamp(v.x, -mx, mx), y: clamp(v.y, -my, my) }
  }

  const local = (cx: number, cy: number) => {
    const r = stageRef.current?.getBoundingClientRect()
    return r ? { x: cx - (r.left + r.width / 2), y: cy - (r.top + r.height / 2) } : { x: 0, y: 0 }
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!url) return
    e.currentTarget.setPointerCapture(e.pointerId)
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const pts = [...pointers.current.values()]
    if (pts.length === 2) {
      const [a, b] = pts
      const m = local((a.x + b.x) / 2, (a.y + b.y) / 2)
      gesture.current = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: view.z, mx: m.x, my: m.y, vx: view.x, vy: view.y }
    } else gesture.current = null
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointers.current.get(e.pointerId)
    if (!prev) return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const pts = [...pointers.current.values()]
    if (pts.length === 2 && gesture.current) {
      const g = gesture.current
      const [a, b] = pts
      const nz = clamp((g.z * Math.hypot(a.x - b.x, a.y - b.y)) / g.dist, MIN_ZOOM, MAX_ZOOM)
      const m = local((a.x + b.x) / 2, (a.y + b.y) / 2)
      const k = nz / g.z
      setView(bound({ z: nz, x: m.x - (g.mx - g.vx) * k, y: m.y - (g.my - g.vy) * k }))
    } else if (pts.length === 1 && view.z > 1) {
      const dx = e.clientX - prev.x
      const dy = e.clientY - prev.y
      setView((v) => bound({ z: v.z, x: v.x + dx, y: v.y + dy }))
    }
  }

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const wasPinch = pointers.current.size > 1
    pointers.current.delete(e.pointerId)
    if (pointers.current.size < 2) gesture.current = null
    if (wasPinch || e.type === 'pointercancel') return
    const now = performance.now()
    const t = lastTap.current
    if (t && now - t.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 24) {
      lastTap.current = null
      const p = local(e.clientX, e.clientY)
      zoomAt(view.z > 1 ? 1 : 2.5, p.x, p.y)
      haptic.light()
    } else lastTap.current = { t: now, x: e.clientX, y: e.clientY }
  }

  const onWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (!url) return
    const p = local(e.clientX, e.clientY)
    zoomAt(view.z * (e.deltaY < 0 ? 1.2 : 1 / 1.2), p.x, p.y)
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || (e.nativeEvent as KeyboardEvent).isComposing) return
    const PAN = 48
    switch (e.key) {
      case '+':
      case '=':
        zoomAt(view.z * STEP, view.x, view.y)
        break
      case '-':
      case '_':
        zoomAt(view.z / STEP, view.x, view.y)
        break
      case '0':
        setView({ z: 1, x: 0, y: 0 })
        break
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown': {
        if (view.z <= 1) return
        const dx = e.key === 'ArrowLeft' ? PAN : e.key === 'ArrowRight' ? -PAN : 0
        const dy = e.key === 'ArrowUp' ? PAN : e.key === 'ArrowDown' ? -PAN : 0
        setView((v) => bound({ z: v.z, x: v.x + dx, y: v.y + dy }))
        break
      }
      default:
        return
    }
    e.preventDefault()
  }

  const pct = Math.round(view.z * 100)

  return createPortal(
    <dialog ref={ref} className="mm-lightbox" aria-labelledby={titleId} onKeyDown={onKeyDown}>
      <div className="mm-lightbox-bar">
        <button type="button" className="mm-lightbox-btn mm-lightbox-close" aria-label="Cerrar visor" onClick={() => ref.current?.close()}>
          <Icon name="close" size={24} />
        </button>
        <h2 id={titleId} className="mm-lightbox-title" title={name}>
          {name}
        </h2>
        <div className="mm-lightbox-tools" role="group" aria-label="Zoom">
          <button
            type="button"
            className="mm-lightbox-btn"
            aria-label="Alejar (−)"
            aria-disabled={!url || view.z <= MIN_ZOOM}
            onClick={() => {
              if (!url || view.z <= MIN_ZOOM) return
              zoomAt(view.z / STEP, view.x, view.y)
              haptic.light()
            }}
          >
            <Icon name="zoom_out" size={24} />
          </button>
          <button
            type="button"
            className="mm-lightbox-zoom cw-metric"
            aria-label={`Zoom ${pct} %. Restablecer (0)`}
            aria-disabled={!url || view.z === 1}
            onClick={() => {
              if (!url || view.z === 1) return
              setView({ z: 1, x: 0, y: 0 })
              haptic.light()
            }}
          >
            {pct} %
          </button>
          <button
            type="button"
            className="mm-lightbox-btn"
            aria-label="Acercar (+)"
            aria-disabled={!url || view.z >= MAX_ZOOM}
            onClick={() => {
              if (!url || view.z >= MAX_ZOOM) return
              zoomAt(view.z * STEP, view.x, view.y)
              haptic.light()
            }}
          >
            <Icon name="zoom_in" size={24} />
          </button>
          <button
            type="button"
            className="mm-lightbox-btn"
            aria-label="Descargar original"
            disabled={!blob}
            onClick={() => blob && downloadBlob(blob, attachmentName(att) || 'imagen')}
          >
            <Icon name="download" size={24} />
          </button>
        </div>
      </div>
      <div
        ref={stageRef}
        className="mm-lightbox-stage"
        data-zoomed={view.z > 1 ? 'true' : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onWheel={onWheel}
      >
        {error ? (
          <p className="mm-lightbox-msg" role="alert">
            {error}
          </p>
        ) : !url ? (
          <p className="mm-lightbox-msg" aria-live="polite">
            Cargando original…
          </p>
        ) : (
          <img
            src={url}
            alt={name}
            draggable={false}
            onError={() => showSnack('No se pudo mostrar la imagen. Descárgala para abrirla.', { tone: 'error' })}
            style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.z})` }}
          />
        )}
      </div>
      <p className="mm-lightbox-hint">Pellizca o toca dos veces para ampliar</p>
    </dialog>,
    document.body,
  )
}

// ---------------------------------------------------------------------------
// Strip (entry detail, Bitácora)
// ---------------------------------------------------------------------------

interface Upload {
  key: string
  file: File
  progress: number
  error?: string
}

export function AttachmentStrip({ entry, editable = true, projectOnly }: { entry: TimeEntry; editable?: boolean; projectOnly?: boolean }) {
  const [uploads, setUploads] = useState<Upload[]>([])
  const [viewing, setViewing] = useState<AttachmentMeta | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const mediaRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const anyRef = useRef<HTMLInputElement>(null)
  const menuId = useId()
  const attachments = (entry.attachments ?? []).filter((a) => !a.deleted_at)
  const pendingEntry = entry.id.startsWith('tmp-')

  const run = async (u: Upload) => {
    setUploads((list) => list.map((x) => (x.key === u.key ? { ...x, progress: 0, error: undefined } : x)))
    try {
      // Only `entry.attachments` changes in the store: the editor's description and
      // notes live in local state + drafts, so an upload never overwrites them.
      await uploadAttachment(entry.id, u.file, (f) => setUploads((list) => list.map((x) => (x.key === u.key ? { ...x, progress: f } : x))))
      setUploads((list) => list.filter((x) => x.key !== u.key))
      haptic.confirm()
    } catch (e) {
      haptic.error()
      setUploads((list) => list.map((x) => (x.key === u.key ? { ...x, error: errorMessage(e) } : x)))
    }
  }

  const add = (files: FileList | null) => {
    setMenuOpen(false)
    if (!files?.length) return
    for (const file of Array.from(files)) {
      const u: Upload = { key: `${file.name}-${file.size}-${Math.random()}`, file, progress: 0 }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        u.error = `Supera 25 MiB (${fmtBytes(file.size)})`
        haptic.error()
      }
      setUploads((list) => [...list, u])
      if (!u.error) void run(u)
    }
  }

  const pick = (input: HTMLInputElement | null) => {
    haptic.light()
    input?.click()
  }

  const fileInput = (ref: RefObject<HTMLInputElement>, props: { accept?: string; capture?: 'environment'; multiple?: boolean }) => (
    <input
      ref={ref}
      type="file"
      hidden
      tabIndex={-1}
      {...props}
      onChange={(e) => {
        add(e.target.files)
        // Reset so picking the same file again still fires `change`.
        e.target.value = ''
      }}
    />
  )

  return (
    <div className="att-strip" data-draft="false">
      {projectOnly && <p className="att-note">Adjuntos de este registro dentro del proyecto</p>}
      {(attachments.length > 0 || uploads.length > 0) && (
        <ul className="att-list">
          {attachments.map((a) => (
            <li key={a.id} className="att-item" data-kind={isAudio(a) ? 'audio' : isImage(a) ? 'image' : 'file'}>
              <button type="button" className="att-thumb" onClick={() => setViewing(a)} aria-label={`Abrir ${attachmentName(a)}`}>
                <Thumb att={a} />
              </button>
              <div className="att-meta">
                <span className="att-name" title={attachmentName(a)}>
                  {attachmentName(a) || 'Archivo sin nombre'}
                </span>
                {isAudio(a) ? <AudioPill att={a} /> : <span className="att-size">{fmtBytes(attachmentSize(a))}</span>}
                {editable &&
                  (confirming === a.id ? (
                    <span className="att-confirm">
                      <button
                        type="button"
                        className="text-btn text-btn--danger"
                        onClick={async () => {
                          setConfirming(null)
                          try {
                            await deleteAttachment(entry.id, a.id)
                            showSnack(`Archivo «${attachmentName(a)}» eliminado`)
                          } catch (e) {
                            haptic.error()
                            showSnack(errorMessage(e), { tone: 'error' })
                          }
                        }}
                      >
                        Eliminar
                      </button>
                      <button type="button" className="text-btn" onClick={() => setConfirming(null)}>
                        Cancelar
                      </button>
                    </span>
                  ) : (
                    <button type="button" className="text-btn" onClick={() => setConfirming(a.id)} aria-label={`Quitar ${attachmentName(a)}`}>
                      Quitar
                    </button>
                  ))}
              </div>
            </li>
          ))}
          {uploads.map((u) => (
            <li key={u.key} className="att-item att-item--upload" data-error={u.error ? 'true' : undefined}>
              <span className="att-thumb">
                <span className="att-thumb-icon">
                  <Icon name={u.error ? 'error' : 'upload'} size={32} />
                </span>
              </span>
              <div className="att-meta">
                <span className="att-name">{u.file.name}</span>
                {u.error ? (
                  <>
                    <span className="att-error" role="alert">
                      {u.error}
                    </span>
                    <span className="att-confirm">
                      {u.file.size <= MAX_ATTACHMENT_BYTES && (
                        <button type="button" className="text-btn" onClick={() => void run(u)}>
                          Reintentar
                        </button>
                      )}
                      <button type="button" className="text-btn" onClick={() => setUploads((l) => l.filter((x) => x.key !== u.key))}>
                        Descartar
                      </button>
                    </span>
                  </>
                ) : (
                  <progress className="att-progress" max={1} value={u.progress} aria-label={`Subiendo ${u.file.name}`} />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {editable && (
        <div className="mm-attach">
          {fileInput(mediaRef, { accept: ACCEPT_MEDIA, multiple: true })}
          {fileInput(cameraRef, { accept: ACCEPT_CAMERA, capture: 'environment' })}
          {fileInput(anyRef, { multiple: true })}
          <button
            type="button"
            className="cw-button"
            data-tone="tonal"
            aria-expanded={menuOpen}
            aria-controls={menuId}
            disabled={pendingEntry}
            onClick={() => {
              setMenuOpen((o) => !o)
              haptic.light()
            }}
          >
            <Icon name="attach_file" size={20} /> Adjuntar
            <Icon name={menuOpen ? 'expand_less' : 'expand_more'} size={20} />
          </button>
          {menuOpen && (
            <div id={menuId} className="mm-attach-choices" role="group" aria-label="Origen del archivo">
              <button type="button" className="mm-attach-choice" onClick={() => pick(mediaRef.current)}>
                <Icon name="photo_library" size={22} />
                <span>
                  <strong>Archivos o galería</strong>
                  <small>Fotos, audio, PDF, texto y hojas</small>
                </span>
              </button>
              <button type="button" className="mm-attach-choice" onClick={() => pick(cameraRef.current)}>
                <Icon name="photo_camera" size={22} />
                <span>
                  <strong>Tomar foto</strong>
                  <small>Abre la cámara</small>
                </span>
              </button>
              <button type="button" className="mm-attach-choice" onClick={() => pick(anyRef.current)}>
                <Icon name="folder_open" size={22} />
                <span>
                  <strong>Otros archivos</strong>
                  <small>Cualquier formato</small>
                </span>
              </button>
            </div>
          )}
          <small className="muted">{pendingEntry ? 'Espera a que el registro se sincronice para adjuntar.' : 'Máximo 25 MiB por archivo.'}</small>
        </div>
      )}
      <AttachmentViewer att={viewing} onClose={() => setViewing(null)} />
    </div>
  )
}

/**
 * Opens any attachment: images in the full-screen lightbox, everything else in a sheet
 * (PDF, text, audio player, or a download for formats without a safe preview).
 */
export function AttachmentViewer({ att, onClose, footerExtra }: { att: AttachmentMeta | null; onClose: () => void; footerExtra?: ReactNode }) {
  const image = !!att && isImage(att)
  return (
    <>
      <ImageLightbox att={image ? att : null} onClose={onClose} />
      <FileSheet att={image ? null : att} onClose={onClose} footerExtra={footerExtra} />
    </>
  )
}

function FileSheet({ att, onClose, footerExtra }: { att: AttachmentMeta | null; onClose: () => void; footerExtra?: ReactNode }) {
  const mime = att ? attachmentMime(att) : ''
  const audio = mime.startsWith('audio/')
  const previewable = mime === 'application/pdf' || mime.startsWith('text/') || mime.includes('json')
  // Audio streams through its own pill; other formats load only when they can be shown.
  const { url, blob, error } = useBlobUrl(att, !!att && previewable)
  const [text, setText] = useState<string | null>(null)
  useEffect(() => {
    setText(null)
    if (blob && (mime.startsWith('text/') || mime.includes('json'))) void blob.text().then((t) => setText(t.slice(0, 200_000)))
  }, [blob, mime])

  const download = async () => {
    if (!att) return
    try {
      downloadBlob(blob ?? (await getAttachmentBlob(att.id)), attachmentName(att) || 'archivo')
    } catch (e) {
      haptic.error()
      showSnack(errorMessage(e), { tone: 'error' })
    }
  }

  return (
    <Sheet
      open={!!att}
      onClose={onClose}
      title={attachmentName(att) || 'Archivo'}
      wide={!audio}
      className="viewer"
      footer={
        <>
          {footerExtra}
          <span className="spacer" />
          <button type="button" className="cw-button" onClick={() => void download()}>
            <Icon name="download" size={20} /> Descargar
          </button>
        </>
      }
    >
      {att && (
        <div className="viewer-stage" data-kind={audio ? 'audio' : undefined}>
          {audio ? (
            <div className="mm-audio-sheet">
              <Icon name="graphic_eq" size={40} />
              <AudioPill att={att} large />
              <span className="muted small">{fmtBytes(attachmentSize(att))}</span>
            </div>
          ) : !previewable ? (
            <div className="empty-state">
              <Icon name={fileIcon(mime)} size={40} />
              <p>Vista previa no disponible para este tipo de archivo.</p>
            </div>
          ) : (
            <>
              {error && <p role="alert">{error}</p>}
              {!error && !url && <p className="muted">Cargando…</p>}
              {url && mime === 'application/pdf' && <iframe src={url} title={attachmentName(att) || 'PDF'} />}
              {url && text !== null && <pre className="viewer-text">{text}</pre>}
            </>
          )}
        </div>
      )}
    </Sheet>
  )
}
