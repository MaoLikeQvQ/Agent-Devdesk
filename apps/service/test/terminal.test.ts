import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { once } from "node:events";
import { request } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { IPty } from "node-pty";
import type { TerminalHandle, TerminalOutput, TerminalScope } from "@agent-devdesk/contracts";
import { createApi } from "../src/http/api.js";
import { Store as EngineStore } from "../src/engine/store.js";
import { taskFixture } from "../tests/helpers.js";
import { Store } from "../src/storage/store.js";
import { TerminalSession } from "../src/terminal/session.js";
import { Workflow } from "../src/workflow/workflow.js";

const headers = { origin: "tauri://localhost", authorization: "Bearer fixture" };
const options = { profile: "shell", size: { cols: 100, rows: 28 }, taskId: null, revision: 0, confirmed: true };
const unix = { skip: process.platform === "win32" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

async function fixture(t: TestContext, authenticated = true) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "devdesk-terminal-")));
  const data = join(root, "data");
  const path = join(root, "project with spaces");
  mkdirSync(data);
  mkdirSync(path);
  const store = new Store(join(data, "data.sqlite"));
  const workflow = new Workflow(store, data);
  const app = createApi(workflow, authenticated ? "fixture" : undefined);
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await app.ready();
  const project = await workflow.registerProject(path);
  const scope = { sessionId: store.ensureMain(project.id).id, projectId: project.id };
  const post = (url: string, payload: object) => app.inject({ url, method: "POST", headers, payload });
  const send = (action: string, payload: object) => post("/api/terminal/" + action, { scope, ...payload });
  const open = async (owner: TerminalScope = scope, overrides: object = {}) => {
    const response = await send("open", { ...options, scope: owner, ...overrides });
    assert.equal(response.statusCode, 200, response.body);
    const handle = response.json<TerminalHandle>();
    const target = { scope: owner, id: handle.id };
    let sequence = 0;
    let cursor = 0;
    const control = async (data: string, cols?: number, rows?: number) => {
      const reply = await send("control", { ...target, sequence: ++sequence, data, size: cols && rows ? { cols, rows } : undefined });
      assert.equal(reply.statusCode, 200, reply.body);
    };
    const until = async (pattern?: RegExp) => {
      let text = "";
      const timeout = AbortSignal.timeout(16_000);
      do {
        const reply = await send("read", { ...target, cursor });
        assert.equal(reply.statusCode, 200, reply.body);
        const output = reply.json<TerminalOutput>();
        assert.equal(output.cursor, cursor + output.output.length);
        cursor = output.cursor;
        text += output.output;
        if (pattern?.test(text) || output.exit) return { text, exit: output.exit };
        if (timeout.aborted) assert.fail("No PTY response matching " + (pattern?.source ?? "process exit"));
      } while (true);
    };
    return { ...target, handle, control, until, close: () => send("close", target) };
  };
  return { app, data, path, store, workflow, project, scope, post, send, open };
}

test("terminal requires the local window, authenticated connection, registered project and active Main", async t => {
  const { app, scope, send, store } = await fixture(t);
  const auth = (custom: Record<string, string>, remoteAddress = "127.0.0.1") => app.inject({
    method: "POST", url: "/api/terminal/targets", payload: { scope }, headers: custom, remoteAddress,
  });
  assert.equal((await auth({ origin: headers.origin })).statusCode, 401);
  assert.equal((await auth({ authorization: headers.authorization })).statusCode, 403);
  assert.equal((await auth({ ...headers, origin: "https://foreign.example" })).statusCode, 403);
  assert.equal((await auth({ ...headers, host: "foreign.example" })).statusCode, 403);
  assert.equal((await auth({ ...headers, "x-forwarded-for": "192.0.2.1" })).statusCode, 403);
  assert.equal((await auth(headers, "192.0.2.2")).statusCode, 403);
  assert.equal((await auth(headers)).statusCode, 200);
  assert.equal((await send("open", { ...options, confirmed: false })).statusCode, 400);
  assert.equal((await send("open", { ...options, cwd: "/" })).statusCode, 400);
  assert.equal((await send("open", { ...options, command: "pwd" })).statusCode, 400);
  assert.equal((await send("open", { ...options, taskId: "foreign", revision: 1 })).statusCode, 409);
  const session = store.createSession(null);
  assert.equal((await send("targets", { scope: { ...scope, sessionId: session.id } })).statusCode, 409);
  assert.equal((await send("targets", { scope: { projectId: null, sessionId: session.id } })).statusCode, 400);
  store.setSessionArchived(scope.sessionId, true);
  assert.equal((await send("targets", {})).statusCode, 409);
});

