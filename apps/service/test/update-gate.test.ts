import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { listenForUpdates, UpdateGate } from "../src/update-gate.js";
import { Workflow } from "../src/workflow/workflow.js";
import { CheckStore } from "../src/workspace/check-store.js";

test("freeze owns admission until resume or expiry; stop rechecks and fails open for work, not installation", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const gate = new UpdateGate(500);
  let state: "idle" | "busy" | "unknown" = "idle";
  gate.bind(app, () => {
    assert.equal(gate.frozen, true);
    if (state === "unknown") throw new Error("unavailable");
    return state === "busy";
  });
  assert.equal(gate.control("freeze", "early"), "unknown");
  await app.ready();
  assert.equal(gate.control("stop", "one"), "unknown");
  assert.equal(gate.control("freeze", "one"), "idle");
  assert.equal(gate.control("stop", "other"), "unknown");
  assert.equal(gate.control("resume", "other"), "unknown");
  assert.throws(() => gate.enter(), { code: "UPDATE_PENDING" });
  state = "busy";
  assert.equal(gate.control("stop", "one"), "busy");
  assert.equal(gate.frozen, false);
  state = "unknown";
  assert.equal(gate.control("freeze", "two"), "unknown");
  assert.equal(gate.frozen, false);
  state = "idle";
  assert.equal(gate.control("freeze", "changing"), "idle");
  state = "unknown";
  assert.equal(gate.control("stop", "changing"), "unknown");
  assert.equal(gate.frozen, false);
  state = "idle";
  assert.equal(gate.control("freeze", "three"), "idle");
  await delay(550);
  assert.equal(gate.frozen, false);
  assert.equal(gate.control("stop", "three"), "unknown");
  assert.equal(gate.control("freeze", "four"), "idle");
  assert.equal(gate.control("stop", "four"), "stopping");
  assert.equal(gate.control("resume", "four"), "unknown");
  assert.equal(gate.frozen, true);
});

test("pipe handles split and coalesced lines; losing the parent stops the service once", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const gate = new UpdateGate();
  gate.bind(app, () => false);
  await app.ready();
  const input = new PassThrough(), output = new PassThrough();
  let stops = 0;
  listenForUpdates(gate, input, output, () => { stops++; });
  input.write('invalid\n{"update":"stop"}\n{"update":"free');
  input.write('ze","id":"one"}\r\n{"update":"resume","id":"one"}\n{"update":"freeze","id":"two"}\n');
  assert.deepEqual(output.read().toString().trim().split("\n").map((s: string) => JSON.parse(s)), [
    { update: "one", status: "idle" }, { update: "one", status: "resumed" }, { update: "two", status: "idle" },
  ]);
  assert.equal(stops, 0);
  input.end();
  await delay(0);
  assert.equal(stops, 1);
  assert.equal(gate.control("stop", "two"), "unknown");
});

async function workspace(t: TestContext, agent?: typeof import("../src/agent/agent.js").runAgent) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-update-")));
  const data = join(root, "data"), path = join(root, "project");
  mkdirSync(data);
  mkdirSync(path);
  const store = new Store(join(data, "data.sqlite"));
  const gate = new UpdateGate();
  const workflow = new Workflow(store, data, agent && { agent, browser: async () => { throw new Error(); } }, gate);
  const app = createApi(workflow);
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const project = store.saveProject({ id: randomUUID(), path, name: "普通目录", branch: "" });
  return { store, workflow, gate, app, project };
}

