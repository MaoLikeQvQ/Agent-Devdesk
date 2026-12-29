import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { EditRun, SessionEdits } from "@agent-devdesk/contracts/engine/session-edits.js";
import type { AgentInput } from "../src/agent/agent.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { SessionEditing } from "../src/workspace/session-edits.js";
import { sessionCommand, sessionScope } from "../src/workspace/session-policy.js";

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "等待会话状态超时");
    await sleep(15);
  }
}

function fixture(t: TestContext, behavior: (run: (name: string, args: object) => Promise<unknown>, input: AgentInput) => Promise<void>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-edit-")));
  const root = join(dir, "repo"), data = join(dir, "data");
  mkdirSync(root);
  mkdirSync(data);
  const store = new Store(join(data, "store.sqlite"));
  store.setModel({ ...store.model(), modelId: "test", baseUrl: "http://127.0.0.1:9/v1" });
  const project = store.saveProject({ id: randomUUID(), name: "示例", branch: "main", path: root });
  const id = store.ensureMain(project.id).id;
  const workflow = new Workflow(store, data, { browser: async () => { throw new Error("Unexpected browser"); }, agent: async (input, signal) => {
    await behavior(async (name, args) => {
      const tool = input.extraTools?.find(item => item.name === name);
      assert.ok(tool, name);
      return tool.execute(randomUUID(), args, signal, undefined, {} as Parameters<typeof tool.execute>[4]);
    }, input);
    return "已处理";
  } });
  const app = createApi(workflow);
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = "/api/sessions/" + id;
  const post = (action: object, endpoint = "/edits") => app.inject({ method: "POST", url: url + endpoint, payload: action });
  const send = async () => assert.equal((await post({ text: "修改样式" }, "/messages")).statusCode, 200);
  const state = () => workflow.discussions.edits.state(id);
  const idle = () => until(() => !workflow.discussions.busySessionIds().includes(id));
  return { app, root, post, send, idle, state, store, url, workflow, id };
}

test("Main Git view is opt-in, scoped to registered projects and never creates edit records", async t => {
  const f = fixture(t, async () => assert.fail("unexpected agent"));
  const url = f.url + "/edits/git";
  assert.deepEqual((await f.app.inject(url)).json(), { workspace: null });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.root });
  git("init", "-q", "-b", "main");
  writeFileSync(join(f.root, "one.txt"), "staged\n");
  git("add", "one.txt");
  writeFileSync(join(f.root, "one.txt"), "unstaged\n");
  const response = await f.app.inject(url);
  assert.match(String(response.headers["cache-control"]), /no-store/);
  assert.deepEqual(response.json().workspace.files, [{ path: "one.txt", staged: "A", unstaged: "M" }]);
  const patch = url + "/diff?path=one.txt&branch=main&head=&layer=";
  assert.match((await f.app.inject(patch + "staged")).json().diff, /\+staged/);
  assert.match((await f.app.inject(patch + "unstaged")).json().diff, /\+unstaged/);
  assert.equal((await f.app.inject(url + "?root=other")).statusCode, 400);
  const other = f.store.createSession(null);
  assert.equal((await f.app.inject(`/api/sessions/${other.id}/edits/git`)).statusCode, 403);
  assert.deepEqual(f.state().runs, []);
});

test("workspace preferences are session-local, independent from access grants and enforced by the service", async t => {
  const f = fixture(t, async (run, input) => {
    assert.match(input.prompt, /已选择隔离工作区/);
    await assert.rejects(run("session_create", { path: "reject.txt", content: "x" }), { code: "ISOLATED_WORKSPACE" });
  });
  const before = await f.app.inject({ url: f.url + "/edits" });
  assert.equal(before.json().workspaceMode, "shared");
  assert.equal((await f.post({ action: "workspace", workspaceMode: "invalid" })).statusCode, 400);
  const result = await f.post({ action: "workspace", workspaceMode: "isolated" });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().workspaceMode, "isolated");
  assert.equal(result.json().mode, "ask");
  assert.equal((await f.post({ action: "mode", mode: "full" })).json().workspaceMode, "isolated");
  const other = f.store.createSession(f.store.session(f.id).projectId!);
  assert.equal((await f.app.inject({ url: "/api/sessions/" + other.id + "/edits" })).json().workspaceMode, "shared");
  await f.send();
  await f.idle();
  assert.equal(f.store.mainDetail(f.id).messages.at(-1)?.text, "已处理");
  assert.equal(existsSync(join(f.root, "reject.txt")), false);
  assert.equal(f.store.tasks().length, 0);
});

