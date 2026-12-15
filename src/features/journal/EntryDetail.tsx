import { useState } from "react";
import { DateTime } from "luxon";
import {
  Maximize2,
  Pencil,
  Play,
  Folder,
  Clock,
  Paperclip,
} from "lucide-react";
import type { Catalog, Entry } from "../../../shared/contracts";
import { Modal } from "../../components/ui/Overlay";
import { useDisplay } from "../../lib/display";
import { AttachmentGallery } from "./Attachments";
export function EntryDetail({
  entry,
  catalog,
  now,
  onClose,
  onEdit,
  onResume,
  onProject,
}: {
  entry: Entry;
  catalog: Catalog;
  now: number;
  onClose: () => void;
  onEdit: (e: Entry) => void;
  onResume: (e: Entry) => void;
  onProject: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { settings, time, date, duration } = useDisplay();
  const start = DateTime.fromISO(entry.startTime).setZone(settings.timezone),
    end = entry.endTime
      ? DateTime.fromISO(entry.endTime).setZone(settings.timezone)
      : null;
  const p = catalog.projects.find((p) => p.id === entry.projectId),
    t = catalog.tasks.find((t) => t.id === entry.taskId);
  return (
    <Modal
      title={expanded ? "Time log details" : "Time log preview"}
      onClose={onClose}
      wide={expanded}
    >
      <article className={`entry-detail ${expanded ? "expanded" : ""}`}>
        <div className="detail-heading">
          <span className="entry-kind">
            {entry.kind === "planned" ? "Planned" : end ? "Logged" : "Running"}
          </span>
          <strong>
            <Clock size={15} />
            {duration((end?.toMillis() ?? now) - start.toMillis(), true)}
          </strong>
        </div>
        <h2>{entry.description || t?.name || "(No description)"}</h2>
        <p className="detail-period">
          {date(start)} · {time(start)} –{" "}
          {end
            ? `${end.hasSame(start, "day") ? "" : date(end) + " · "}${time(end)}`
            : "Now"}
          <small>{settings.timezone}</small>
        </p>
        <div className="detail-classification">
          {p ? (
            <button
              type="button"
              onClick={() => onProject(p.id)}
              style={{ color: p.color }}
            >
              <Folder size={15} />
              {p.name}
              {t ? ` / ${t.name}` : ""}
            </button>
          ) : (
            <span>No project</span>
          )}
          {entry.billable && <span>Billable</span>}
          {entry.tagIds.map((id) => (
            <span className="detail-tag" key={id}>
              #{catalog.tags.find((t) => t.id === id)?.name ?? "Tag"}
            </span>
          ))}
        </div>
        <section className="detail-notes">
          <h3>Work log</h3>
          {entry.notes ? (
            <div className={expanded ? "" : "notes-preview"}>{entry.notes}</div>
          ) : (
            <p className="muted">
              Add notes to record your progress, decisions and next steps.
            </p>
          )}
        </section>
        {!!entry.attachments?.length && (
          <section>
            <h3>
              <Paperclip size={15} /> {entry.attachments.length} attachments
            </h3>
            <AttachmentGallery files={entry.attachments} small={!expanded} />
          </section>
        )}
        <footer className="detail-actions">
          {!expanded && (
            <button onClick={() => setExpanded(true)}>
              <Maximize2 size={15} /> Expand details
            </button>
          )}
          <span className="spacer" />
          {end && (
            <button onClick={() => onResume(entry)}>
              <Play size={14} /> Continue
            </button>
          )}
          <button className="primary" onClick={() => onEdit(entry)}>
            <Pencil size={14} /> Edit time & notes
          </button>
        </footer>
      </article>
    </Modal>
  );
}
