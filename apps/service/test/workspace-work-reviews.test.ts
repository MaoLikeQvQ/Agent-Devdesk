import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Project, Task } from "@agent-devdesk/contracts";
import type { KnowledgeResults, KnowledgeStatus, WorkReviewResult } from "@agent-devdesk/contracts/engine/knowledge.js";
import type { SessionEdits } from "@agent-devdesk/contracts/engine/session-edits.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

async function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-work-reviews-")));
  const data = join(root, "data");
  mkdirSync(data);
  const store = new Store(join(data, "store.sqlite"));
  store.setModel({ ...store.model(), modelId: "fixture", baseUrl: "http://127.0.0.1:9/v1" });
  let edit: { path: string; fail?: boolean } | undefined;
  let context = "";
  const workflow = new Workflow(store, data, {
    browser: async () => { throw new Error("Unexpected browser"); },
    agent: async (input, signal) => {
      context = JSON.stringify(input.memory?.prepare({ type: "context", messages: [] }, signal)?.messages ?? []);
      if (!edit) return "收到";
      const run = (name: string, args: object) => {
        const tool = input.extraTools?.find(tool => tool.name === name);
        assert.ok(tool);
        return tool.execute(randomUUID(), args, signal, undefined, {} as never);
      };
      await run("session_create", { path: edit.path, content: "console.log('private-output');" });
      if (edit.fail) await run("session_check", { command: 'node -e "process.exit(17)"' });
      await run("session_check", { command: "node " + edit.path });
      return "已在退款模块按流水号防止重复入账。";
    },
  });
  const app = createApi(workflow);
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function post<T>(url: string, payload: object, expected = 200) {
    const response = await app.inject({ method: "POST", url, payload });
    assert.equal(response.statusCode, expected, response.body);
    return response.json<T>();
  }
  function project(name: string) {
    const path = join(root, name);
    mkdirSync(path);
    return post<Project>("/api/projects", { path });
  }
  const primary = await project("checkout");
  const main = store.ensureMain(primary.id);
  const base = (id = primary.id) => "/api/workspace-knowledge/" + id + "/knowledge";
  const knowledge = store.workspaceMemory!(primary.id)!.knowledge!;
  const enable = (reviewWork = false) => post(base() + "/settings", {
    ...knowledge.status().settings, enabled: true, recall: true, reviewWork, modelPolicy: "off",
  });
  const hits = async (id = primary.id) => (await post<KnowledgeResults>(base(id) + "/search", { q: "" })).hits;
  const task = (title: string) => post<Task>("/api/projects/" + primary.id + "/tasks", { title, goal: "修复" + title });
  const review = (task: Task, action: object, expected = 200, scope = primary.id) =>
    post<WorkReviewResult>(base(scope) + "/review", { taskId: task.id, goalRevision: task.goalVersion ?? 1, ...action }, expected);

  // A delivery notification wakes the queue on a microtask. Zero queued jobs
  // before its cursor advances is not evidence that an opt-out was respected.
  async function drain() {
    const signal = AbortSignal.timeout(10000);
    const latest = store.events().at(-1)?.seq ?? 0;
    while (true) {
      const state = (await app.inject(base() + "/status")).json<KnowledgeStatus>();
      assert.equal(state.error, undefined);
      assert.equal(state.failed, 0);
      const cursor = knowledge.index.db.prepare("SELECT afterSeq FROM work_review_cursor WHERE scope='workspace'").pluck().get();
      if (!state.running && !state.pending && (!state.settings.enabled || cursor === latest)) return;
      await sleep(10, undefined, { signal });
    }
  }
  const edits = "/api/sessions/" + main.id + "/edits";
  async function send(text: string, change?: typeof edit, id = main.id) {
    edit = change;
    context = "";
    await post("/api/sessions/" + id + "/messages", { text });
    const signal = AbortSignal.timeout(10000);
    while (workflow.discussions.busySessionIds().includes(id)) await sleep(10, undefined, { signal });
    assert.equal(store.mainDetail(id).error, undefined);
    await drain();
    return context;
  }
  const askAgain = (text: string) => send(text, undefined, store.createSession(primary.id).id);
  const runs = async () => (await app.inject(edits)).json<SessionEdits>().runs;
  return { store, primary, main, knowledge, project, base, post, task, review, enable, drain, hits, send, askAgain, edits, runs };
}

// Supply recorded checks in the same shape used by the legacy delivery workflow.
// Only the final verification batch has a post-merge review.
function deliver(store: Store, task: Task, verified: boolean) {
  const candidateSha = "a".repeat(40);
  const verificationId = randomUUID();
  const current = store.saveTask({
    ...task, candidateSha, verificationId, revision: 1, status: "verifying",
    deliveryPolicy: verified ? { approval: "auto", evidenceRequired: true } : undefined,
  });
  const check = { taskId: current.id, revision: current.revision, sha: candidateSha, output: "private-output", success: true };
  const previousId = randomUUID();
  store.saveCheck({ ...check, id: randomUUID(), verificationId: previousId, name: "候选检查", kind: "test" });
  store.saveCheck({
    ...check, id: randomUUID(), verificationId: previousId, name: "TaskLead 交付报告", kind: "review",
    delivery: { taskId: task.id, candidateSha, revision: current.revision, goalVersion: 1, verificationId: previousId,
      submittedAt: task.createdAt, summary: "使用流水号去重，防止重复入账。", usage: "", limitations: [], unverified: [], evidence: [] },
  });
  if (verified) {
    store.saveCheck({ ...check, id: randomUUID(), verificationId, name: "退款回归", kind: "test", exitCode: 0 });
    store.saveCheck({ ...check, id: randomUUID(), verificationId, name: "TaskLead 正式复验报告", kind: "review" });
  }
  store.update(task.id, { status: "delivered", mergeSha: candidateSha }, "已交付");
}