test("tokenless development accepts only the local development window", async t => {
  const { app, scope } = await fixture(t, false);
  const request = (origin: string) => app.inject({
    method: "POST", url: "/api/terminal/targets", payload: { scope }, headers: { origin },
  });
  assert.equal((await request("tauri://localhost")).statusCode, 403);
  assert.equal((await request("http://127.0.0.1:1420")).statusCode, 200);
});

test("real shell exposes a TTY, scopes control, resizes, receives Ctrl+C and reports exit", unix, async t => {
  const { open, path, project, store, scope, send, post } = await fixture(t);
  const shell = await open();
  assert.equal(shell.handle.target.cwd, path);
  const id = shell.id;
  const other = { ...scope, sessionId: store.createSession(project.id).id };
  assert.equal((await send("read", { scope: other, id, cursor: 0 })).statusCode, 404);
  assert.equal((await send("close", { scope: other, id })).statusCode, 404);
  assert.equal((await post("/api/projects/" + project.id + "/remove", {})).statusCode, 409);
  await shell.control('test -t 0 && test -t 1 && printf "\\033[31mPTY:%s\\033[0m\\n" "$PWD"; stty size\r', 112, 35);
  const output = await shell.until(/35 112/);
  assert.ok(output.text.includes("\x1b[31mPTY:" + path + "\x1b[0m"));
  assert.match(output.text, /35 112/);
  assert.equal((await send("control", { id, sequence: 1, data: "echo DUPLICATE\r" })).statusCode, 409);
  assert.equal((await send("read", { id, cursor: 0 })).statusCode, 409);
  // The foreground program emits readiness only after installing its signal
  // handler. Sending Ctrl+C before a shell has started sleep is racy under load.
  const script = 'process.on("SIGINT",()=>{ console.log("INT_" + "OK"); process.exit(7) });' +
    'console.log("SLEEP_" + "NOW"); setInterval(()=>{}, 1000)';
  await shell.control("exec node -e '" + script + "'\r");
  assert.match((await shell.until(/SLEEP_NOW/)).text, /SLEEP_NOW/);
  await shell.control("\x03");
  const next = await shell.until();
  assert.match(next.text, /INT_OK/);
  assert.doesNotMatch(next.text, /DUPLICATE/);
  assert.equal(next.exit?.exitCode, 7);
  assert.equal((await shell.close()).statusCode, 200);
  assert.equal((await shell.close()).statusCode, 200);
  assert.equal((await send("control", { id, sequence: 6, data: "\r" })).statusCode, 404);
});

