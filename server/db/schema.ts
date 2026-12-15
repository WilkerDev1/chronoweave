import { sql, relations } from "drizzle-orm";
import {
  pgTable,
  pgEnum,
  uuid,
  text,
  varchar,
  boolean,
  timestamp,
  integer,
  index,
  uniqueIndex,
  unique,
  check,
  foreignKey,
  primaryKey,
  jsonb,
  customType,
} from "drizzle-orm/pg-core";
const id = () => uuid("id").primaryKey().defaultRandom();
const created = () =>
  timestamp("created_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow();
const updated = () =>
  timestamp("updated_at", { withTimezone: true, mode: "string" })
    .notNull()
    .defaultNow();
export const entryKind = pgEnum("entry_kind", ["logged", "planned"]);
export const clients = pgTable(
  "clients",
  {
    id: id(),
    name: text("name").notNull(),
    archived: boolean("archived").notNull().default(false),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    check("clients_name", sql`length(trim(${t.name})) > 0`),
    uniqueIndex("clients_name_unique").on(sql`lower(${t.name})`),
  ],
);
export const projects = pgTable(
  "projects",
  {
    id: id(),
    clientId: uuid("client_id").references(() => clients.id, {
      onDelete: "restrict",
    }),
    name: text("name").notNull(),
    color: varchar("color", { length: 7 }).notNull().default("#C482BD"),
    pinned: boolean("pinned").notNull().default(false),
    archived: boolean("archived").notNull().default(false),
    billable: boolean("billable").notNull().default(false),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    check("projects_name", sql`length(trim(${t.name})) > 0`),
    check("projects_color", sql`${t.color} ~ '^#[0-9A-Fa-f]{6}$'`),
    index("projects_client_idx").on(t.clientId),
  ],
);
export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    completed: boolean("completed").notNull().default(false),
    archived: boolean("archived").notNull().default(false),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    check("tasks_name", sql`length(trim(${t.name})) > 0`),
    unique("tasks_id_project_unique").on(t.id, t.projectId),
    index("tasks_project_idx").on(t.projectId),
  ],
);
export const tags = pgTable(
  "tags",
  {
    id: id(),
    name: text("name").notNull(),
    archived: boolean("archived").notNull().default(false),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    check("tags_name", sql`length(trim(${t.name})) > 0`),
    uniqueIndex("tags_name_unique").on(sql`lower(${t.name})`),
  ],
);
export const timeEntries = pgTable(
  "time_entries",
  {
    id: id(),
    description: text("description").notNull().default(""),
    notes: text("notes").notNull().default(""),
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    taskId: uuid("task_id"),
    kind: entryKind("kind").notNull().default("logged"),
    billable: boolean("billable").notNull().default(false),
    startTime: timestamp("start_time", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
    endTime: timestamp("end_time", { withTimezone: true, mode: "string" }),
    revision: integer("revision").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "string" }),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    foreignKey({
      name: "time_entries_task_project_fk",
      columns: [t.taskId, t.projectId],
      foreignColumns: [tasks.id, tasks.projectId],
    }).onDelete("restrict"),
    check(
      "time_entries_task_requires_project",
      sql`${t.taskId} IS NULL OR ${t.projectId} IS NOT NULL`,
    ),
    check(
      "time_entries_positive_range",
      sql`${t.endTime} IS NULL OR ${t.endTime} > ${t.startTime}`,
    ),
    check(
      "time_entries_planned_closed",
      sql`${t.kind} <> 'planned' OR ${t.endTime} IS NOT NULL`,
    ),
    check("time_entries_revision", sql`${t.revision} > 0`),
    uniqueIndex("time_entries_one_active")
      .on(sql`(true)`)
      .where(
        sql`${t.kind} = 'logged' AND ${t.endTime} IS NULL AND ${t.deletedAt} IS NULL`,
      ),
    index("time_entries_start_idx").on(t.startTime),
    index("time_entries_end_idx").on(t.endTime),
    index("time_entries_project_start_idx").on(t.projectId, t.startTime),
    index("time_entries_task_idx").on(t.taskId),
  ],
);
export const timeEntryTags = pgTable(
  "time_entry_tags",
  {
    timeEntryId: uuid("time_entry_id")
      .notNull()
      .references(() => timeEntries.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "restrict" }),
  },
  (t) => [
    primaryKey({ columns: [t.timeEntryId, t.tagId] }),
    index("time_entry_tags_tag_idx").on(t.tagId),
  ],
);
const binary = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});
export const attachments = pgTable(
  "attachments",
  {
    id: id(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => timeEntries.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    data: binary("data").notNull(),
    createdAt: created(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    index("attachments_entry_idx").on(t.entryId),
    check(
      "attachments_size",
      sql`${t.size} > 0 AND ${t.size} <= 26214400 AND octet_length(${t.data}) = ${t.size}`,
    ),
    check(
      "attachments_name",
      sql`length(trim(${t.name})) > 0 AND length(${t.name}) <= 240`,
    ),
    check("attachments_sha256", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
);
export const clientRelations = relations(clients, ({ many }) => ({
  projects: many(projects),
}));
export const projectRelations = relations(projects, ({ one, many }) => ({
  client: one(clients, {
    fields: [projects.clientId],
    references: [clients.id],
  }),
  tasks: many(tasks),
  entries: many(timeEntries),
}));
export const taskRelations = relations(tasks, ({ one, many }) => ({
  project: one(projects, {
    fields: [tasks.projectId],
    references: [projects.id],
  }),
  entries: many(timeEntries),
}));
export const entryRelations = relations(timeEntries, ({ one, many }) => ({
  project: one(projects, {
    fields: [timeEntries.projectId],
    references: [projects.id],
  }),
  task: one(tasks, {
    fields: [timeEntries.taskId, timeEntries.projectId],
    references: [tasks.id, tasks.projectId],
  }),
  tags: many(timeEntryTags),
  attachments: many(attachments),
}));
export const tagRelations = relations(tags, ({ many }) => ({
  entries: many(timeEntryTags),
}));
export const entryTagRelations = relations(timeEntryTags, ({ one }) => ({
  entry: one(timeEntries, {
    fields: [timeEntryTags.timeEntryId],
    references: [timeEntries.id],
  }),
  tag: one(tags, { fields: [timeEntryTags.tagId], references: [tags.id] }),
}));
export const attachmentRelations = relations(attachments, ({ one }) => ({
  entry: one(timeEntries, {
    fields: [attachments.entryId],
    references: [timeEntries.id],
  }),
}));
export type TimeEntry = typeof timeEntries.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type Task = typeof tasks.$inferSelect;

export const settings = pgTable(
  "settings",
  {
    id: integer("id").primaryKey().default(1),
    value: jsonb("value")
      .$type<{
        timezone: string;
        days: number;
        zoom: number;
        view: string;
        weekStart: number;
      }>()
      .notNull(),
    updatedAt: updated(),
  },
  (t) => [check("settings_singleton", sql`${t.id} = 1`)],
);