test("workspace review waits for delivery and limits the verified lesson to the original project's Main", async t => {
  const f = await fixture(t);
  const other = await f.project("other");
  const task = await f.task("退款重复入账");
  const schedule = { action: "schedule", enabled: true };
  await f.review(task, schedule, 409);
  await f.enable();
  await f.review(task, schedule, 400, "ungrouped");
  await f.review(task, schedule, 404, other.id);
  await f.review(task, { ...schedule, goalRevision: 2 }, 409);
  assert.equal((await f.review(task, schedule)).scheduled, true);
  assert.equal((await f.review(task, { action: "status" })).scheduled, true);
  await f.review(task, { action: "preview" }, 409);
  assert.deepEqual(await f.hits(), []);
  deliver(f.store, task, true);
  await f.drain();
  assert.equal((await f.review(task, { action: "status" })).scheduled, false);
  const hits = await f.hits();
  assert.equal(hits.length, 1);
  const [hit] = hits;
  assert.equal(hit.outcome, "success");
  assert.deepEqual(hit.roles, ["main"]);
  assert.match(hit.content, /使用流水号去重/);
  assert.match(hit.content, /合入后复验通过的检查有 退款回归/);
  assert.doesNotMatch(JSON.stringify(hit), /private-output|候选检查/);
  assert.deepEqual(await f.hits(other.id), []);
  assert.deepEqual(await f.hits("ungrouped"), []);
  for (const role of ["worker", "taskLead"] as const) {
    assert.deepEqual(f.knowledge.contextForAgent({ role }, task.title), []);
    assert.throws(() => f.knowledge.readForAgent({ role }, hit.id, hit.version));
  }
  assert.match(await f.askAgain(task.title), /使用流水号去重/);
});

test("historical workspace reviews stay unverified without post-merge evidence and require an up-to-date preview", async t => {
  const f = await fixture(t);
  const task = await f.task("收银台重复入账");
  deliver(f.store, task, false);
  const { draft } = await f.review(task, { action: "preview" });
  assert.ok(draft);
  assert.match(draft.content, /待核对/);
  assert.deepEqual(await f.hits(), []);
  const save = { action: "save", ...draft, content: "收银台去重按流水号，仍需验收。" };
  await f.review(task, { ...save, version: "0".repeat(64) }, 409);
  await f.review(task, { ...save, roles: ["worker"] }, 400);
  assert.equal((await f.review(task, save)).saved, true);
  assert.equal((await f.review(task, save)).saved, true);
  const hits = await f.hits();
  assert.equal(hits.length, 1);
  assert.equal(hits[0].content, save.content);
  assert.equal(hits[0].outcome, "unknown");
  f.store.update(task.id, { goalVersion: 2, goal: "新目标" });
  await f.review(task, save, 409);
  assert.deepEqual(await f.hits(), []);
});

test("a direct edit requested for later recall is available to a new chat only until undo", async t => {
  const f = await fixture(t);
  await f.enable();
  await f.post(f.edits, { action: "mode", mode: "full" });
  await f.send("修复退款模块重复入账。完成后记住解决方案和踩过的坑。", { path: "private-check.cjs" });
  const [run] = await f.runs();
  assert.equal(run.status, "completed");
  assert.equal(run.checks[0].exitCode, 0);
  const hits = await f.hits();
  assert.equal(hits.length, 1);
  const [hit] = hits;
  assert.equal(hit.source.sessionId, f.main.id);
  assert.deepEqual(hit.roles, ["main"]);
  assert.equal(hit.outcome, "unknown");
  assert.match(hit.content, /本轮修改 1 个文件，命令成功 1 次/);
  assert.doesNotMatch(JSON.stringify(hit), /private-check|private-output|完成后记住/);
  const query = "退款模块重复入账";
  assert.match(await f.askAgain(query), /按流水号防止重复入账/);
  await f.post(f.edits, { action: "undo", runId: run.id });
  assert.equal(existsSync(join(f.primary.path, "private-check.cjs")), false);
  assert.deepEqual(await f.hits(), []);
  await f.post(f.base() + "/detail", { id: hit.id, version: hit.version }, 404);
  assert.doesNotMatch(await f.askAgain(query), /按流水号防止重复入账/);
});

test("failed or opted-out direct edits do not produce lessons even with automatic review enabled", async t => {
  const f = await fixture(t);
  await f.enable(true);
  await f.post(f.edits, { action: "mode", mode: "full" });
  await f.send("修复退款模块重复入账。完成后记住解决办法。", { path: "failed.cjs", fail: true });
  const [run] = await f.runs();
  assert.equal(run.status, "failed");
  assert.deepEqual(run.checks.map(c => c.exitCode), [17, 0]);
  assert.deepEqual(await f.hits(), []);
  await f.send("不要把这段话保存到记忆中。以后退款模块统一使用 NebulaTrace。", { path: "denied.cjs" });
  assert.equal((await f.runs())[1].status, "completed");
  assert.deepEqual(await f.hits(), []);
  await f.send("修复退款模块重复入账", { path: "allowed.cjs" });
  assert.equal((await f.hits()).length, 1);
});
