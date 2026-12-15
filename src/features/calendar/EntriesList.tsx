import { DateTime } from "luxon";
import { Play, StickyNote, Hash, DollarSign } from "lucide-react";
import type { Catalog, Entry } from "../../../shared/contracts";
import { duration } from "../../../shared/time";
export function EntriesList({
  entries,
  catalog,
  zone,
  now,
  onEdit,
  onResume,
}: {
  entries: Entry[];
  catalog: Catalog;
  zone: string;
  now: number;
  onEdit: (e: Entry) => void;
  onResume: (e: Entry) => void;
}) {
  const groups = new Map<string, Entry[]>();
  for (const e of [...entries].sort((a, b) =>
    b.startTime.localeCompare(a.startTime),
  )) {
    const day = DateTime.fromISO(e.startTime).setZone(zone).toISODate()!;
    groups.set(day, [...(groups.get(day) ?? []), e]);
  }
  return (
    <div className="entries-list">
      {!groups.size && (
        <div className="empty-state">
          <h2>No time entries in this period</h2>
          <p>
            Start the timer or add time manually. You can also plan your week by
            drawing a block on the calendar.
          </p>
        </div>
      )}
      {[...groups].map(([day, es]) => (
        <section key={day}>
          <header>
            <h3>{DateTime.fromISO(day, { zone }).toFormat("cccc, LLL d")}</h3>
            <span>
              {duration(
                es
                  .filter((e) => e.kind === "logged")
                  .reduce(
                    (n, e) =>
                      n +
                      (e.endTime ? Date.parse(e.endTime) : now) -
                      Date.parse(e.startTime),
                    0,
                  ),
              )}
            </span>
          </header>
          {es.map((e) => {
            const p = catalog.projects.find((p) => p.id === e.projectId),
              t = catalog.tasks.find((t) => t.id === e.taskId);
            return (
              <div key={e.id} className="entry-row">
                <button className="entry-main" onClick={() => onEdit(e)}>
                  <strong>
                    {e.description || t?.name || "(No description)"}
                  </strong>
                  <span style={{ color: p?.color }}>
                    {p?.name ?? "No project"}
                    {t && ` / ${t.name}`}
                    <small>{e.kind === "planned" ? "Planned" : ""}</small>
                  </span>
                  {e.notes && (
                    <p className="entry-note">
                      <StickyNote size={13} />
                      {e.notes}
                    </p>
                  )}
                </button>
                <div className="entry-meta">
                  <span>
                    {e.billable && <DollarSign size={13} />}{" "}
                    {e.tagIds
                      .map((id) => catalog.tags.find((t) => t.id === id)?.name)
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                  <span>
                    {DateTime.fromISO(e.startTime)
                      .setZone(zone)
                      .toFormat("h:mm a")}{" "}
                    –{" "}
                    {e.endTime
                      ? DateTime.fromISO(e.endTime)
                          .setZone(zone)
                          .toFormat("h:mm a")
                      : "Running"}
                  </span>
                  <strong>
                    {duration(
                      (e.endTime ? Date.parse(e.endTime) : now) -
                        Date.parse(e.startTime),
                      true,
                    )}
                  </strong>
                </div>
                <button
                  className="icon-button"
                  aria-label={`Continue ${e.description || "entry"}`}
                  onClick={() => onResume(e)}
                >
                  <Play size={16} />
                </button>
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}
