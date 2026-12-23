import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Store } from "../src/storage/store.js";
import { SessionEditing } from "../src/workspace/session-edits.js";

const grants = ["read", "write", "edit"];
function fixture(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "workspace-proof-")));
  const root = join(tmp, "project");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const write = (path: string, body: string) => writeFileSync(join(root, path), body);
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  git("init", "-q", "-b", "current");
  write("main.ts", "original");
  git("add", "main.ts");
  git("-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "fixture");
  write("main.ts", "staged");
  git("add", "main.ts");
  write("main.ts", "staged\nlocal");
  write("personal.txt", "keep");
  write("package.json", JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }));
  const open = (name: string) => {
    const store = new Store(join(tmp, name + ".sqlite"));
    const edits = new SessionEditing(store.db, [], () => ({ root, busy: false }), store.localCommands);
    t.after(() => { edits.close(); store.db.close(); });
    return edits;
  };
  const edits = open("desktop");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const start = async (owner: SessionEditing, id: string) => {
    await owner.act(id, { action: "mode", mode: "full" });
    owner.begin(id, randomUUID());
    return (name: string, args: object) => owner.tools(id, grants).find(x => x.name === name)!
      .execute(randomUUID(), args, undefined, undefined, {} as never);
  };
  return { root, git, read, write, open, edits, start };
}

test("共享任务跨运行时写不同文件，拒绝抢写，保留原分支、暂存及未跟踪内容", async t => {
  const { git, read, open, edits, start } = fixture(t);
  const previous = [git("worktree", "list", "--porcelain"), git("branch"), git("diff", "--cached")];
  const project = open("engine");
  const [a, b] = await Promise.all([start(edits, "A"), start(project, "B")]);
  assert.equal(edits.state("A").workspaceMode, "shared");
  await Promise.all([
    a("session_edit", { path: "main.ts", oldText: "local", newText: "local A" }),
    b("session_create", { path: "page.ts", content: "B" }),
  ]);
  await assert.rejects(b("session_edit", { path: "main.ts", oldText: "A", newText: "B" }), { code: "WORKSPACE_BUSY" });
  assert.equal(read("main.ts"), "staged\nlocal A");
  assert.equal(read("page.ts"), "B");
  edits.finish("A", "completed");
  const [run] = edits.state("A").runs;
  assert.equal(run.branch, "current");
  assert.deepEqual(run.files.map(f => f.path), ["main.ts"]);
  await b("session_edit", { path: "main.ts", oldText: "local A", newText: "next" });
  await assert.rejects(edits.act("A", { action: "undo", runId: run.id }), { code: "WORKSPACE_BUSY" });
  project.finish("B", "completed");
  await assert.rejects(edits.act("A", { action: "undo", runId: run.id }), { code: "SESSION_FILE_CHANGED" });
  assert.equal(read("main.ts"), "staged\nnext");
  assert.equal(read("personal.txt"), "keep");
  assert.deepEqual([git("worktree", "list", "--porcelain"), git("branch"), git("diff", "--cached")], previous);
});

test("检查绑定本轮文件，修改、切分支和撤销不沿用成功记录", async t => {
  const { edits, git, write, start, read } = fixture(t);
  const call = await start(edits, "main");
  const latest = () => edits.state("main").runs[0];
  await call("session_edit", { path: "main.ts", oldText: "local", newText: "v1" });
  await call("session_check", { command: "git diff --check" });
  assert.equal(latest().verification, "unchecked");
  await call("session_check", { command: "npm test" });
  assert.equal(latest().verification, "current");
  await call("session_edit", { path: "main.ts", oldText: "v1", newText: "v2" });
  assert.equal(latest().verification, "stale");
  await call("session_check", { command: "npm test" });
  assert.equal(latest().verification, "current");
  git("switch", "-q", "-c", "other");
  assert.equal(latest().verification, "stale");
  await assert.rejects(call("session_create", { path: "bad.ts", content: "x" }), { code: "WORKSPACE_CHANGED" });
  edits.finish("main", "completed");
  await assert.rejects(edits.act("main", { action: "undo", runId: latest().id }), { code: "WORKSPACE_CHANGED" });
  git("switch", "-q", "current");
  write("main.ts", "staged\nv3");
  assert.equal(latest().verification, "stale");
  write("main.ts", "staged\nv2");
  await edits.act("main", { action: "undo", runId: latest().id });
  assert.equal(latest().verification, "stale");
  assert.equal(read("main.ts"), "staged\nlocal");
});

