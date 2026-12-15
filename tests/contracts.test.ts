import { test } from "node:test";
import assert from "node:assert/strict";
import { entryInput } from "../shared/contracts.js";
const base = {
  startTime: "2026-10-12T13:00:00-04:00",
  endTime: "2026-10-12T14:00:00-04:00",
};
test("planned entries must end, reversed ranges fail, and tasks need a project", () => {
  assert.equal(
    entryInput.safeParse({ ...base, kind: "planned" }).success,
    true,
  );
  assert.equal(
    entryInput.safeParse({ ...base, endTime: null, kind: "planned" }).success,
    false,
  );
  assert.equal(
    entryInput.safeParse({ ...base, endTime: base.startTime }).success,
    false,
  );
  assert.equal(
    entryInput.safeParse({
      ...base,
      taskId: "00000000-0000-4000-8000-000000000001",
    }).success,
    false,
  );
  assert.equal(entryInput.safeParse({ ...base, endTime: null }).success, true);
});
