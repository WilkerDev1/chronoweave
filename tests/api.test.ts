import { test } from "node:test";
import assert from "node:assert/strict";
const url = process.env.TEST_DATABASE_URL;
test(
  "API persists notes, tags, atomic timers and detects concurrent edits; delete is reversible",
  { skip: !url },
  async () => {
    process.env.DATABASE_URL = url;
    const { app } = await import("../server/app.js");
    const { pool } = await import("../server/db/client.js");
    const call = async (
      path: string,
      method = "GET",
      body?: unknown,
      status = 200,
    ) => {
      const r = await app.request("/api" + path, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const d = (await r.json()) as any;
      assert.equal(r.status, status, JSON.stringify(d));
      return d;
    };
    const stamp = crypto.randomUUID();
    try {
      const client = await call(
          "/clients",
          "POST",
          { name: "[TEST] " + stamp },
          201,
        ),
        p = await call(
          "/projects",
          "POST",
          { name: "[TEST] " + stamp, clientId: client.id, color: "#bf7000" },
          201,
        ),
        task = await call(
          "/tasks",
          "POST",
          { name: "[TEST] task", projectId: p.id },
          201,
        ),
        tag = await call("/tags", "POST", { name: "[TEST] " + stamp }, 201);
      const base = {
        description: "[TEST] Entry",
        notes: "Saved notes\nsecond line",
        projectId: p.id,
        taskId: task.id,
        tagIds: [tag.id],
        billable: true,
        kind: "logged",
        startTime: "2026-10-12T13:00:00-04:00",
        endTime: "2026-10-12T14:00:00-04:00",
      };
      let entry = await call("/entries", "POST", base, 201);
      assert.equal(entry.notes, base.notes);
      assert.deepEqual(entry.tagIds, [tag.id]);
      const updated = await call("/entries/" + entry.id, "PATCH", {
        ...entry,
        notes: "Revised notes",
        revision: entry.revision,
      });
      await call(
        "/entries/" + entry.id,
        "PATCH",
        { ...entry, notes: "stale", revision: entry.revision },
        409,
      );
      const from = encodeURIComponent("2026-10-12T00:00:00-04:00"),
        to = encodeURIComponent("2026-10-14T00:00:00-04:00");
      let es = await call(`/entries?from=${from}&to=${to}`);
      assert.equal(
        es.find((e: any) => e.id === entry.id).notes,
        "Revised notes",
      );
      await call(
        "/entries",
        "POST",
        { ...base, kind: "planned", endTime: null },
        400,
      );
      const timerId = crypto.randomUUID();
      const timers = await Promise.all([
        call("/timer/start", "POST", { ...base, id: timerId }),
        call("/timer/start", "POST", { ...base, id: crypto.randomUUID() }),
      ]);
      const timer = await call("/timer");
      assert.ok(timers.some((t) => t.id === timer.entry.id));
      const count = await pool.query(
        "SELECT count(*)::int n FROM time_entries WHERE kind='logged' AND end_time IS NULL AND deleted_at IS NULL",
      );
      assert.equal(count.rows[0].n, 1);
      await call("/timer/start", "POST", { ...base, id: timerId });
      assert.equal((await call("/timer")).entry.id, timer.entry.id); // retry cannot switch back to an old completed timer
      const older = timers.find((t) => t.id !== timer.entry.id)!;
      await call("/timer/stop", "POST", { id: older.id });
      assert.equal((await call("/timer")).entry.id, timer.entry.id);
      await call("/timer/stop", "POST", { id: timer.entry.id });
      assert.equal((await call("/timer")).entry, null);
      await call("/timer/stop", "POST", { id: timer.entry.id });
      const removed = await call(
        `/entries/${entry.id}?revision=${updated.revision}`,
        "DELETE",
      );
      es = await call(`/entries?from=${from}&to=${to}`);
      assert.equal(
        es.some((e: any) => e.id === entry.id),
        false,
      );
      const restored = await call("/entries/" + entry.id + "/restore", "POST", {
        revision: removed.revision,
      });
      assert.equal(restored.notes, "Revised notes");
      assert.equal(restored.deletedAt, null);
      const backup = await call("/export");
      assert.ok(backup.entries.some((e: any) => e.id === entry.id));
      const bad = await app.request("/api/entries", {
        method: "POST",
        headers: {
          Origin: "https://example.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(base),
      });
      assert.equal(bad.status, 403);
    } finally {
      await pool.end();
    }
  },
);