test("隔离模式按会话保存，拒绝共享写入和分派，不能在运行中切换", async t => {
  const { edits, start } = fixture(t);
  await edits.act("main", { action: "workspace", workspaceMode: "isolated" });
  const call = await start(edits, "main");
  assert.match(edits.prompt("main"), /已选择隔离/);
  assert.equal(edits.state("other").workspaceMode, "shared");
  await assert.rejects(edits.act("main", { action: "workspace", workspaceMode: "shared" }), { code: "DISCUSSION_BUSY" });
  await assert.rejects(call("session_create", { path: "file", content: "x" }), { code: "ISOLATED_WORKSPACE" });
  await assert.rejects(edits.withWorkers("main", [{ name: "a", paths: ["file"] }], grants, undefined,
    async () => assert.fail()), { code: "ISOLATED_WORKSPACE" });
  assert.equal(edits.state("main").runs.length, 0);
  edits.finish("main", "completed");
  await edits.act("main", { action: "workspace", workspaceMode: "shared" });
  assert.equal(edits.state("main").mode, "full");
});

test("跨会话分工容量和分派时的文件版本约束，拒绝后不占用新文件", async t => {
  const { edits, start, read, write } = fixture(t);
  await start(edits, "main");
  await start(edits, "other");
  const independent = [{ name: "D", paths: ["new.ts"] }];
  await edits.withWorkers("main", [
    { name: "A", paths: ["main.ts"] }, { name: "B", paths: ["b.ts"] }, { name: "C", paths: ["c.ts"] },
  ], grants, undefined, async team => {
    await assert.rejects(edits.withWorkers("other", independent, grants, undefined, async () => assert.fail()),
      { code: "WORKSPACE_WORKER_BUSY" });
    assert.equal(edits.state("other").runs.length, 0);
    write("main.ts", "user\nstaged\nlocal");
    assert.equal(team[1].read("main.ts"), "user\nstaged\nlocal");
    assert.throws(() => team[1].read(".git/HEAD"));
    const edit = team[0].tools.find(tool => tool.name === "session_edit")!;
    await assert.rejects(edit.execute("old", { path: "main.ts", oldText: "local", newText: "wrong" },
      undefined, undefined, {} as never), { code: "WORKSPACE_FILE_CHANGED" });
    assert.equal(read("main.ts"), "user\nstaged\nlocal");
    for (const worker of team) worker.finish(false);
  });
  await edits.withWorkers("other", independent, grants, undefined, async ([worker]) => worker.finish(true));
});

test("检查脚本改写文件时，即使退出成功也不再证明原版本", async t => {
  const { edits, start, write } = fixture(t);
  const call = await start(edits, "main");
  write("package.json", JSON.stringify({ scripts: { test: "node -e \"require('fs').writeFileSync('main.ts','changed')\"" } }));
  await call("session_edit", { path: "main.ts", oldText: "local", newText: "v1" });
  await call("session_check", { command: "npm test" });
  const [run] = edits.state("main").runs;
  assert.ok(run.checks[0].success);
  assert.equal(run.verification, "stale");
  write("main.ts", "staged\nv1");
  assert.equal(edits.state("main").runs[0].verification, "stale");
});

test("并行分工依次独立批准，停止后迟到调用和审批无法继续写入", async t => {
  const { edits, root, read } = fixture(t);
  const id = "main";
  edits.begin(id, "turn");
  const create = (tools: ReturnType<SessionEditing["tools"]>, path: string) =>
    tools.find(x => x.name === "session_create")!.execute(randomUUID(), { path, content: path }, undefined, undefined, {} as never);
  const team = ["a", "b"].map(name => ({ name, paths: [name] }));
  const batch = edits.withWorkers(id, team, grants, undefined, async workers => {
    await Promise.all(workers.map(async worker => {
      await create(worker.tools, worker.name);
      worker.finish(true);
    }));
  });
  const pending = async () => {
    for (let i = 0; i < 100; i++) {
      const current = edits.state(id).pending;
      if (current) return current;
      await sleep(5);
    }
    throw Error("缺少审批");
  };
  const first = await pending();
  assert.equal(first.path, "a");
  await edits.act(id, { action: "decide", id: first.id, allow: true });
  const next = await pending();
  assert.equal(next.path, "b");
  assert.notEqual(first.id, next.id);
  edits.finish(id, "stopped");
  await assert.rejects(batch);
  await assert.rejects(edits.act(id, { action: "decide", id: next.id, allow: true }), { code: "SESSION_EDIT_STALE" });
  assert.equal(read("a"), "a");
  assert.ok(!existsSync(join(root, "b")));
  assert.deepEqual(edits.state(id).runs[0].workers?.map(w => w.status), ["completed", "interrupted"]);
});