test("project Main writes after one exact approval, exposes a scoped diff and undoes only its turn", async t => {
  const f = fixture(t, async run => { await run("session_edit", { path: "a.css", oldText: "red", newText: "blue" }); });
  const file = join(f.root, "a.css");
  writeFileSync(file, "/* User */\ncolor: red;\n");
  assert.equal((await f.app.inject({ url: f.url + "/edits" })).json<SessionEdits>().mode, "ask");
  await f.send();
  await until(() => !!f.state().pending);
  const { pending } = f.state();
  assert.match(pending!.preview!.diff, /\+color: blue/);
  assert.match(readFileSync(file, "utf8"), /red/);
  assert.equal((await f.post({ action: "mode", mode: "full" })).statusCode, 409);
  const decision = { action: "decide", id: pending!.id, allow: true };
  assert.equal((await f.post(decision)).statusCode, 200);
  await f.idle();
  assert.equal((await f.post(decision)).statusCode, 409);
  assert.equal(readFileSync(file, "utf8"), "/* User */\ncolor: blue;\n");
  const [run] = f.state().runs;
  assert.equal(run.status, "completed");
  assert.equal(run.messageId, f.store.mainDetail(f.id).messages[0].id);
  assert.equal(f.store.tasks().length, 0);
  const patch = await f.app.inject({ url: f.url + "/edits/diff?path=a.css&runId=" + run.id });
  assert.match(patch.json().diff, /-color: red/);
  assert.equal((await f.post({ action: "undo", runId: run.id })).statusCode, 200);
  assert.equal(readFileSync(file, "utf8"), "/* User */\ncolor: red;\n");
  assert.deepEqual(f.state().files, []);
  const ungrouped = f.store.createSession(null);
  assert.equal((await f.app.inject({ url: "/api/sessions/" + ungrouped.id + "/edits" })).statusCode, 403);
});

test("full access executes even large changes, project scripts and custom commands without approval, tracking only tool writes", async t => {
  const f = fixture(t, async run => {
    for (let i = 0; i < 4; i++) await run("session_create", { path: i + ".ts", content: "// line\n".repeat(35) });
    await run("session_create", { path: "package.json", content: JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }) });
    await run("session_check", { command: "npm test" });
    await run("session_check", { command: "node -e \"require('node:fs').writeFileSync('other.txt','demo-output')\"" });
  });
  assert.equal((await f.post({ action: "mode", mode: "full" })).statusCode, 200);
  await f.send();
  await f.idle();
  const [run] = f.state().runs;
  assert.equal(run.status, "completed");
  assert.equal(run.files.length, 5);
  assert.match(run.reason!, /5 个文件/);
  assert.equal(run.checks.length, 2);
  assert.ok(run.checks.every(item => item.success));
  assert.doesNotMatch(JSON.stringify(f.state()), /demo-output/);
  assert.equal((await f.post({ action: "undo", runId: run.id })).statusCode, 200);
  assert.equal(existsSync(join(f.root, "package.json")), false);
  assert.equal(readFileSync(join(f.root, "other.txt"), "utf8"), "demo-output");
  assert.equal(f.store.tasks().length, 0);
});

