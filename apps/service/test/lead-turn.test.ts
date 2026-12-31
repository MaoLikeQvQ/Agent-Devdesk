import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/storage/store.js";
import { LeadTurn } from "../src/workflow/lead-turn.js";

test("scope keeps worker identities and retrieves long instructions and evidence only on demand", async t => {
  const store = new Store(":memory:");
  t.after(() => store.db.close());
  const project = store.saveProject({ id: "project", name: "test", path: process.cwd(), branch: "main" });
  const task = store.saveTask({ id: "task", title: "test", goal: "test", projectId: project.id, revision: 1,
    status: "implementing", createdAt: "", updatedAt: "", workspaceMode: "shared" });
  store.saveProposal(task.id, { revision: 1, files: [], approvedAt: "ok" });
  const worker = { title: "service", goal: "test", writePaths: ["src"], dependsOn: [], status: "completed" as const };
  store.update(task.id, { team: { round: 1, workers: [
    { ...worker, id: "prior", assignmentId: "prior-id", evidence: "verified" },
  ] } });
  const workers = Array.from({ length: 3 }, (_, i) => ({
    ...worker, id: "job" + i, assignmentId: "assignment" + i,
    assignment: "a".repeat(8000), evidence: "e".repeat(3000),
    acceptanceCriteria: ["verify"], expectedArtifacts: ["output"],
  }));
  const team = { round: 2, workers };
  store.update(task.id, { team });
  const signal = new AbortController().signal;
  const lead = new LeadTurn(store, task, signal, async t => t, text => text,
    { data: process.cwd(), prepare: async t => t, verify: async t => t });
  const scope = await lead.readScope();
  assert.match(scope.workerDetails ?? "", /read_worker_detail/);
  assert.equal(scope.team?.workers[0].assignmentId, workers[0].assignmentId);
  assert.deepEqual(scope.team?.workers[0].writePaths, worker.writePaths);
  assert.equal(scope.completedWorkers.find(item => item.id === "prior")?.evidence, "verified");
  const { workerDetails, ...rest } = scope;
  const previous = { ...rest, team, completedWorkers: store.completedWorkers(task).map(({ id, title, runId, evidence, writePaths }) => ({
    id, title, runId, writePaths, evidence: evidence?.slice(0, 1500),
  })) };
  const before = Buffer.byteLength(JSON.stringify(previous));
  const after = Buffer.byteLength(JSON.stringify(scope));
  t.diagnostic(`read_scope JSON bytes ${before} -> ${after}`);
  assert.ok(after < before / 2);
  const detail = lead.tools().find(tool => tool.name === "read_worker_detail")!;
  const read = (id: string, assignmentId: string) => detail.execute("test", { id, assignmentId }, signal, undefined, {} as never);
  const result = await read("job0", "assignment0");
  assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), workers[0]);
  await assert.rejects(read("job0", "other"), { code: "WORKER_CHANGED" });
  assert.match(JSON.stringify((await read("prior", "prior-id")).content), /verified/);
  const verify = new LeadTurn(store, { ...task, resumeAt: "verify" }, signal, async t => t, text => text,
    { data: process.cwd(), prepare: async t => t, verify: async t => t });
  assert.equal(verify.tools(true).some(tool => tool.name === "read_worker_detail"), false);
  assert.equal((await verify.readScope()).team?.workers[0].assignment, workers[0].assignment);
  store.update(task.id, { revision: 2 });
  await assert.rejects(read("job0", "assignment0"), { code: "SCOPE_CHANGED" });
});
