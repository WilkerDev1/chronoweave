import { useState } from "react";
import { DateTime } from "luxon";
import { Copy, Play, Trash2 } from "lucide-react";
import type { Entry, EntryInput, Catalog } from "../../../shared/contracts";
import { duration } from "../../../shared/time";
import { Modal } from "../../components/ui/Overlay";
import { ProjectPicker, TagPicker } from "../projects/Picker";
export function EntryEditor({
  entry,
  catalog,
  zone,
  onSave,
  onDelete,
  onDuplicate,
  onResume,
  onClose,
  onCreate,
  onPin,
  onTag,
}: {
  entry: EntryInput & { id?: string; revision?: number };
  catalog: Catalog;
  zone: string;
  onSave: (v: EntryInput & { id?: string; revision?: number }) => Promise<void>;
  onDelete: (e: Entry) => Promise<void>;
  onDuplicate: (e: EntryInput) => Promise<void>;
  onResume: (e: EntryInput) => Promise<void>;
  onClose: () => void;
  onCreate: (k: "projects" | "tasks") => void;
  onPin: (id: string, pinned: boolean) => void;
  onTag: (name: string) => Promise<string>;
}) {
  const [v, setV] = useState({ ...entry }),
    [start, setStart] = useState(
      DateTime.fromISO(entry.startTime)
        .setZone(zone)
        .toFormat("yyyy-MM-dd'T'HH:mm"),
    ),
    [end, setEnd] = useState(
      entry.endTime
        ? DateTime.fromISO(entry.endTime)
            .setZone(zone)
            .toFormat("yyyy-MM-dd'T'HH:mm")
        : "",
    ),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const execute = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const convert = () => {
    const a = DateTime.fromISO(start, { zone }),
      b = end ? DateTime.fromISO(end, { zone }) : null;
    if (
      !a.isValid ||
      a.toFormat("yyyy-MM-dd'T'HH:mm") !== start ||
      (b && (!b.isValid || b.toFormat("yyyy-MM-dd'T'HH:mm") !== end))
    )
      throw new Error("Enter valid local dates and times.");
    if (!b && (!entry.id || v.kind === "planned"))
      throw new Error("Enter an end time.");
    const startISO =
      start ===
      DateTime.fromISO(entry.startTime)
        .setZone(zone)
        .toFormat("yyyy-MM-dd'T'HH:mm")
        ? entry.startTime
        : a.toUTC().toISO()!;
    const endISO =
      end ===
      (entry.endTime
        ? DateTime.fromISO(entry.endTime)
            .setZone(zone)
            .toFormat("yyyy-MM-dd'T'HH:mm")
        : "")
        ? entry.endTime
        : (b?.toUTC().toISO() ?? null);
    if (endISO && Date.parse(endISO) <= Date.parse(startISO))
      throw new Error("End must be after start.");
    return { ...v, startTime: startISO, endTime: endISO };
  };
  return (
    <Modal
      title={entry.id ? "Edit time entry" : "New time entry"}
      onClose={onClose}
      wide
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void execute(async () => {
            await onSave(convert());
          });
        }}
      >
        <label>
          Description
          <input
            autoFocus
            placeholder="What are you working on?"
            value={v.description}
            onChange={(e) => setV({ ...v, description: e.target.value })}
          />
        </label>
        <div className="entry-selectors">
          <ProjectPicker
            catalog={catalog}
            value={v}
            onChange={(s) => setV({ ...v, ...s })}
            onCreate={onCreate}
            onPin={onPin}
          />
          <TagPicker
            catalog={catalog}
            ids={v.tagIds}
            onChange={(tagIds) => setV({ ...v, tagIds })}
            onCreate={async (name) => {
              const id = await onTag(name);
              setV((current) => ({
                ...current,
                tagIds: [...current.tagIds, id],
              }));
            }}
          />
        </div>
        <div className="form-grid">
          <label>
            Start
            <input
              required
              aria-label="Start time"
              type="datetime-local"
              value={start}
              onChange={(e) => setStart(e.target.value)}
            />
          </label>
          <label>
            End
            {!entry.endTime && entry.id && (
              <span className="muted"> · Running</span>
            )}
            <input
              aria-label="End time"
              type="datetime-local"
              value={end}
              onChange={(e) => setEnd(e.target.value)}
              required={!!entry.endTime || !entry.id}
            />
          </label>
        </div>
        <div className="form-grid">
          <label>
            Type
            <select
              value={v.kind}
              onChange={(e) =>
                setV({ ...v, kind: e.target.value as EntryInput["kind"] })
              }
            >
              <option value="logged">Logged</option>
              <option value="planned">Planned</option>
            </select>
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={v.billable}
              onChange={(e) => setV({ ...v, billable: e.target.checked })}
            />
            Billable
          </label>
        </div>
        <label>
          Notes
          <textarea
            rows={5}
            placeholder="What did you do? Decisions, progress, links…"
            maxLength={100000}
            value={v.notes}
            onChange={(e) => setV({ ...v, notes: e.target.value })}
          />
        </label>
        <p className="muted">
          Times in {zone}
          {end &&
            ` · ${duration(DateTime.fromISO(end, { zone }).toMillis() - DateTime.fromISO(start, { zone }).toMillis())}`}
        </p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <footer className="entry-actions">
          {entry.id && (
            <>
              <button
                type="button"
                className="danger icon-button"
                aria-label="Delete time entry"
                disabled={busy}
                onClick={() => void execute(() => onDelete(entry as Entry))}
              >
                <Trash2 size={17} />
              </button>
              <button
                type="button"
                aria-label="Duplicate time entry"
                disabled={busy}
                onClick={() => void execute(() => onDuplicate(convert()))}
              >
                <Copy size={15} />
                Duplicate
              </button>
              {entry.endTime && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void execute(() => onResume(convert()))}
                >
                  <Play size={14} />
                  Continue
                </button>
              )}
            </>
          )}
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
