import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run, Task } from "@agent-devdesk/contracts";
import { Store } from "../src/storage/store.js";
import { executionEvidence } from "../src/workflow/review-evidence.js";

test("reused worker and tool IDs preserve each run's own receipts and read-only report", t => {
  const store = new Store(":memory:");
  t.after(() => store.db.close());
  const task: Task = { id: "task", title: "demo", goal: "demo", status: "verifying",
    createdAt: "start", updatedAt: "end", projectId: "project", revision: 2 };
  const first: Run = { id: "first", taskId: task.id, actor: "Worker", role: "worker", workerId: "a",
    startedAt: "start", endedAt: "end", status: "completed", revision: 2, config: store.roles().find(role => role.id === "worker")! };
  const second = { ...first, id: "second" };
  for (const [index, run] of [first, second].entries()) {
    const writePaths = index ? [] : ["page.html"];
    store.event(task.id, "worker.completed", "done", {
      runId: run.id, round: index + 1, writePaths, dependsOn: index ? ["b"] : [], evidence: run.id + "-report",
    });
    const detail = { id: "same-id", tool: index ? "read" : "edit" };
    store.event(task.id, "agent.tool_started", "start", { runId: run.id, detail: { ...detail, file: "page.html" } });
    store.event(task.id, "agent.tool_completed", "end", { runId: run.id, detail: { ...detail, success: true } });
  }
  const result = executionEvidence(task, [
    first, { ...first, revision: 1 }, { ...first, questionOnly: true }, { ...first, taskId: "other" }, second,
  ], store.events(task.id));
  assert.deepEqual(result.map(item => item.round), [1, 2]);
  assert.equal(result[0].operations[0].file, "page.html");
  assert.equal(result[0].operations[0].success, true);
  assert.equal(result[0].readOnlyReport, undefined);
  assert.deepEqual(result[1].operations, []);
  assert.deepEqual(result[1].dependsOn, ["b"]);
  assert.equal(result[1].readOnlyReport, "second-report");
});
