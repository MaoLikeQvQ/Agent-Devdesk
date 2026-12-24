import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FileChange } from "@agent-devdesk/contracts";
import { scopedFileTools } from "../src/agent/agent-workspace.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { git } from "../src/workspace/commands.js";
import { sharedChanges, sharedWriter } from "../src/workspace/shared-task.js";
import { WorkspaceWrites } from "../src/workspace/shared-workspace.js";

async function fixture(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "shared-task-test-")));
  const root = join(tmp, "project"), data = join(tmp, "data");
  mkdirSync(root);
  mkdirSync(data);
  const store = new Store(join(data, "data.sqlite"));
  const workflow = new Workflow(store, data);
  const app = createApi(workflow);
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const project = { id: randomUUID(), path: root, name: "共享项目", branch: "test" };
  store.saveProject(project);
  const write = (path: string, content: string) => writeFileSync(join(root, path), content);
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  await git(root, ["init", "-b", project.branch]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "fixture"]);
  write("a.txt", "staged");
  await git(root, ["add", "a.txt"]);
  write("a.txt", "staged\nlocal");
  write("personal.txt", "my private changes");
  const task = store.update(workflow.createTask(project, { title: "共享任务", goal: "安全改动" }).id, {
    workspaceMode: "shared", worktree: root, targetBranch: project.branch, baseSha: await git(root, ["rev-parse", "HEAD"]), status: "implementing", revision: 1,
  });
  const signal = new AbortController().signal;
  const writer = sharedWriter({ store, task, data }, root, signal);
  const tools = scopedFileTools(root, ["."], new Set(), signal, writer);
  const call = (name: string, args: object) =>
    tools.find(tool => tool.name === name)!.execute(randomUUID(), args, signal, undefined, {} as never);
  const url = "/api/tasks/" + task.id;
  const get = (path: string) => app.inject({ url: url + path });
  const list = async () => (await get("/changes")).json<FileChange[]>();
  const undo = (file: FileChange) => app.inject({ method: "POST", url: url + "/undo-shared",
    payload: { revision: 1, goalVersion: 1, path: file.path, undoVersion: file.undoVersion } });
  return { store, root, task, call, read, write, list, get, undo, app, project };
}

test("共享任务只展示自身写入，按最新快照撤回并保留用户的暂存和本地修改", async t => {
  const { store, root, task, call, read, write, list, get, undo } = await fixture(t);
  const path = "a.txt";
  await assert.rejects(call("write", { path, content: "overwrite" }));
  await call("read", { path });
  await call("write", { path, content: "first" });
  const [first] = await list();
  assert.ok(first.undoVersion);
  await call("write", { path, content: "second" });
  const [current] = await list();
  assert.notEqual(first.undoVersion, current.undoVersion);
  assert.deepEqual((await get("/files")).json(), { files: [path] });
  assert.equal((await get("/file?path=personal.txt")).statusCode, 404);
  assert.equal((await get("/file-diff?path=personal.txt")).statusCode, 404);
  const diff = (await get("/diff")).json().diff;
  assert.match(diff, /second/);
  assert.doesNotMatch(diff, /my private changes|first/);
  assert.equal((await undo(current)).statusCode, 409);
  store.update(task.id, { status: "failed", candidateSha: "b".repeat(64), verificationId: randomUUID() });
  assert.equal((await undo(first)).statusCode, 409);
  const lock = new WorkspaceWrites(root, store.db);
  lock.claimProject();
  try { assert.equal((await undo(current)).statusCode, 409); }
  finally { lock.release(); }
  write(path, "user edit");
  assert.equal((await undo(current)).statusCode, 409);
  assert.equal(read(path), "user edit");
  assert.equal((await get("/file?path=a.txt")).json().content, "second");
  write(path, "second");
  const result = await undo(current);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(store.task(task.id).candidateSha, undefined);
  assert.equal(store.task(task.id).verificationId, undefined);
  assert.equal(read(path), "staged\nlocal");
  assert.equal(await git(root, ["show", ":a.txt"]), "staged");
  assert.equal(read("personal.txt"), "my private changes");
  assert.deepEqual(await list(), []);
});

test("共享任务拒绝越界写入和过期目标，永久删除仅移除任务快照", async t => {
  const { store, task, call, read, write, list, app, project } = await fixture(t);
  const path = "new/sub/file.ts";
  await assert.rejects(call("write", { path: ".git/config", content: "x" }));
  await assert.rejects(call("write", { path: "node_modules/payload/file.ts", content: "x" }));
  await assert.rejects(call("write", { path: "openspec/changes/tasks.md", content: "x" }));
  await call("read", { path: "a.txt" });
  write("a.txt", "external edit");
  await assert.rejects(call("write", { path: "a.txt", content: "clobber" }));
  await call("write", { path, content: "keep" });
  assert.deepEqual((await list()).map(entry => entry.path), [path]);
  store.update(task.id, { goalVersion: 2, status: "failed" });
  await assert.rejects(call("write", { path, content: "stale" }));
  assert.deepEqual(await list(), []);
  for (const action of ["trash", "purge"]) {
    const deletedAt = store.trashedTasks(project.id)[0]?.deletedAt;
    const res = await app.inject({ method: "POST", url: "/api/projects/" + project.id + "/task-trash",
      payload: { action, confirmed: true, targets: [{ id: task.id, goalVersion: 2, deletedAt }] } });
    assert.equal(res.statusCode, 200, res.body);
  }
  assert.deepEqual(sharedChanges(store, task), []);
  assert.equal(read(path), "keep");
  assert.equal(read("a.txt"), "external edit");
  assert.equal(read("personal.txt"), "my private changes");
});


test("共享目录的分支不变但提交已更新时，禁止继续写入或撤回", async t => {
  const { store, task, call, read, root, list, undo } = await fixture(t);
  const path = "new.ts";
  await call("write", { path, content: "new" });
  const [file] = await list();
  await git(root, ["add", path]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "-m", "user commit"]);
  await assert.rejects(call("write", { path, content: "overwrite" }));
  store.update(task.id, { status: "failed" });
  assert.equal((await undo(file)).statusCode, 409);
  assert.equal(read(path), "new");
});
