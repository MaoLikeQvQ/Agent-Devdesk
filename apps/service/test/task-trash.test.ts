import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Snapshot, Task, TrashedTask } from "@agent-devdesk/contracts";
import { prepareAttachments } from "../src/domain/attachments.js";
import { createApi } from "../src/http/api.js";
import { previewRuntime } from "../src/previews/runtime.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { git } from "../src/workspace/commands.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "devdesk-trash-"));
  // Keep global skill discovery and Git configuration inside the fixture.
  for (const key of ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
    const prior = process.env[key];
    process.env[key] = root;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  const path = join(root, "project");
  await mkdir(path);
  const project = { id: randomUUID(), path, name: "原工作台", branch: "main" };
  function open() {
    const store = new Store(join(root, "data.sqlite"));
    store.recover();
    const workflow = new Workflow(store, root, {
      agent: async (_, signal) => delay(30_000, "已答复", { signal }),
      browser: async () => { throw new Error("Unexpected browser"); },
    });
    const app = createApi(workflow);
    async function close() {
      await app.close();
      await workflow.close();
      store.db.close();
    }
    const snapshot = async () => (await app.inject({ url: "/api/snapshot" })).json<Snapshot>();
    const trash = async () => (await app.inject({ url: "/api/task-trash" })).json<TrashedTask[]>();
    const create = (title: string) => workflow.createTask(project, { title, goal: title });
    async function change(action: "trash" | "restore" | "purge", tasks: (Task & { deletedAt?: string })[], status = 200, confirmed?: boolean) {
      const targets = tasks.map(({ id, goalVersion = 1, deletedAt }) => ({ id, goalVersion, deletedAt }));
      const res = await app.inject({ method: "POST", url: "/api/projects/" + project.id + "/task-trash", payload: { action, targets, confirmed } });
      assert.equal(res.statusCode, status, res.body);
      if (status === 200) assert.deepEqual(res.json(), { ok: true });
    }
    return { root, project, store, workflow, app, create, trash, snapshot, change, close };
  }
  let current = open();
  t.after(async () => {
    await current.close();
    await rm(root, { recursive: true, force: true });
  });
  current.store.saveProject(project);
  return { ...current, restart: async () => {
    await current.close();
    current = open();
    return current;
  } };
}

test("failed task can be restored after reopening and purged without deleting source messages, attachments or dirty Git files", async t => {
  const f = await fixture(t);
  const { store, project, app } = f;
  const main = store.ensureMain(project.id);
  const { id } = f.create("图片与 GIF");
  const worktree = join(f.root, "worktree");
  await git(project.path, ["init", "-b", "main"]);
  await git(project.path, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "base"]);
  await git(project.path, ["worktree", "add", "-b", "agent-devdesk/" + id, worktree]);
  await writeFile(join(worktree, "draft.txt"), "未提交的成果");
  const task = store.update(id, { originMainSessionId: main.id, status: "failed", error: "执行失败", goalVersion: 2, worktree,
    team: { round: 1, workers: [{ id: "worker", title: "检查", goal: "检查", status: "failed", dependsOn: [], writePaths: [] }] } });
  const linked = store.sessions().find(s => s.taskId === id)!;
  store.setSessionArchived(linked.id, true);
  const attachments = store.saveAttachments(await prepareAttachments([{ name: "ref.txt", data: Buffer.from("参考").toString("base64") }]))!;
  store.chat(main.id, "user", "保留来源会话", id, undefined, attachments);
  store.message(id, "user", "任务留言");
  store.saveCheck({ id: randomUUID(), taskId: id, kind: "test", name: "验收", output: "failed", success: false });
  store.usage.record({ id: randomUUID(), timestamp: new Date().toISOString(), tokens: 20, usd: null });
  await f.change("trash", [task]);
  const hidden = await f.snapshot();
  assert.equal(hidden.tasks.length, 0);
  assert.deepEqual(hidden.sessions.map(s => s.id), [main.id]);
  assert.throws(() => store.session(linked.id), { status: 404 });
  const url = "/api/tasks/" + id;
  assert.equal((await app.inject({ url })).json().code, "TASK_MISSING");
  assert.equal((await app.inject({ method: "POST", url: url + "/messages", payload: { text: "过期写入", goalVersion: 2 } })).statusCode, 404);
  const [first] = await f.trash();
  assert.ok(first.deletedAt);
  const reopened = await f.restart();
  assert.deepEqual(await reopened.trash(), [first]);
  await reopened.change("restore", [first]);
  assert.equal(reopened.store.task(id).status, "failed");
  assert.equal(reopened.workflow.isActive(id), false);
  assert.equal(reopened.store.session(linked.id).archived, true);
  assert.deepEqual(reopened.store.messages(id).map(m => m.text), ["任务留言"]);
  assert.equal(reopened.store.checks(id)[0].output, "failed");
  assert.equal(reopened.store.workerResults(task).length, 1);
  await reopened.change("trash", [task]);
  const [latest] = await reopened.trash();
  await reopened.change("purge", [latest], 400);
  await reopened.change("purge", [first], 409, true);
  assert.deepEqual(await reopened.trash(), [latest]);
  await reopened.change("purge", [latest], 200, true);
  assert.deepEqual(await reopened.trash(), []);
  assert.equal(reopened.store.mainDetail(main.id).messages.at(-1)?.text, "保留来源会话");
  assert.deepEqual(reopened.store.messages(id).map(m => m.text), ["任务留言"]);
  assert.throws(() => reopened.store.session(linked.id), { status: 404 });
  await reopened.change("restore", [latest], 409);
  assert.equal((await reopened.app.inject({ url: "/api/attachments/" + attachments[0].id })).body, "参考");
  assert.equal(reopened.store.usage.summary().totalTokens, 20);
  assert.equal(reopened.store.events(id).length, 0);
  assert.equal(reopened.store.checks(id).length, 0);
  assert.equal(reopened.store.workerResults(task).length, 0);
  assert.equal(await readFile(join(worktree, "draft.txt"), "utf8"), "未提交的成果");
  assert.equal(await git(worktree, ["symbolic-ref", "--short", "HEAD"]), "agent-devdesk/" + id);
});

