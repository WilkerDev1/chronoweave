import { test } from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import { daySegments, clippedMs, parseDuration } from "../shared/time.js";
import type { Entry } from "../shared/contracts.js";
const e = (startTime: string, endTime: string | null): Entry => ({
  id: crypto.randomUUID(),
  revision: 1,
  description: "test",
  notes: "",
  projectId: null,
  taskId: null,
  tagIds: [],
  kind: "logged",
  billable: false,
  startTime,
  endTime,
  deletedAt: null,
  createdAt: startTime,
  updatedAt: startTime,
});
test("duration input accepts human and clock formats and rejects invalid minutes", () => {
  assert.equal(parseDuration("1h 30m"), 5400000);
  assert.equal(parseDuration("1:30:00"), 5400000);
  assert.equal(parseDuration("90m"), 5400000);
  assert.equal(parseDuration("1:90:00"), null);
  assert.equal(parseDuration("bad"), null);
});
test("entries across midnight split without double counting, including a DST day", () => {
  const from = DateTime.fromISO("2026-11-01", { zone: "America/New_York" }),
    to = from.plus({ days: 1 });
  const entry = e(
    from.minus({ minutes: 30 }).toISO()!,
    to.plus({ minutes: 30 }).toISO()!,
  );
  const s = daySegments(entry, from, to, Date.now());
  assert.equal(to.diff(from, "hours").hours, 25);
  assert.equal(
    s.reduce((n, x) => n + x.ms, 0),
    25 * 3600000,
  );
  assert.equal(
    clippedMs(entry, from.toMillis(), to.toMillis(), Date.now()),
    25 * 3600000,
  );
  const a = DateTime.fromISO("2026-10-12T23:30", {
    zone: "America/Santo_Domingo",
  });
  const cross = e(a.toISO()!, a.plus({ hours: 2 }).toISO()!);
  const days = daySegments(
    cross,
    a.startOf("day"),
    a.startOf("day").plus({ days: 2 }),
    Date.now(),
  );
  assert.equal(days.length, 2);
  assert.equal(days[0].ms, 1800000);
  assert.equal(days[1].ms, 5400000);
});
test("running timer is clipped by now and report period", () => {
  assert.equal(
    clippedMs(
      e("2026-10-12T10:00Z", null),
      Date.parse("2026-10-12T09:00Z"),
      Date.parse("2026-10-12T13:00Z"),
      Date.parse("2026-10-12T11:00Z"),
    ),
    3600000,
  );
});