test("unrelated successful commands preserve the failed turn and its redacted evidence in the next prompt", async t => {
  const prompts: string[] = [];
  const f = fixture(t, async (run, input) => {
    prompts.push(input.prompt);
    if (prompts.length > 1) return;
    await run("session_check", { command: 'node -e "process.exit(17)"' });
    for (let i = 0; i < 5; i++) await run("session_check", { command: "node --version" });
  });
  await f.post({ action: "mode", mode: "full" });
  await f.send();
  await f.idle();
  const [run] = (await f.app.inject({ url: f.url + "/edits" })).json<SessionEdits>().runs;
  assert.deepEqual(run.checks.map(check => check.exitCode), [17, 0, 0, 0, 0, 0]);
  assert.equal(run.status, "failed");
  await f.send();
  await f.idle();
  assert.match(prompts[1], /上轮未完成/);
  assert.match(prompts[1], /"exitCode":17/);
  assert.doesNotMatch(JSON.stringify([run, prompts[1]]), /process\.exit|node --version/);
});

test("each failed check needs its own successful retry before the final files are verified", async t => {
  const verification: EditRun["verification"][] = [];
  const custom = `node -e "require('node:fs').accessSync('fixed.txt')"`;
  const f = fixture(t, async run => {
    await run("session_create", { path: "start.txt", content: "start" });
    await run("session_check", { command: custom });
    await run("session_check", { command: "npm test" });
    await run("session_check", { command: "npm run lint" });
    verification.push(f.state().runs[0].verification);
    await run("session_create", { path: "fixed.txt", content: "fixed" });
    await run("session_check", { command: custom });
    await run("session_check", { command: "npm run lint" });
    verification.push(f.state().runs[0].verification);
    await run("session_check", { command: "npm test" });
  });
  writeFileSync(join(f.root, "package.json"), JSON.stringify({ scripts: { test: custom, lint: "node --version" } }));
  await f.post({ action: "mode", mode: "full" });
  await f.send();
  await f.idle();
  const [run] = f.state().runs;
  assert.deepEqual(run.checks.map(check => check.success), [false, false, true, true, true, true]);
  assert.deepEqual(verification, ["unchecked", "unchecked"]);
  assert.equal(run.status, "completed");
  assert.equal(run.verification, "current");
  assert.doesNotMatch(f.workflow.discussions.edits.prompt(f.id), /上轮未完成/);
});

test("smart mode combines changed lines and distinct files, rejection and stop leave prior writes intact", async t => {
  const f = fixture(t, async run => {
    for (let i = 0; i < 4; i++) await run("session_create", { path: i + ".css", content: "a{}\n".repeat(30) });
  });
  assert.equal((await f.post({ action: "mode", mode: "smart" })).statusCode, 200);
  await f.send();
  await until(() => !!f.state().pending);
  const { pending } = f.state();
  assert.match(pending!.reason!, /4 个文件.*120 行/);
  assert.equal(f.state().files.length, 3);
  assert.equal((await f.post({ action: "decide", id: pending!.id, allow: false })).statusCode, 200);
  await f.idle();
  assert.equal(f.state().runs[0].status, "failed");
  assert.equal(existsSync(join(f.root, "3.css")), false);
  await f.post({ action: "undo", runId: f.state().runs[0].id });
  await f.send();
  await until(() => !!f.state().pending);
  const stale = f.state().pending!;
  await f.post({}, "/cancel");
  await f.idle();
  assert.equal(f.state().runs[1].status, "stopped");
  assert.equal((await f.post({ action: "decide", id: stale.id, allow: true })).statusCode, 409);
  assert.equal(f.state().files.length, 3);
});

test("Main cancels a quiet command and accepts another check in the same session", async t => {
  let attempt = 0;
  const f = fixture(t, async run => {
    const command = ++attempt === 1 ? `node -e "setTimeout(()=>{},8000)"` : "node --version";
    await run("session_check", { command });
  });
  await f.post({ action: "mode", mode: "full" });
  await f.send();
  await until(() => f.state().runs[0]?.status === "running");
  await sleep(150);
  const start = Date.now();
  await f.post({}, "/cancel");
  await f.idle();
  assert.ok(Date.now() - start < 3000);
  assert.equal(f.state().runs[0].status, "stopped");
  assert.deepEqual(f.state().runs[0].checks, []);
  assert.match(f.store.mainDetail(f.id).error!, /已停止/);
  await f.send();
  await f.idle();
  assert.equal(f.state().runs[1].status, "completed");
  assert.equal(f.state().runs[1].checks[0].exitCode, 0);
});

