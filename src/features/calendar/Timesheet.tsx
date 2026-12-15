import { DateTime } from "luxon";
import type { Entry, Catalog, EntryInput } from "../../../shared/contracts";
import { clippedMs, duration } from "../../../shared/time";
import { blankInput } from "../../lib/entry";
export function Timesheet({
  entries,
  catalog,
  from,
  days,
  now,
  onCreate,
}: {
  entries: Entry[];
  catalog: Catalog;
  from: DateTime;
  days: number;
  now: number;
  onCreate: (e: EntryInput) => void;
}) {
  const dates = Array.from({ length: days }, (_, i) => from.plus({ days: i })),
    ps = [
      { id: null, name: "No project", color: "#a09ba3" },
      ...catalog.projects.filter(
        (p) => !p.archived || entries.some((e) => e.projectId === p.id),
      ),
    ];
  const sum = (project: string | null, day: DateTime) =>
    entries
      .filter((e) => e.projectId === project && e.kind === "logged")
      .reduce(
        (n, e) =>
          n +
          clippedMs(e, day.toMillis(), day.plus({ days: 1 }).toMillis(), now),
        0,
      );
  return (
    <div className="timesheet table-scroll">
      <table>
        <thead>
          <tr>
            <th>Project</th>
            {dates.map((d) => (
              <th key={d.toISODate()}>{d.toFormat("ccc dd")}</th>
            ))}
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          {ps.map((p) => (
            <tr key={p.id ?? "none"}>
              <td>
                <span className="color-dot" style={{ background: p.color }} />
                {p.name}
              </td>
              {dates.map((d) => (
                <td key={d.toISODate()}>
                  <button
                    aria-label={`Add time to ${p.name} on ${d.toISODate()}`}
                    onClick={() =>
                      onCreate({
                        ...blankInput(),
                        projectId: p.id,
                        startTime: d.set({ hour: 9 }).toUTC().toISO()!,
                        endTime: d.set({ hour: 10 }).toUTC().toISO()!,
                      })
                    }
                  >
                    {sum(p.id, d) ? duration(sum(p.id, d)) : "—"}
                  </button>
                </td>
              ))}
              <td>{duration(dates.reduce((n, d) => n + sum(p.id, d), 0))}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th>Total</th>
            {dates.map((d) => (
              <th key={d.toISODate()}>
                {duration(ps.reduce((n, p) => n + sum(p.id, d), 0))}
              </th>
            ))}
            <th>
              {duration(
                dates.reduce(
                  (n, d) => n + ps.reduce((s, p) => s + sum(p.id, d), 0),
                  0,
                ),
              )}
            </th>
          </tr>
        </tfoot>
      </table>
      <p className="calendar-hint">
        Click a day cell to add logged time. Open List or Calendar to edit
        existing entries.
      </p>
    </div>
  );
}
