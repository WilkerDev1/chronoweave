import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { z } from "zod";
import { DateTime } from "luxon";
import { and, asc, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { db, pool } from "./db/client.js";
import {
  clients,
  projects,
  tasks,
  tags,
  timeEntries,
  timeEntryTags,
  settings,
  attachments,
} from "./db/schema.js";
import { entryInput } from "../shared/contracts.js";
import { defaultSettings } from "../shared/settings.js";
import type { Entry } from "../shared/contracts.js";
import { clippedMs } from "../shared/time.js";
import { randomUUID } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import {
  mountAttachmentRoutes,
  attachmentMetadata,
  attachmentColumns,
} from "./routes/attachments.js";
import { EventEmitter } from "node:events";
export const changes = new EventEmitter();
changes.setMaxListeners(100);
export const app = new Hono();
class Failure extends Error {
  constructor(
    public status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}
const uuid = z.uuid(),
  name = z.string().trim().min(1).max(300);
const catalogSchemas = {
  clients: z.object({ name, archived: z.boolean().optional() }),
  projects: z.object({
    name,
    clientId: uuid.nullable().optional(),
    color: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    billable: z.boolean().optional(),
  }),
  tasks: z.object({
    name,
    projectId: uuid,
    completed: z.boolean().optional(),
    archived: z.boolean().optional(),
  }),
  tags: z.object({ name, archived: z.boolean().optional() }),
};
app.use("/api/*", async (c, next) => {
  const origin = c.req.header("Origin");
  if (origin && !/^http:\/\/(127\.0\.0\.1|localhost):(4311|5173)$/.test(origin))
    return c.json(
      { error: "Only the local application can access this API." },
      403,
    );
  c.header("Cache-Control", "no-store");
  await next();
});
app.onError((err, c) => {
  if (err instanceof HTTPException)
    return c.json({ error: err.message }, err.status);
  if (err instanceof z.ZodError)
    return c.json(
      {
        error: err.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      },
      400,
    );
  if (err instanceof Failure) return c.json({ error: err.message }, err.status);
  const code =
    (err as { code?: string; cause?: { code?: string } }).code ??
    (err as { cause?: { code?: string } }).cause?.code;
  if (code === "23505")
    return c.json(
      {
        error:
          "This name already exists, or a timer is already running. Refresh and retry.",
      },
      409,
    );
  if (code === "23503" || code === "23514")
    return c.json(
      {
        error:
          "Invalid relationship or time interval. A task must belong to the selected project.",
      },
      400,
    );
  console.error(err);
  return c.json(
    {
      error:
        "Could not save to local PostgreSQL. Your draft is preserved; retry when the database is available.",
    },
    503,
  );
});
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function notify(tx: Tx) {
  await tx.execute(
    sql`select pg_notify('tracker_changes', ${JSON.stringify({ id: randomUUID(), at: Date.now() })})`,
  );
}
function serializeEntry(
  e: typeof timeEntries.$inferSelect & {
    tags: { tagId: string }[];
    attachments?: Omit<typeof attachments.$inferSelect, "data">[];
  },
) {
  return {
    ...e,
    tags: undefined,
    tagIds: e.tags.map((t) => t.tagId),
    attachments:
      e.attachments?.filter((a) => !a.deletedAt).map(attachmentMetadata) ?? [],
    startTime: new Date(e.startTime).toISOString(),
    endTime: e.endTime ? new Date(e.endTime).toISOString() : null,
    deletedAt: e.deletedAt ? new Date(e.deletedAt).toISOString() : null,
    createdAt: new Date(e.createdAt).toISOString(),
    updatedAt: new Date(e.updatedAt).toISOString(),
  };
}
async function entryById(id: string) {
  const e = await db.query.timeEntries.findFirst({
    where: eq(timeEntries.id, id),
    with: { tags: true, attachments: { columns: { data: false } } },
  });
  if (!e) throw new Failure(404, "Time entry not found.");
  return serializeEntry(e);
}
async function validateCatalog(
  tx: Tx,
  e: { projectId: string | null; taskId: string | null; tagIds: string[] },
  editing = false,
) {
  if (e.projectId) {
    const [p] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, e.projectId));
    if (!p || (!editing && p.archived))
      throw new Failure(400, "Choose an active project.");
  }
  if (e.taskId) {
    const [t] = await tx.select().from(tasks).where(eq(tasks.id, e.taskId));
    if (
      !t ||
      t.projectId !== e.projectId ||
      (!editing && (t.archived || t.completed))
    )
      throw new Failure(400, "Choose a task in this project.");
  }
  for (const id of new Set(e.tagIds)) {
    const [tag] = await tx.select().from(tags).where(eq(tags.id, id));
    if (!tag || (!editing && tag.archived))
      throw new Failure(400, "Choose an active tag.");
  }
}
async function replaceTags(tx: Tx, id: string, ids: string[]) {
  await tx.delete(timeEntryTags).where(eq(timeEntryTags.timeEntryId, id));
  if (ids.length)
    await tx
      .insert(timeEntryTags)
      .values([...new Set(ids)].map((tagId) => ({ timeEntryId: id, tagId })));
}
app.get("/api/health", async (c) => {
  await pool.query("select 1");
  return c.json({ ok: true, storage: "postgresql" });
});
app.get("/api/catalog", async (c) =>
  c.json({
    clients: await db.select().from(clients).orderBy(asc(clients.name)),
    projects: await db.select().from(projects).orderBy(asc(projects.name)),
    tasks: await db.select().from(tasks).orderBy(asc(tasks.name)),
    tags: await db.select().from(tags).orderBy(asc(tags.name)),
  }),
);
for (const kind of ["clients", "projects", "tasks", "tags"] as const) {
  const table = { clients, projects, tasks, tags }[kind];
  app.post(`/api/${kind}`, async (c) => {
    const data = catalogSchemas[kind].parse(await c.req.json());
    const result = await db.transaction(async (tx) => {
      if (kind === "tasks") {
        const [p] = await tx
          .select()
          .from(projects)
          .where(eq(projects.id, catalogSchemas.tasks.parse(data).projectId));
        if (!p || p.archived)
          throw new Failure(400, "Choose an active project.");
      }
      const [r] = await tx
        .insert(table)
        .values(data as typeof table.$inferInsert)
        .returning();
      await notify(tx);
      return r;
    });
    return c.json(result, 201);
  });
  app.patch(`/api/${kind}/:id`, async (c) => {
    const id = uuid.parse(c.req.param("id")),
      data = catalogSchemas[kind].partial().parse(await c.req.json());
    const result = await db.transaction(async (tx) => {
      // Reparenting a task with history would corrupt entry attribution; composite FK also protects it.
      const [r] = await tx
        .update(table)
        .set({ ...data, updatedAt: new Date().toISOString() })
        .where(eq(table.id, id))
        .returning();
      if (!r) throw new Failure(404, "Item not found.");
      await notify(tx);
      return r;
    });
    return c.json(result);
  });
}
const settingsSchema = z.object({
  workspaceName: z.string().trim().min(1).max(100).default("My workspace"),
  defaultPage: z.enum(["timer", "reports", "projects"]).default("timer"),
  timeFormat: z.enum(["12h", "24h"]).default("12h"),
  dateFormat: z
    .enum(["MM/dd/yyyy", "dd/MM/yyyy", "yyyy-MM-dd"])
    .default("MM/dd/yyyy"),
  durationFormat: z.enum(["classic", "clock", "decimal"]).default("classic"),
  keyboardShortcuts: z.boolean().default(true),
  plannedProjectColor: z.boolean().default(true),
  longTimerHours: z.number().min(0).max(168).default(8),
  timezone: z
    .string()
    .refine(
      (v) => DateTime.now().setZone(v).isValid,
      "Choose a valid IANA timezone.",
    ),
  days: z.union([z.literal(5), z.literal(7)]),
  zoom: z.number().min(30).max(120),
  view: z.enum(["calendar", "split", "list", "timesheet"]),
  weekStart: z.number().int().min(1).max(7),
});
app.get("/api/settings", async (c) => {
  const [r] = await db.select().from(settings);
  return c.json({ ...defaultSettings, ...r?.value });
});
app.put("/api/settings", async (c) => {
  const value = settingsSchema.parse(await c.req.json());
  await db.transaction(async (tx) => {
    await tx
      .insert(settings)
      .values({ id: 1, value })
      .onConflictDoUpdate({
        target: settings.id,
        set: { value, updatedAt: new Date().toISOString() },
      });
    await notify(tx);
  });
  return c.json(value);
});
app.get("/api/descriptions", async (c) => {
  const q = (c.req.query("q") ?? "").slice(0, 200);
  const rows = await db
    .selectDistinct({
      description: timeEntries.description,
      projectId: timeEntries.projectId,
      taskId: timeEntries.taskId,
    })
    .from(timeEntries)
    .where(
      and(
        isNull(timeEntries.deletedAt),
        sql`${timeEntries.description} <> ''`,
        sql`strpos(lower(${timeEntries.description}), lower(${q})) > 0`,
      ),
    )
    .limit(20);
  return c.json(rows);
});
app.get("/api/entries", async (c) => {
  const from = z.iso.datetime({ offset: true }).parse(c.req.query("from")),
    to = z.iso.datetime({ offset: true }).parse(c.req.query("to"));
  if (
    Date.parse(to) <= Date.parse(from) ||
    Date.parse(to) - Date.parse(from) > 400 * 86400000
  )
    throw new Failure(400, "Choose a time range of up to 400 days.");
  const entries = await db.query.timeEntries.findMany({
    where: and(
      isNull(timeEntries.deletedAt),
      lt(timeEntries.startTime, to),
      or(isNull(timeEntries.endTime), gt(timeEntries.endTime, from)),
    ),
    orderBy: [asc(timeEntries.startTime)],
    with: { tags: true, attachments: { columns: { data: false } } },
  });
  return c.json(entries.map(serializeEntry));
});
app.get("/api/entries/:id", async (c) => {
  const e = await entryById(uuid.parse(c.req.param("id")));
  if (e.deletedAt) throw new Failure(404, "Time entry not found.");
  return c.json(e);
});
app.get("/api/trash", async (c) => {
  const rows = await db.query.timeEntries.findMany({
    where: sql`${timeEntries.deletedAt} IS NOT NULL`,
    orderBy: [desc(timeEntries.deletedAt)],
    with: { tags: true, attachments: { columns: { data: false } } },
  });
  return c.json(rows.map(serializeEntry));
});
app.get("/api/projects/:id/journal", async (c) => {
  const projectId = uuid.parse(c.req.param("id"));
  const rows = await db.query.timeEntries.findMany({
    where: and(
      eq(timeEntries.projectId, projectId),
      isNull(timeEntries.deletedAt),
    ),
    orderBy: [desc(timeEntries.startTime)],
    with: { tags: true, attachments: { columns: { data: false } } },
  });
  return c.json(rows.map(serializeEntry));
});
app.post("/api/entries", async (c) => {
  const raw = await c.req.json(),
    e = entryInput.parse(raw),
    id = raw.id ? uuid.parse(raw.id) : randomUUID();
  if (e.kind === "logged" && !e.endTime)
    throw new Failure(400, "Use Start timer for running entries.");
  await db.transaction(async (tx) => {
    await validateCatalog(tx, e);
    const { tagIds, ...data } = e;
    await tx.insert(timeEntries).values({ ...data, id });
    await replaceTags(tx, id, tagIds);
    await notify(tx);
  });
  return c.json(await entryById(id), 201);
});
app.patch("/api/entries/:id", async (c) => {
  const id = uuid.parse(c.req.param("id")),
    raw = await c.req.json(),
    revision = z.number().int().positive().parse(raw.revision),
    e = entryInput.parse(raw);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(872193)`);
    await validateCatalog(tx, e, true);
    const [old] = await tx
      .select()
      .from(timeEntries)
      .where(and(eq(timeEntries.id, id), isNull(timeEntries.deletedAt)));
    if (!old) throw new Failure(404, "This entry was deleted.");
    if (old.endTime && !e.endTime)
      throw new Failure(400, "Use Start timer to resume a completed entry.");
    if (!e.endTime && Date.parse(e.startTime) > Date.now())
      throw new Failure(400, "A running timer cannot start in the future.");
    const { tagIds, ...data } = e;
    const [r] = await tx
      .update(timeEntries)
      .set({
        ...data,
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(timeEntries.id, id), eq(timeEntries.revision, revision)))
      .returning();
    if (!r)
      throw new Failure(
        409,
        "This entry changed in another tab. Reopen it to load the latest version.",
      );
    await replaceTags(tx, id, tagIds);
    await notify(tx);
  });
  return c.json(await entryById(id));
});
app.delete("/api/entries/:id", async (c) => {
  const id = uuid.parse(c.req.param("id")),
    revision = z.coerce
      .number()
      .int()
      .positive()
      .parse(c.req.query("revision"));
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(872193)`);
    const [r] = await tx
      .update(timeEntries)
      .set({
        deletedAt: new Date().toISOString(),
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(timeEntries.id, id),
          eq(timeEntries.revision, revision),
          isNull(timeEntries.deletedAt),
        ),
      )
      .returning();
    if (!r) throw new Failure(409, "Entry changed or was already deleted.");
    await notify(tx);
  });
  return c.json(await entryById(id));
});
app.post("/api/entries/:id/restore", async (c) => {
  const id = uuid.parse(c.req.param("id")),
    { revision } = z
      .object({ revision: z.number().int().positive() })
      .parse(await c.req.json());
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(872193)`);
    const [old] = await tx
      .select()
      .from(timeEntries)
      .where(eq(timeEntries.id, id));
    if (!old || old.revision !== revision || !old.deletedAt)
      throw new Failure(
        409,
        "This entry cannot be restored from this version.",
      );
    const [r] = await tx
      .update(timeEntries)
      .set({
        deletedAt: null,
        endTime:
          old.endTime ??
          new Date(
            Math.max(Date.now(), Date.parse(old.startTime) + 1000),
          ).toISOString(),
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(timeEntries.id, id))
      .returning();
    await notify(tx);
    return r;
  });
  return c.json(await entryById(id));
});
app.get("/api/timer", async (c) => {
  const [entry] = await db
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.kind, "logged"),
        isNull(timeEntries.endTime),
        isNull(timeEntries.deletedAt),
      ),
    );
  return c.json({
    entry: entry ? await entryById(entry.id) : null,
    serverTime: new Date().toISOString(),
  });
});
app.post("/api/timer/start", async (c) => {
  const raw = await c.req.json(),
    id = uuid.parse(raw.id),
    e = entryInput.parse({
      ...raw,
      kind: "logged",
      startTime: new Date().toISOString(),
      endTime: null,
    });
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(872193)`);
    const [prior] = await tx
      .select()
      .from(timeEntries)
      .where(eq(timeEntries.id, id));
    if (prior) return; // repeated request is idempotent
    await validateCatalog(tx, e);
    await tx
      .update(timeEntries)
      .set({
        endTime: sql`greatest(clock_timestamp(), start_time + interval '1 millisecond')`,
        revision: sql`${timeEntries.revision}+1`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(timeEntries.kind, "logged"),
          isNull(timeEntries.endTime),
          isNull(timeEntries.deletedAt),
        ),
      );
    const { tagIds, ...data } = e;
    await tx
      .insert(timeEntries)
      .values({ ...data, id, startTime: sql`clock_timestamp()` });
    await replaceTags(tx, id, tagIds);
    await notify(tx);
  });
  return c.json(await entryById(id));
});
app.post("/api/timer/stop", async (c) => {
  const { id } = z.object({ id: uuid }).parse(await c.req.json());
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(872193)`);
    await tx
      .update(timeEntries)
      .set({
        endTime: sql`greatest(clock_timestamp(), start_time + interval '1 millisecond')`,
        revision: sql`${timeEntries.revision}+1`,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(timeEntries.id, id),
          isNull(timeEntries.endTime),
          isNull(timeEntries.deletedAt),
        ),
      );
    await notify(tx);
  });
  return c.json(await entryById(id));
});
app.get("/api/events", (c) =>
  streamSSE(c, async (stream) => {
    let alive = true;
    const send = () => {
      if (alive)
        void stream
          .writeSSE({
            event: "change",
            data: JSON.stringify({ at: Date.now() }),
          })
          .catch(() => {
            alive = false;
          });
    };
    changes.on("change", send);
    stream.onAbort(() => {
      alive = false;
      changes.off("change", send);
    });
    try {
      await stream.writeSSE({
        event: "ready",
        data: JSON.stringify({ at: Date.now() }),
      });
      while (alive) {
        await stream.sleep(15000);
        if (alive) await stream.writeSSE({ event: "heartbeat", data: "{}" });
      }
    } finally {
      changes.off("change", send);
    }
  }),
);
app.get("/api/export", async (c) => {
  const entries = await db.query.timeEntries.findMany({
    with: { tags: true, attachments: { columns: { data: false } } },
  });
  return c.json({
    format: "local-tracker-backup-v1",
    exportedAt: new Date().toISOString(),
    clients: await db.select().from(clients),
    projects: await db.select().from(projects),
    tasks: await db.select().from(tasks),
    tags: await db.select().from(tags),
    entries: entries.map(serializeEntry),
    settings: (await db.select().from(settings))[0]?.value ?? defaultSettings,
  });
});
mountAttachmentRoutes(app, notify);
app.get("/api/backup", async (c) => {
  const rows = await db.query.timeEntries.findMany({
    with: { tags: true, attachments: { columns: { data: false } } },
  });
  const files = await db.select().from(attachments);
  return c.json({
    format: "local-tracker-backup-v2",
    exportedAt: new Date().toISOString(),
    clients: await db.select().from(clients),
    projects: await db.select().from(projects),
    tasks: await db.select().from(tasks),
    tags: await db.select().from(tags),
    entries: rows.map(serializeEntry),
    attachments: files.map((a) => ({
      ...attachmentMetadata(a),
      dataBase64: a.data.toString("base64"),
    })),
    settings: {
      ...defaultSettings,
      ...(await db.select().from(settings))[0]?.value,
    },
  });
});
app.get("*", serveStatic({ root: "./dist" }));
app.get("*", serveStatic({ path: "./dist/index.html" }));