test("a request admitted before its first await wins; freeze first rejects workspace and nested engine handlers", async t => {
  const { app, gate } = await workspace(t);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  app.post("/preparing", async () => { started.resolve(); await release.promise; return { ok: true }; });
  const pending = app.inject({ method: "POST", url: "/preparing" }).then(response => response.statusCode);
  await started.promise;
  const status = gate.control("freeze", "race");
  release.resolve();
  assert.equal(await pending, 200);
  assert.equal(status, "busy");
  assert.equal(gate.control("freeze", "confirmed"), "idle");
  const post = (url: string) => app.inject({ method: "POST", url, payload: {} });
  for (const url of ["/api/sessions", "/api/v2/projects", `/api/sessions/${randomUUID()}/queued`]) {
    const response = await post(url);
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(response.json().code, "UPDATE_PENDING");
  }
  assert.equal((await app.inject("/api/health")).statusCode, 200);
  assert.equal((await app.inject("/api/snapshot")).statusCode, 200);
  assert.equal(gate.control("resume", "confirmed"), "resumed");
  assert.equal((await post("/api/sessions")).statusCode, 200);
  assert.equal((await post("/api/update/stop")).statusCode, 404);
});

test("ordinary Main, automatic queued hand-off, verification and local commands all prevent an update", { timeout: 15_000 }, async t => {
  const first = Promise.withResolvers<string>(), second = Promise.withResolvers<string>();
  const next = Promise.withResolvers<void>();
  let calls = 0;
  const { app, workflow, gate, store, project } = await workspace(t, async () => {
    if (++calls === 1) return first.promise;
    next.resolve();
    return second.promise;
  });
  await app.ready();
  store.setModel({ ...store.model(), modelId: "test", baseUrl: "http://127.0.0.1:9/v1" });
  const id = store.createSession(null).id;
  try {
    workflow.discussions.message(id, "第一条");
    workflow.discussions.queue(id, "第二条", []);
    assert.equal(gate.control("freeze", "first"), "busy");
    first.resolve("已收到");
    await next.promise;
    assert.equal(gate.control("freeze", "second"), "busy");
  } finally { first.resolve("完成"); second.resolve("完成"); }
  await delay(0);
  assert.equal(store.queued(id).length, 0);
  const task = workflow.createTask(project, { title: "检查", goal: "检查", testCommand: "", previewCommand: "", browserSteps: [] });
  store.saveTask({ ...task, status: "verifying" });
  assert.equal(gate.control("freeze", "check"), "busy");
  store.saveTask({ ...task, status: "interrupted" });
  const command = store.localCommands.start(id, randomUUID(), "session_check", "call");
  assert.equal(gate.control("freeze", "local"), "busy");
  command.finish();
  assert.equal(gate.control("freeze", "done"), "idle");
  assert.throws(() => workflow.action(task.id, "resume"), { code: "UPDATE_PENDING" });
  assert.throws(() => workflow.discussions.message(id, "不应执行"), { code: "UPDATE_PENDING" });
  assert.equal(calls, 2);
  gate.control("resume", "done");
});

test("a plan reserves its dispatch before the microtask; a recovered attempt without a verified process fails closed", async t => {
  const { app, workflow, gate, store, project } = await workspace(t);
  await app.ready();
  const id = store.ensureMain(project.id).id;
  const plans = workflow.discussions.edits.plans;
  const graph = { steps: [{ key: "A", kind: "test", dependsOn: [] }, { key: "B", kind: "build", dependsOn: ["A"] }] };
  const planId = plans.accept(id, randomUUID(), graph);
  assert.equal(gate.control("freeze", "queued"), "busy");
  const records = new CheckStore(store.db);
  records.change(planId, p => { p.intent = "paused"; });
  await delay(0);
  records.change(planId, p => p.steps[0].attempts.push({
    id: randomUUID(), sequence: 1, state: "unconfirmed", validity: "unknown", timeoutMs: 1000,
  }));
  assert.equal(gate.control("freeze", "lost"), "unknown");
  assert.equal(gate.frozen, false);
  records.change(planId, p => { p.steps[0].attempts[0].state = "interrupted"; });
  assert.equal(gate.control("freeze", "safe"), "idle");
  assert.throws(() => plans.accept(id, randomUUID(), graph), { code: "UPDATE_PENDING" });
  gate.control("resume", "safe");
});