test("branch status uses the restricted Git runner and still waits for approval in ask mode", async t => {
  const command = "git status --short --branch";
  for (const mode of ["smart", "ask"] as const) {
    assert.deepEqual(sessionCommand(command, mode), {
      git: true, label: command, args: ["status", "--short", "--branch", "--ignore-submodules=all"],
    });
    assert.throws(() => sessionCommand(command + " && echo ignored", mode), { code: "SESSION_COMMAND_DENIED" });
  }
  const f = fixture(t, async run => { await run("session_check", { command }); });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: f.root });
  await f.send();
  await until(() => !!f.state().pending);
  const { pending } = f.state();
  assert.equal(pending!.command, command);
  assert.deepEqual(f.state().runs[0].checks, []);
  assert.equal((await f.post({ action: "decide", id: pending!.id, allow: true })).statusCode, 200);
  await f.idle();
  const [check] = f.state().runs[0].checks;
  assert.equal(check.command, command);
  assert.equal(check.exitCode, 0);
});

test("volume alone never splits delivery and untrusted commands require explicit full access", () => {
  const small = Array.from({ length: 7 }, (_, i) => ({ path: i + ".css", added: 1, deleted: 1 }));
  assert.equal(sessionScope(small, small[1]).broad, false);
  assert.equal(sessionScope([], { path: "large.ts", added: 300 }).broad, false);
  assert.equal(sessionScope(small, { path: "1.css", added: 108 }).files, 7);
  assert.equal(sessionScope(small, { path: "1.css", added: 108 }).broad, true);
  for (const mode of ["smart", "ask"] as const) {
    assert.throws(() => sessionCommand("pnpm test && echo ignored", mode), { code: "SESSION_COMMAND_DENIED" });
    assert.throws(() => sessionCommand("git commit -am test", mode), { code: "SESSION_COMMAND_DENIED" });
  }
});

test("restart preserves the user's mode and prior changes but never resumes an operation or shares approval", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-restart-")));
  const data = join(root, "state");
  mkdirSync(data);
  const db = join(data, "state.db");
  let store = new Store(db);
  t.after(() => { if (store.db.open) store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const open = () => new SessionEditing(store.db, [data], () => ({ root, busy: false }), store.localCommands);
  let edits = open();
  assert.deepEqual(edits.tools("one", ["read"]), []);
  await edits.act("one", { action: "mode", mode: "full" });
  assert.equal(edits.state("other").mode, "ask");
  const [create] = edits.tools("one", ["write"]);
  const addFile = () => create.execute("create", { path: "file.md", content: "text" }, undefined, undefined, {} as never);
  await assert.rejects(addFile, { code: "SESSION_EDIT_STALE" });
  edits.begin("one", "message-1");
  await addFile();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "node --version" } }));
  const check = edits.tools("one", ["write"]).find(tool => tool.name === "session_check")!;
  await check.execute("test", { command: "npm test" }, undefined, undefined, {} as never);
  assert.equal(edits.state("one").runs[0].verification, "current");
  await check.execute("fail", { command: 'node -e "process.exit(1)"' }, undefined, undefined, {} as never);
  assert.equal(edits.state("one").runs[0].verification, "unchecked");
  store.db.close();
  store = new Store(db);
  edits = open();
  const state = edits.state("one");
  assert.equal(state.mode, "full");
  assert.equal(state.runs[0].status, "interrupted");
  assert.equal(state.runs[0].verification, "unchecked");
  assert.deepEqual(state.runs[0].checks.map(check => check.success), [true, false]);
  assert.equal(state.pending, undefined);
  assert.match(edits.prompt("one"), /file.md/);
  const undo = { action: "undo" as const, runId: state.runs[0].id };
  await assert.rejects(edits.act("other", undo), { code: "SESSION_CHANGE_MISSING" });
  await edits.act("one", undo);
  assert.equal(existsSync(join(root, "file.md")), false);
});
