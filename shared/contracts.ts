import { z } from "zod";
import type { Attachment } from "./attachments";
export const entryInput = z
  .object({
    description: z.string().max(10000).default(""),
    notes: z.string().max(100000).default(""),
    projectId: z.uuid().nullable().default(null),
    taskId: z.uuid().nullable().default(null),
    tagIds: z.array(z.uuid()).max(100).default([]),
    kind: z.enum(["logged", "planned"]).default("logged"),
    billable: z.boolean().default(false),
    startTime: z.iso.datetime({ offset: true }),
    endTime: z.iso.datetime({ offset: true }).nullable(),
  })
  .superRefine((v, ctx) => {
    if (v.taskId && !v.projectId)
      ctx.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "A task requires its project.",
      });
    if (v.kind === "planned" && !v.endTime)
      ctx.addIssue({
        code: "custom",
        path: ["endTime"],
        message: "Planned time requires an end.",
      });
    if (v.endTime && Date.parse(v.endTime) <= Date.parse(v.startTime))
      ctx.addIssue({
        code: "custom",
        path: ["endTime"],
        message: "End must be after start.",
      });
  });
export type EntryInput = z.infer<typeof entryInput>;
export type ChangeEvent = {
  id: string;
  entity: "timeEntry" | "project" | "task" | "tag" | "client";
  entityId: string;
  revision: number;
  action: "created" | "updated" | "deleted";
};

export type Catalog = {
  clients: Client[];
  projects: Project[];
  tasks: Task[];
  tags: Tag[];
};
export type Client = { id: string; name: string; archived: boolean };
export type Project = {
  id: string;
  name: string;
  clientId: string | null;
  color: string;
  pinned: boolean;
  archived: boolean;
  billable: boolean;
};
export type Task = {
  id: string;
  name: string;
  projectId: string;
  completed: boolean;
  archived: boolean;
};
export type Tag = { id: string; name: string; archived: boolean };
export type Entry = EntryInput & {
  id: string;
  revision: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  attachments?: Attachment[];
};
export type Settings = {
  workspaceName: string;
  defaultPage: "timer" | "reports" | "projects";
  timeFormat: "12h" | "24h";
  dateFormat: "MM/dd/yyyy" | "dd/MM/yyyy" | "yyyy-MM-dd";
  durationFormat: "classic" | "clock" | "decimal";
  keyboardShortcuts: boolean;
  plannedProjectColor: boolean;
  longTimerHours: number;
  timezone: string;
  days: number;
  zoom: number;
  view: "calendar" | "split" | "list" | "timesheet";
  weekStart: number;
};
