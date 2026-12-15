import { useEffect, useRef, useState } from "react";
import {
  Paperclip,
  FileText,
  Download,
  Trash2,
  Image as ImageIcon,
  RotateCcw,
  Upload,
} from "lucide-react";
import type { Attachment } from "../../../shared/attachments";
import {
  attachmentPreviewKind,
  MAX_ATTACHMENT_BYTES,
} from "../../../shared/attachments";
import { api } from "../../lib/api";
import { Modal } from "../../components/ui/Overlay";
import "./journal.css";
const fileUrl = (a: Attachment, download = false) =>
  `/api/attachments/${a.id}/content${download ? "?download=1" : ""}`;
export const fileSize = (size: number) =>
  size < 1024 * 1024
    ? `${Math.max(1, Math.round(size / 1024))} KB`
    : `${(size / (1024 * 1024)).toFixed(1)} MB`;
export async function uploadAttachment(entryId: string, file: File) {
  const form = new FormData();
  form.set("file", file);
  const r = await fetch(`/api/entries/${entryId}/attachments`, {
    method: "POST",
    body: form,
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error ?? "Could not attach this file.");
  return d as Attachment;
}
export function AttachmentPreview({
  file,
  onClose,
}: {
  file: Attachment;
  onClose: () => void;
}) {
  const kind = attachmentPreviewKind(file.mimeType);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (kind !== "text") return;
    const abort = new AbortController();
    void fetch(fileUrl(file), { signal: abort.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error("Could not load this file.");
        setText((await r.text()).slice(0, 256000));
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [file.id, kind]);
  return (
    <Modal title={file.name} onClose={onClose} wide>
      <div className="attachment-viewer">
        {kind === "image" ? (
          <img src={fileUrl(file)} alt={file.name} />
        ) : kind === "pdf" ? (
          <iframe title={`PDF preview: ${file.name}`} src={fileUrl(file)} />
        ) : kind === "text" ? (
          <pre>{error || text || "Loading preview…"}</pre>
        ) : (
          <div className="file-download-state">
            <FileText size={44} />
            <p>Download this file to view it in its application.</p>
          </div>
        )}
        <footer>
          <span>
            {file.mimeType} · {fileSize(file.size)}
          </span>
          <a
            className="button-link"
            href={fileUrl(file, true)}
            download={file.name}
          >
            <Download size={16} /> Download original
          </a>
        </footer>
        {kind === "text" && file.size > 256000 && (
          <p className="muted">
            Preview limited to the first 256,000 characters. Download the
            original for the full file.
          </p>
        )}
      </div>
    </Modal>
  );
}
export function AttachmentGallery({
  files,
  small = false,
  onSelect,
}: {
  files: Attachment[];
  small?: boolean;
  onSelect?: (a: Attachment) => void;
}) {
  const [preview, setPreview] = useState<Attachment | null>(null);
  return (
    <>
      <div className={`attachment-gallery ${small ? "small" : ""}`}>
        {files.map((a) => (
          <button
            type="button"
            className="attachment-tile"
            key={a.id}
            onClick={() => (onSelect ? onSelect(a) : setPreview(a))}
            aria-label={`Preview ${a.name}`}
          >
            <span className="attachment-thumbnail">
              {attachmentPreviewKind(a.mimeType) === "image" ? (
                <img src={fileUrl(a)} alt="" loading="lazy" />
              ) : (
                <FileText size={28} />
              )}
            </span>
            <strong title={a.name}>{a.name}</strong>
            <small>{fileSize(a.size)}</small>
          </button>
        ))}
      </div>
      {preview && (
        <AttachmentPreview file={preview} onClose={() => setPreview(null)} />
      )}
    </>
  );
}
function PendingFile({ file, onRemove }: { file: File; onRemove: () => void }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!/image\/(png|jpeg|webp|gif|avif)/.test(file.type)) return;
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return (
    <div className="pending-file">
      {url ? <img src={url} alt={file.name} /> : <FileText size={20} />}
      <span>
        {file.name}
        <small>{fileSize(file.size)} · uploads when saved</small>
      </span>
      <button
        type="button"
        className="icon-button"
        aria-label={`Remove queued ${file.name}`}
        onClick={onRemove}
      >
        <Trash2 size={15} />
      </button>
    </div>
  );
}
export function AttachmentManager({
  entryId,
  queued,
  setQueued,
  onChanged,
}: {
  entryId?: string;
  queued: File[];
  setQueued: (files: File[]) => void;
  onChanged?: () => Promise<void>;
}) {
  const [files, setFiles] = useState<Attachment[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [removed, setRemoved] = useState<Attachment | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const load = async () => {
    if (entryId)
      setFiles(await api<Attachment[]>(`/entries/${entryId}/attachments`));
  };
  useEffect(() => {
    let live = true;
    if (entryId)
      void api<Attachment[]>(`/entries/${entryId}/attachments`)
        .then((a) => {
          if (live) setFiles(a);
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    return () => {
      live = false;
    };
  }, [entryId]);
  const choose = async (selected: File[]) => {
    if (busy) return;
    setError("");
    if (selected.some((f) => f.size > MAX_ATTACHMENT_BYTES)) {
      setError("Each attachment must be 25 MB or smaller.");
      return;
    }
    if (!entryId) {
      setQueued([...queued, ...selected]);
      return;
    }
    setBusy(true);
    try {
      for (const file of selected) {
        await uploadAttachment(entryId, file);
        await load();
      }
      await onChanged?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (a: Attachment) => {
    setBusy(true);
    setError("");
    try {
      await api(`/attachments/${a.id}`, "DELETE");
      setRemoved(a);
      await load();
      await onChanged?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      className="attachments-section"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files.length) void choose([...e.dataTransfer.files]);
      }}
    >
      <header>
        <h3>
          <Paperclip size={16} /> Attachments
        </h3>
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          <Upload size={14} />
          {busy ? "Uploading…" : "Attach files"}
        </button>
      </header>
      <input
        ref={input}
        aria-label="Attach files"
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) void choose([...e.target.files]);
          e.target.value = "";
        }}
      />
      <p className="muted">
        Images, documents and progress files · up to 25 MB each. Drop files
        here.
      </p>
      {!files.length && !queued.length && (
        <div className="attachment-empty">
          <ImageIcon size={22} />
          <span>Keep visual evidence of what you worked on.</span>
        </div>
      )}
      <AttachmentGallery files={files} />
      {!!files.length && (
        <div className="attachment-remove-list">
          {files.map((a) => (
            <button
              type="button"
              key={a.id}
              className="icon-button"
              disabled={busy}
              onClick={() => void remove(a)}
              aria-label={`Remove attachment ${a.name}`}
            >
              <Trash2 size={13} />
              <span>Remove {a.name}</span>
            </button>
          ))}
        </div>
      )}
      {queued.map((file, i) => (
        <PendingFile
          file={file}
          key={`${file.name}-${i}`}
          onRemove={() => setQueued(queued.filter((_, n) => n !== i))}
        />
      ))}
      {removed && (
        <p className="muted">
          Attachment removed.{" "}
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api(`/attachments/${removed.id}/restore`, "POST");
                setRemoved(null);
                await load();
                await onChanged?.();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <RotateCcw size={13} /> Undo
          </button>
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
