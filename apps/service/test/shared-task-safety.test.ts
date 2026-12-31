import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { runAgent } from "../src/agent/agent.js";
import { sharedDiagnostics } from "../src/workflow/shared-diagnostics.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FileChange } from "@agent-devdesk/contracts";
import { scopedFileTools } from "../src/agent/agent-workspace.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { WorkerPool, validateAssignments } from "../src/workflow/orchestration.js";
import { Workflow } from "../src/workflow/workflow.js";
import { git } from "../src/workspace/commands.js";
import { sharedChanges, sharedWriter } from "../src/workspace/shared-task.js";
import { WorkspaceWrites } from "../src/workspace/shared-workspace.js";

async function fixture(t: TestContext, guard?: (path: string, directory?: boolean) => void) {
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
  const writer = sharedWriter({ store, task, data }, root, signal, guard);
  const tools = scopedFileTools(root, ["."], new Set(), signal, writer);
  const call = (name: string, args: object) =>
    tools.find(tool => tool.name === name)!.execute(randomUUID(), args, signal, undefined, {} as never);
  const url = "/api/tasks/" + task.id;
  const get = (path: string) => app.inject({ url: url + path });
  const list = async () => (await get("/changes")).json<FileChange[]>();
  const undo = (file: FileChange) => app.inject({ method: "POST", url: url + "/undo-shared",
    payload: { revision: 1, goalVersion: 1, path: file.path, undoVersion: file.undoVersion } });
  return { store, root, task, data, call, read, write, list, get, undo, app, project };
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

test("共享任务负责人可并行写入独立文件，保护在途和排队分工的目录", async t => {
  let pool: WorkerPool;
  const { root, call, read } = await fixture(t, (path, directory) => pool.assertLeadWrite(path, directory));
  const jobs = await validateAssignments(root, [
    { id: "api", title: "api", goal: "api", dependsOn: [], writePaths: ["src/api"] },
    { id: "test", title: "test", goal: "test", dependsOn: ["api"], writePaths: ["src/api.test.ts"] },
  ]);
  pool = new WorkerPool({ round: 1, workers: jobs }, () => {}, text => text);
  const release = Promise.withResolvers<void>();
  const done = pool.run(AbortSignal.timeout(5000), async worker => {
    await release.promise;
    return worker.id;
  });
  const write = (path: string) => call("write", { path, content: "lead" });
  try {
    await write("src/ui.ts");
    assert.equal(read("src/ui.ts"), "lead");
    for (const path of ["src/API/file.ts", "src/api.test.ts"]) {
      await assert.rejects(write(path), /wait_workers/);
    }
    assert.throws(() => pool.assertLeadWrite("src"), /wait_workers/);
  } finally {
    release.resolve();
    await done;
  }
  await write("src/api.test.ts");
  assert.equal(read("src/api.test.ts"), "lead");
});

test("Pi overlaps shared scope and Git inspection but serializes a batch containing a write", { timeout: 12000 }, async t => {
  const { store, root, task, data, read } = await fixture(t);
  const batches = [["read_scope", "inspect_workspace"], ["read_scope", "write"]];
  let request = 0;
  const server = createServer((req, res) => {
    req.resume();
    const names = batches[request++];
    const packet = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
      id: "parallel", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    res.setHeader("Content-Type", "text/event-stream");
    res.write(packet({ role: "assistant", ...(names ? {} : { content: "ok" }) }, null));
    names?.forEach((name, index) => res.write(packet({ tool_calls: [{
      index, id: name + request, type: "function", function: { name,
        arguments: JSON.stringify(name === "write" ? { path: "result.txt", content: "ok" } : {}) },
    }] }, null)));
    res.end(packet({}, names ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const inspected = Promise.withResolvers<void>();
  const events: string[] = [];
  const [inspect] = sharedDiagnostics(task, t.signal, {
    editMode: () => "ask", redact: text => text, assertIdle: () => {},
  });
  await runAgent({
    cwd: root, role: "taskLead", sessionDir: join(data, "lead"), instructions: "test", prompt: "go",
    sharedTask: { store, task, data }, tools: ["write"], extensionPaths: [], skillPaths: [],
    model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "" },
    extraTools: [{ ...inspect, execute: async (...args) => {
      const result = await inspect.execute(...args);
      events.push("inspect");
      inspected.resolve();
      return result;
    } }],
    leadTools: {
      readScope: async () => {
        events.push("start");
        if (request === 1) await Promise.race([inspected.promise, new Promise(resolve => setTimeout(resolve, 2000).unref())]);
        else await new Promise(resolve => setTimeout(resolve, 50));
        events.push("end");
        return {};
      },
      runDelivery: async () => {}, submitDelivery: async () => {},
    },
    assertWritable: () => { if (!events.includes("write")) events.push("write"); },
  }, t.signal, () => {});
  assert.deepEqual(events, ["start", "inspect", "end", "start", "end", "write"]);
  assert.equal(read("result.txt"), "ok");
});

test("shared Pi requests keep one full copy of a repeated read and can retrieve the omitted text", { timeout: 20000 }, async t => {
  const { store, root, task, data, write } = await fixture(t);
  const text = "repeat-marker-" + "x".repeat(2000);
  write("sample.txt", text);
  const results: string[][] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const previous = payload.messages.filter((item: { role: string }) => item.role === "tool")
      .map((item: { content: string }) => item.content);
    results.push(previous);
    const ref = /ref=([a-f0-9]{24})/.exec(previous[0] ?? "")?.[1];
    const call = results.length <= 2 ? { name: "read", arguments: '{"path":"sample.txt"}' }
      : results.length === 3 && ref ? { name: "read_tool_output", arguments: JSON.stringify({ ref }) } : undefined;
    const packet = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
      id: "read", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    const delta = call ? { tool_calls: [{ index: 0, id: "r" + results.length, type: "function", function: call }] } : { content: "ok" };
    res.setHeader("Content-Type", "text/event-stream");
    res.end(packet({ role: "assistant", ...delta }, null) + packet({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await runAgent({
    cwd: root, role: "taskLead", sessionDir: join(data, "lead"), instructions: "test", prompt: "go",
    sharedTask: { store, task, data }, tools: ["read"], extensionPaths: [], skillPaths: [],
    model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "" },
    delegateWorkers: async () => ({}),
  }, t.signal, () => {});
  assert.match(results[2][0], /read_tool_output/);
  assert.equal(results[2][1], text);
  assert.equal(JSON.parse(results[3][2]).text, text);
});
