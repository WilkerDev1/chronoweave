import type { EntryInput } from "../../shared/contracts";
export const blankInput = (): EntryInput => ({
  description: "",
  notes: "",
  projectId: null,
  taskId: null,
  tagIds: [],
  kind: "logged",
  billable: false,
  startTime: new Date().toISOString(),
  endTime: null,
});