test("worktree start verifies ownership, branch, revision and canonical directory", unix, async t => {
  const { path, project, data, store, workflow, open, send } = await fixture(t);
  git(path, "init", "--quiet", "-b", "main");
  git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
  const task = workflow.createTask(project, { title: "终端任务", goal: "工作树验证" });
  const worktree = join(data, "worktrees", task.id);
  mkdirSync(join(data, "worktrees"));
  git(path, "worktree", "add", "-b", "agent-devdesk/" + task.id, worktree);
  store.saveTask({ ...task, worktree });
  const expected = { taskId: task.id, revision: 1 };
  assert.equal((await send("targets", {})).json().at(-1).cwd, worktree);
  assert.equal((await send("open", { ...options, ...expected, revision: 99 })).statusCode, 409);
  const shell = await open(undefined, expected);
  await shell.control("pwd\r");
  assert.ok((await shell.until(/worktrees\//)).text.includes(worktree));
  store.saveTask({ ...task, worktree, goalVersion: 2 });
  assert.equal((await send("control", { id: shell.id, sequence: 2, data: "pwd\r" })).statusCode, 409);
  store.saveTask({ ...task, worktree });
  git(worktree, "switch", "-c", "different");
  assert.equal((await send("open", { ...options, ...expected })).statusCode, 409);
  const link = worktree + "-v1";
  symlinkSync(path, link);
  store.saveTask({ ...task, worktree: link });
  assert.equal((await send("targets", {})).json().length, 1);
  assert.equal((await send("open", { ...options, ...expected })).statusCode, 409);
});

test("engine terminal belongs to one runtime, participates in stop confirmation and releases its PTY", unix, async t => {
  const { path, project, open, post, send } = await fixture(t);
  git(path, "init", "--quiet", "-b", "main");
  const engine = "/api/projects/" + project.id + "/engine";
  const first = await post(engine, {});
  assert.equal(first.statusCode, 200, first.body);
  const { id, runtimeId } = first.json();
  const base = "/api/v2/projects/" + id;
  const session = (await post(base + "/sessions", { name: "终端" })).json();
  const scope = { projectId: id, sessionId: session.id, runtimeId };
  assert.equal((await send("targets", {})).statusCode, 409);
  assert.equal((await send("targets", { scope: { ...scope, runtimeId: "stale" } })).statusCode, 409);
  const shell = await open(scope);
  assert.equal(shell.handle.target.cwd, path);
  await shell.control('printf "\\nSHELL_%s\\n" "$$"\r');
  const pid = Number((await shell.until(/SHELL_\d+/)).text.match(/SHELL_(\d+)/)?.[1]);
  assert.ok(pid > 1);
  assert.equal((await post(base + "/stop", { confirmed: false })).statusCode, 409);
  assert.equal((await post(base + "/stop", { confirmed: true })).statusCode, 200);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal((await send("read", { id: shell.id, scope, cursor: 0 })).statusCode, 404);
  assert.notEqual((await post(engine, {})).json().runtimeId, runtimeId);
  assert.equal((await send("targets", { scope })).statusCode, 409);
});

test("engine worktree is resolved from the active non-trashed task, never the caller path", unix, async t => {
  const { path, data, project, open, post, send } = await fixture(t);
  git(path, "init", "--quiet", "-b", "main");
  git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture");
  const engine = "/api/projects/" + project.id + "/engine";
  const { id } = (await post(engine, {})).json();
  const base = "/api/v2/projects/" + id;
  const session = (await post(base + "/sessions", { name: "工作树" })).json();
  assert.equal((await post(base + "/stop", { confirmed: true })).statusCode, 200);

  const taskId = "T-aabbccddeeff";
  const worktree = join(path, ".agent-devdesk", "worktrees", taskId);
  git(path, "worktree", "add", "-b", "codex/" + taskId.toLowerCase(), worktree);
  // Seed the stopped temporary project exactly like an existing saved task.
  const database = new EngineStore(join(data, "engine", "projects", id, "pidone.sqlite"));
  try {
    database.insertTask(taskFixture(database, { id: taskId, worktree, status: "paused", originMainSessionId: session.id }));
    database.insertTask(taskFixture(database, { worktree, status: "paused", deletedAt: new Date().toISOString() }));
  } finally { database.close(); }
  const { runtimeId } = (await post(engine, {})).json();
  const scope = { projectId: id, sessionId: session.id, runtimeId };
  const targets = (await send("targets", { scope })).json();
  assert.deepEqual(targets.map((target: { taskId: string | null }) => target.taskId), [null, taskId]);
  const shell = await open(scope, { taskId, revision: 1 });
  assert.equal(shell.handle.target.cwd, worktree);
  await shell.control("pwd\r");
  assert.ok((await shell.until(/worktrees\//)).text.includes(worktree));
  assert.equal((await shell.close()).statusCode, 200);
  git(worktree, "switch", "-c", "different");
  assert.equal((await send("open", { ...options, scope, taskId, revision: 1 })).statusCode, 409);
});

test("Pi TUI starts on explicit request without a model prompt or project extensions", unix, async t => {
  const { open } = await fixture(t);
  const pi = await open(undefined, { profile: "pi" });
  assert.equal(pi.handle.program, "Pi TUI");
  const screen = await pi.until(/(?:\/login|providers\.md|authentication|model available|No models|API key)/i);
  assert.match(screen.text, /(?:\/login|providers\.md|authentication|model available|No models|API key)/i);
  assert.equal(screen.exit, undefined);
  assert.equal((await pi.close()).statusCode, 200);
});

test("closing after a cancelled terminal read drops speculative sockets and drains accepted requests", async t => {
  const { app, scope } = await fixture(t);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const accepted = once(app.server, "connection");
  const spare = createConnection(Number(new URL(address).port), "127.0.0.1");
  const handled = once(app.server, "request");
  const payload = JSON.stringify({ scope });
  const pending = request(address + "/api/terminal/targets", {
    method: "POST", agent: false, headers: { ...headers, "content-type": "application/json" },
  });
  const result = once(pending, "response").then(([response]) => {
    response.resume();
    return response.statusCode;
  });
  try {
    await accepted;
    pending.write(payload.slice(0, -1));
    await handled;
    const closed = app.close();
    const guard = AbortSignal.timeout(2_000);
    // An HTTP client can reconnect after cancellation without sending a new request.
    await once(spare, "close", { signal: guard });
    pending.end(payload.slice(-1));
    assert.equal(await result, 200);
    await closed;
  } finally {
    spare.destroy();
    pending.destroy();
    await result.catch(() => {});
  }
});

test("service shutdown reclaims a foreground job even if it ignores hangup", unix, async t => {
  const { app, open } = await fixture(t);
  const shell = await open();
  await shell.control("/bin/sh -c 'trap \"\" HUP TERM; printf \"\\nCHILD_%s\\n\" \"$$\"; sleep 60; : ' \r");
  const pid = Number((await shell.until(/CHILD_\d+/)).text.match(/CHILD_(\d+)/)?.[1]);
  assert.ok(pid > 1);
  await app.close();
  for (let count = 0; count < 30; count++) {
    try { process.kill(pid, 0); } catch { return; }
    await delay(20);
  }
  assert.fail("foreground process survived terminal shutdown");
});

test("slow output pauses the PTY, acknowledges consumed text, preserves Unicode and resumes", async () => {
  let data!: (text: string) => void;
  let done!: (result: { exitCode: number }) => void;
  let paused = false;
  const pty = {
    onData(callback: typeof data) { data = callback; },
    onExit(callback: typeof done) { done = callback; },
    pause() { paused = true; }, resume() { paused = false; },
  } as unknown as IPty;
  const session = new TerminalSession({ projectId: "a", sessionId: "b" }, pty, () => {});
  const heartbeat = await session.read(0, AbortSignal.timeout(500), true);
  assert.equal(heartbeat.output, "");
  assert.equal(heartbeat.cursor, 0);
  const text = "z".repeat(65535) + "🌱" + "字".repeat(200_000);
  data(text);
  assert.equal(paused, true);
  let result = "";
  while (result.length < text.length) {
    const block = await session.read(result.length, new AbortController().signal);
    assert.equal(block.output.isWellFormed(), true);
    result += block.output;
  }
  assert.equal(result, text);
  assert.equal(paused, false);
  done({ exitCode: 0 });
  await session.close();
});
