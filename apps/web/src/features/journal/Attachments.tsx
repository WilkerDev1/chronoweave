import { useEffect, useRef, useState } from 'react'
import { api, downloadBlob, errorMessage } from '../../lib/api'
import { deleteAttachment, MAX_ATTACHMENT_BYTES, showSnack, uploadAttachment } from '../../lib/store'
import { fmtBytes } from '../../lib/time'
import { attachmentExt, attachmentMime, attachmentName, attachmentSize, type AttachmentMeta, type TimeEntry } from '../../lib/types'
import { Icon } from '../../components/Icon'
import { Sheet } from '../../components/Sheet'

const blobCache = new Map<string, Promise<Blob>>()

function getBlob(id: string): Promise<Blob> {
  let p = blobCache.get(id)
  if (!p) {
    p = api.attachmentBlob(id)
    p.catch(() => blobCache.delete(id))
    blobCache.set(id, p)
  }
  return p
}

export function useBlobUrl(att: AttachmentMeta | null, enabled = true): { url: string | null; blob: Blob | null; error: string | null } {
  const [res, setRes] = useState<{ url: string | null; blob: Blob | null; error: string | null }>({ url: null, blob: null, error: null })
  useEffect(() => {
    if (!att || !enabled) return
    let url: string | null = null
    let alive = true
    getBlob(att.id).then(
      (blob) => {
        if (!alive) return
        url = URL.createObjectURL(blob)
        setRes({ url, blob, error: null })
      },
      (e) => alive && setRes({ url: null, blob: null, error: errorMessage(e) }),
    )
    return () => {
      alive = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [att, enabled])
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

function Thumb({ att }: { att: AttachmentMeta }) {
  const mime = attachmentMime(att)
  const isImage = mime.startsWith('image/')
  const { url } = useBlobUrl(att, isImage)
  if (isImage && url) return <img src={url} alt="" className="att-thumb-img" loading="lazy" />
  return (
    <span className="att-thumb-icon">
      <Icon name={fileIcon(mime)} size={32} />
      <small>{mime === 'application/pdf' ? 'PDF' : attachmentExt(att)}</small>
    </span>
  )
}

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
  const inputRef = useRef<HTMLInputElement>(null)
  const attachments = (entry.attachments ?? []).filter((a) => !a.deleted_at)

  const run = async (u: Upload) => {
    setUploads((list) => list.map((x) => (x.key === u.key ? { ...x, progress: 0, error: undefined } : x)))
    try {
      await uploadAttachment(entry.id, u.file, (f) => setUploads((list) => list.map((x) => (x.key === u.key ? { ...x, progress: f } : x))))
      setUploads((list) => list.filter((x) => x.key !== u.key))
    } catch (e) {
      setUploads((list) => list.map((x) => (x.key === u.key ? { ...x, error: errorMessage(e) } : x)))
    }
  }

  const add = (files: FileList | null) => {
    if (!files) return
    for (const file of Array.from(files)) {
      const u: Upload = { key: `${file.name}-${file.size}-${Math.random()}`, file, progress: 0 }
      if (file.size > MAX_ATTACHMENT_BYTES) u.error = `Supera 25 MiB (${fmtBytes(file.size)})`
      setUploads((list) => [...list, u])
      if (!u.error) void run(u)
    }
  }

  return (
    <div className="att-strip">
      {projectOnly && <p className="att-note">Adjuntos de este registro dentro del proyecto</p>}
      <ul className="att-list">
        {attachments.map((a) => (
          <li key={a.id} className="att-item">
            <button type="button" className="att-thumb" onClick={() => setViewing(a)} aria-label={`Abrir ${attachmentName(a)}`}>
              <Thumb att={a} />
            </button>
            <div className="att-meta">
              <span className="att-name" title={attachmentName(a)}>
                {attachmentName(a) || 'Archivo sin nombre'}
              </span>
              <span className="att-size">{fmtBytes(attachmentSize(a))}</span>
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
      {editable && (
        <>
          <input ref={inputRef} type="file" multiple hidden onChange={(e) => {
            add(e.target.files)
            e.target.value = ''
          }} />
          <button type="button" className="cw-button" data-tone="tonal" onClick={() => inputRef.current?.click()}>
            <Icon name="attach_file" size={20} /> Adjuntar archivo
          </button>
          <small className="muted"> Máximo 25 MiB por archivo.</small>
        </>
      )}
      <AttachmentViewer att={viewing} onClose={() => setViewing(null)} />
    </div>
  )
}

export function AttachmentViewer({ att, onClose }: { att: AttachmentMeta | null; onClose: () => void }) {
  const mime = att ? attachmentMime(att) : ''
  const { url, blob, error } = useBlobUrl(att)
  const [text, setText] = useState<string | null>(null)
  useEffect(() => {
    setText(null)
    if (blob && (mime.startsWith('text/') || mime.includes('json'))) void blob.text().then((t) => setText(t.slice(0, 200_000)))
  }, [blob, mime])

  return (
    <Sheet
      open={!!att}
      onClose={onClose}
      title={attachmentName(att) || 'Archivo'}
      wide
      className="viewer"
      footer={
        <button type="button" className="cw-button" disabled={!blob} onClick={() => blob && att && downloadBlob(blob, attachmentName(att) || 'archivo')}>
          <Icon name="download" size={20} /> Descargar
        </button>
      }
    >
      <div className="viewer-stage">
        {error && <p role="alert">{error}</p>}
        {!error && !url && <p className="muted">Cargando…</p>}
        {url && mime.startsWith('image/') && <img src={url} alt={attachmentName(att)} />}
        {url && mime === 'application/pdf' && <iframe src={url} title={attachmentName(att) || 'PDF'} />}
        {url && text !== null && <pre className="viewer-text">{text}</pre>}
        {url && !mime.startsWith('image/') && mime !== 'application/pdf' && text === null && (
          <div className="empty-state">
            <Icon name={fileIcon(mime)} size={40} />
            <p>Vista previa no disponible para este tipo de archivo.</p>
          </div>
        )}
      </div>
    </Sheet>
  )
}
