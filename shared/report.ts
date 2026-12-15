import { DateTime } from "luxon";
import type { Catalog, Entry } from "./contracts";
import { clippedMs, daySegments } from "./time";

export type ReportGroup = "project" | "task" | "client" | "description" | "tag";
export type Breakdown = {
  id: string;
  name: string;
  color: string;
  ms: number;
  entries: Entry[];
};
export const neutralColor = "#a09ba3";
export function groupKeys(entry: Entry, catalog: Catalog, group: ReportGroup) {
  const project = catalog.projects.find((p) => p.id === entry.projectId);
  const task = catalog.tasks.find((t) => t.id === entry.taskId);
  const client = catalog.clients.find((c) => c.id === project?.clientId);
  const color = project?.color ?? neutralColor;
  if (group === "tag")
    return entry.tagIds.length
      ? entry.tagIds.map((id) => ({
          id: `tag:${id}`,
          name: catalog.tags.find((t) => t.id === id)?.name ?? "Unknown tag",
          color,
        }))
      : [{ id: "tag:none", name: "No tag", color }];
  if (group === "project")
    return [
      {
        id: `project:${project?.id ?? "none"}`,
        name: project?.name ?? "Without project",
        color,
      },
    ];
  if (group === "task")
    return [
      {
        id: `task:${task?.id ?? "none"}`,
        name: task?.name ?? "Without task",
        color,
      },
    ];
  if (group === "client")
    return [
      {
        id: `client:${client?.id ?? "none"}`,
        name: client?.name ?? "Without client",
        color,
      },
    ];
  return [
    {
      id: `description:${entry.description}`,
      name: entry.description || "(No description)",
      color,
    },
  ];
}
export function reportBreakdown(
  entries: Entry[],
  catalog: Catalog,
  group: ReportGroup,
  from: number,
  to: number,
  now: number,
): Breakdown[] {
  const groups = new Map<string, Breakdown>();
  for (const entry of entries) {
    const ms = clippedMs(entry, from, to, now);
    if (!ms) continue;
    for (const key of groupKeys(entry, catalog, group)) {
      const row = groups.get(key.id) ?? { ...key, ms: 0, entries: [] };
      row.ms += ms;
      if (!row.entries.some((e) => e.id === entry.id)) row.entries.push(entry);
      groups.set(key.id, row);
    }
  }
  return [...groups.values()].sort(
    (a, b) => b.ms - a.ms || a.name.localeCompare(b.name),
  );
}
export function reportDays(
  entries: Entry[],
  from: DateTime,
  to: DateTime,
  now: number,
) {
  const days = new Map<
    string,
    { date: DateTime; ms: number; projects: Map<string, number> }
  >();
  for (let day = from.startOf("day"); day < to; day = day.plus({ days: 1 }))
    days.set(day.toISODate()!, { date: day, ms: 0, projects: new Map() });
  for (const entry of entries)
    for (const segment of daySegments(entry, from, to, now)) {
      const day = days.get(segment.day)!;
      const key = entry.projectId ?? "none";
      day.ms += segment.ms;
      day.projects.set(key, (day.projects.get(key) ?? 0) + segment.ms);
    }
  return [...days.values()];
}
export function csvCell(value: string) {
  return (
    '"' +
    (/^[\s]*[=+@-]/.test(value) ? "'" + value : value).replaceAll('"', '""') +
    '"'
  );
}