test("a removed project hides its trash until the same project is registered again", async t => {
  const { project, store, create, change, trash } = await fixture(t);
  const task = create("待答复任务");
  const question = store.saveQuestion({
    id: randomUUID(), taskId: task.id, runId: randomUUID(), role: "taskLead",
    text: "继续吗？", status: "pending", createdAt: new Date().toISOString(),
  });
  await change("trash", [task], 409);
  store.saveQuestion({ ...question, status: "answered" });
  await change("trash", [task]);
  const items = await trash();
  store.removeProject(project.id);
  assert.deepEqual(await trash(), []);
  await change("purge", items, 404, true);
  assert.equal(store.reopenProject(project.path)?.id, project.id);
  assert.deepEqual(await trash(), items);
  await change("restore", items);
  assert.equal(store.task(task.id).projectId, project.id);
});

test("batch changes reject foreign, outdated or active tasks without moving unrelated selections", async t => {
  const { project, store, workflow, create, change, trash } = await fixture(t);
  const other = store.saveProject({ ...project, id: randomUUID(), path: join(project.path, "other") });
  const foreign = workflow.createTask(other, { title: "其他项目", goal: "不移动" });
  const first = create("第一项");
  const second = create("第二项");
  await change("trash", [first, first], 400);
  await change("trash", [first, foreign], 409);
  await change("trash", [first, { ...second, goalVersion: 2 }], 409);
  store.update(second.id, { status: "implementing" });
  await change("trash", [first, second], 409);
  assert.deepEqual(await trash(), []);
  assert.equal(store.tasks().length, 3);
  store.update(second.id, { status: "failed" });
  await change("trash", [first, second]);
  const items = await trash();
  assert.equal(items.length, 2);
  await change("restore", [first, second], 409);
  await change("restore", [items[0], { ...items[1], goalVersion: 3 }], 409);
  assert.deepEqual(await trash(), items);
  await change("restore", items);
  assert.equal(store.tasks().length, 3);
});

test("concurrent restore and purge of the same generation can only succeed once", async t => {
  const { app, create, project, store, change, trash } = await fixture(t);
  const task = create("多窗口操作");
  await change("trash", [task]);
  const [{ id, goalVersion = 1, deletedAt }] = await trash();
  const [restore, purge] = await Promise.all(["restore", "purge"].map(action => app.inject({
    method: "POST", url: "/api/projects/" + project.id + "/task-trash",
    payload: { action, targets: [{ id, goalVersion, deletedAt }], confirmed: true },
  })));
  assert.deepEqual([restore.statusCode, purge.statusCode].sort(), [200, 409]);
  assert.deepEqual(await trash(), []);
  assert.deepEqual(store.tasks().map(item => item.id), restore.statusCode === 200 ? [id] : []);
});

test("a dependent plan stays together on trash, restore and permanent deletion", async t => {
  const { create, store, change, trash } = await fixture(t);
  const plan = { id: randomUUID(), title: "开发方案", waiting: false };
  const child = store.update(create("页面").id, { plan: { ...plan, key: "ui", integration: false, dependsOn: [] } });
  const combined = store.update(create("合并").id, { plan: { ...plan, key: "all", integration: true, dependsOn: ["ui"] } });
  await change("trash", [child], 409);
  await change("trash", [child, combined]);
  const items = await trash();
  await change("restore", [items[0]], 409);
  await change("purge", [items[1]], 409, true);
  assert.deepEqual(await trash(), items);
  await change("restore", items);
  assert.deepEqual(store.task(combined.id).plan, combined.plan);
});

test("a failed task with a live consultation and a task with a live preview cannot be trashed", async t => {
  const { store, workflow, root, create, project, change, trash } = await fixture(t);
  store.setModel({ ...store.model(), modelId: "fixture", baseUrl: "http://127.0.0.1:1" });
  const task = store.update(create("咨询").id, { status: "failed" });
  workflow.addMessage(task.id, "解释失败原因", undefined, [], true);
  assert.ok(workflow.isConsulting(task.id));
  await change("trash", [task], 409);
  const preview = create("预览");
  const runtime = previewRuntime(store, root);
  const key = "tasks" + preview.id;
  runtime.start({ key, cwd: project.path, command: "node -e 'setTimeout(()=>{},30000)'" });
  await change("trash", [preview], 409);
  assert.deepEqual(await trash(), []);
  await runtime.stop(key);
  await change("trash", [preview]);
});
