import { test } from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import type { Entry, Catalog } from "../shared/contracts";
import { reportBreakdown, reportDays, csvCell } from "../shared/report";
const catalog: Catalog = {
  clients: [],
  projects: ["a", "b"].map((id) => ({
    id,
    name: "Same name",
    color: "#ff0000",
    archived: false,
    pinned: false,
    billable: false,
    clientId: null,
  })),
  tasks: [],
  tags: [
    { id: "tag1", name: "First", archived: false },
    { id: "tag2", name: "Second", archived: false },
  ],
};
const entry = (id: string, projectId: string): Entry => ({
  id,
  description: "Work",
  notes: "",
  projectId,
  taskId: null,
  tagIds: ["tag1", "tag2"],
  kind: "logged",
  billable: false,
  startTime: "2026-10-13T23:30:00-04:00",
  endTime: "2026-10-14T00:30:00-04:00",
  revision: 1,
  deletedAt: null,
  createdAt: "",
  updatedAt: "",
});
const from = DateTime.fromISO("2026-10-13", { zone: "America/Santo_Domingo" });
const to = from.plus({ days: 3 });
test("report days split midnight and retain inactive days", () => {
  const days = reportDays([entry("1", "a")], from, to, to.toMillis());
  assert.deepEqual(
    days.map((d) => d.ms),
    [1800000, 1800000, 0],
  );
  assert.equal(days[0].projects.get("a"), 1800000);
});
test("breakdown keeps same-named projects distinct and tags count once per group", () => {
  const entries = [entry("1", "a"), entry("2", "b")];
  const projects = reportBreakdown(
    entries,
    catalog,
    "project",
    from.toMillis(),
    to.toMillis(),
    to.toMillis(),
  );
  assert.equal(projects.length, 2);
  assert.notEqual(projects[0].id, projects[1].id);
  const tags = reportBreakdown(
    entries,
    catalog,
    "tag",
    from.toMillis(),
    to.toMillis(),
    to.toMillis(),
  );
  assert.equal(tags.length, 2);
  assert.equal(tags[0].ms, 7200000);
  assert.equal(tags[0].entries.length, 2);
});
test("daily reports preserve DST elapsed time and exclude entries outside range", () => {
  const start = DateTime.fromISO("2026-11-01", { zone: "America/New_York" });
  const end = start.plus({ days: 1 });
  const e = {
    ...entry("1", "a"),
    startTime: start.toISO()!,
    endTime: end.toISO()!,
  };
  assert.equal(reportDays([e], start, end, end.toMillis())[0].ms, 25 * 3600000);
  assert.equal(
    reportBreakdown(
      [e],
      catalog,
      "project",
      end.toMillis(),
      end.plus({ days: 1 }).toMillis(),
      end.toMillis(),
    ).length,
    0,
  );
});
test("CSV quotes notes and neutralizes spreadsheet formulas including whitespace", () => {
  assert.equal(csvCell('first\n"second"'), '"first\n""second"""');
  assert.equal(csvCell("  =1+1"), '"\'  =1+1"');
});
