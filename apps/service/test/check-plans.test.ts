import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { CheckControl, CheckPlan } from "@agent-devdesk/contracts/engine/check-plans.js";
import Database from "better-sqlite3";
import { LocalCommands } from "../src/local-commands.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { explicitGraph, graph } from "../src/workspace/check-graph.js";
import { CheckStore } from "../src/workspace/check-store.js";
import { SessionEditing } from "../src/workspace/session-edits.js";

const request = "请一次建立项目检查计划：A 类型检查，B 测试，C 构建依赖 B。检查失败时保留结果，不改文件。";
const steps = explicitGraph(request)!;
const data = { steps };
const unix = { skip: process.platform === "win32" };
function operation(p: CheckPlan, action: CheckControl["action"], step?: string): CheckControl {
  return { operationId: randomUUID(), planId: p.id, version: p.version, action, step };
}

test("only a complete bounded DAG is accepted; unrelated conversation and single checks stay on the original path", () => {
  assert.equal(explicitGraph("如何建立项目检查计划：A 类型检查，B 测试"), undefined);
  assert.equal(explicitGraph("建立项目检查计划：A 测试"), undefined);
  assert.deepEqual(steps[2], { key: "C", kind: "build", dependsOn: ["B"] });
  for (const invalid of [[steps[0]], [steps[0], steps[0]], [steps[0], steps[2]],
    [{ ...steps[1], dependsOn: ["C"] }, steps[2]], [steps[0], { ...steps[1], dependsOn: ["A", "A"] }],
    [steps[0], { ...steps[1], command: "PRIVATE" }], [steps[0], { ...steps[1], kind: "shell" }]])
    assert.throws(() => graph({ steps: invalid }));
});

test("explicit plans accept independent horizontal spacing around dependency separators", () => {
  const expected = [
    { key: "A", kind: "typecheck", dependsOn: [] },
    { key: "B", kind: "test", dependsOn: [] },
    { key: "C", kind: "build", dependsOn: ["A", "B"] },
  ];
  const spacing = ["", " ", "\t", "\u3000", "  ", "\t\t", "\u3000\u3000", " \t\u3000 \t"];
  for (const left of spacing) {
    for (const right of spacing) {
      const input = `创建项目检查计划：A 类型检查，B 测试，C 构建依赖 A${left}、${right}B。`;
      assert.deepEqual(explicitGraph(input), expected, JSON.stringify(input));
    }
  }
  assert.deepEqual(explicitGraph("创建项目检查计划：A1 类型检查，B2 测试，C3 构建依赖 B2 、 A1。"), [
    { key: "A1", kind: "typecheck", dependsOn: [] },
    { key: "B2", kind: "test", dependsOn: [] },
    { key: "C3", kind: "build", dependsOn: ["B2", "A1"] },
  ]);
});

test("explicit plans reject empty dependency items and never join dependencies across lines", () => {
  for (const list of ["、B", "A、", "A、、B", "A、 \t\u3000、B", "A、 B、 ",
    "A\n、B", "A、\nB", "A\r\n、B", "A、\r\nB", "A\r、B", "A、\rB"]) {
    assert.equal(explicitGraph(`创建项目检查计划：A 类型检查，B 测试，C 构建依赖 ${list}。`), undefined, JSON.stringify(list));
  }
});

test("explicit plans preserve graph errors for duplicate or unknown dependencies, duplicate steps and cycles", () => {
  for (const body of ["A 类型检查，B 测试，C 构建依赖 A、 A", "A 类型检查，B 测试，C 构建依赖 A、 Z",
    "A 类型检查，A 测试", "A 类型检查依赖 B，B 测试依赖 A"]) {
    assert.throws(() => explicitGraph(`创建项目检查计划：${body}。`), { code: "INVALID_CHECK_GRAPH" }, body);
  }
});

test("questions, single commands and single steps do not create explicit plans", () => {
  for (const input of ["如何建立项目检查计划：A 类型检查，B 测试？", "pnpm test", "建立项目检查计划：A 测试"]) {
    assert.equal(explicitGraph(input), undefined, input);
  }
});

test("legacy SQLite rows survive incremental schema setup, expiration, close and reopen without manufacturing plans", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plan-legacy-")));
  const file = join(root, "old.sqlite"), now = new Date().toISOString();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = new Database(file);
  old.exec(`CREATE TABLE session_edit_runs(id TEXT PRIMARY KEY, root TEXT NOT NULL, session TEXT NOT NULL,
    messageId TEXT NOT NULL, startedAt TEXT NOT NULL, endedAt TEXT, status TEXT NOT NULL, checks TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE local_commands(id TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, detail TEXT NOT NULL)`);
  const check = { command: "git status --short", exitCode: 0, success: true };
  const insert = old.prepare("INSERT INTO session_edit_runs VALUES(?,?,'main','message',?,?,'completed',?)");
  insert.run("recent", root, now, now, JSON.stringify([check]));
  insert.run("expired", root, now, "2000-01-01T00:00:00Z", "[]");
  old.prepare("INSERT INTO local_commands VALUES('trace','main',?,?)").run(Date.now(), JSON.stringify({ output: "old" }));
  old.close();
  for (let i = 0; i < 2; i++) {
    const db = new Database(file);
    try {
      const local = new LocalCommands(db);
      const edits = new SessionEditing(db, [], () => ({ root, busy: false, project: "p", grants: ["write"] }), local);
      assert.deepEqual(edits.state("main").runs.map(r => r.checks), [[check]]);
      assert.deepEqual(local.read("main", "trace"), { output: "old" });
      assert.deepEqual(await edits.plans.list("main"), []);
      edits.close();
    } finally { db.close(); }
  }
});

// Put counters, synchronization files, and SQLite outside the project's inputs.
function fixture(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "plan-")));
  const root = join(tmp, "project"), bin = join(tmp, "bin"), dir = join(tmp, "data");
  for (const path of [root, bin, dir]) mkdirSync(path);
  const { PATH, HOME } = process.env;
  process.env.PATH = [bin, dirname(process.execPath), PATH].join(delimiter);
  process.env.HOME = tmp;
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env node
const fs = require('node:fs'), kind = process.argv[2];
fs.appendFileSync('../count', kind+'\\n');
console.log('PRIVATE-OUTPUT');
if (kind === 'test' && !fs.existsSync('../pass')) { console.error('PRIVATE-ERROR'); process.exitCode = 17; }
if (fs.existsSync('../hold')) {
  const timer = setInterval(() => { if (!fs.existsSync('../hold')) clearInterval(timer); }, 20);
  setTimeout(() => process.exit(2), 12000).unref();
}`, { mode: 0o755 });
  const store = new Store(join(dir, "data.sqlite"));
  const project = store.saveProject({ id: randomUUID(), path: root, name: "普通目录", branch: "" });
  const id = store.ensureMain(project.id).id;
  const other = store.createSession(project.id).id;
  const count = () => existsSync(join(tmp, "count")) ? readFileSync(join(tmp, "count"), "utf8").trim().split("\n") : [];
  t.after(() => {
    for (const [k, value] of Object.entries({ PATH, HOME })) {
      if (value === undefined) delete process.env[k]; else process.env[k] = value;
    }
    if (store.db.open) store.db.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  return { root, tmp, dir, id, other, store, project, count };
}
async function until(read: () => Promise<CheckPlan>, match: (p: CheckPlan) => boolean) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const p = await read();
    if (match(p)) return p;
    assert.ok(Date.now() < deadline, JSON.stringify(p));
    await delay(40);
  }
}

test("original Main: model disconnect, independent execution, one retry, local privacy and selective invalidation", unix, async t => {
  const { store, dir, project, root, tmp, id, other, count } = fixture(t);
  let calls = 0;
  store.setModel({ ...store.model(), modelId: "fixture", baseUrl: "http://127.0.0.1:9/v1" });
  const workflow = new Workflow(store, dir, { browser: async () => { throw new Error(); }, agent: async (input, signal) => {
    calls++;
    const tool = input.extraTools!.find(t => t.name === "session_check_plan")!;
    await tool.execute("one", data, signal, undefined, {} as never);
    await tool.execute("duplicate", data, signal, undefined, {} as never);
    throw new Error("模型断流");
  } });
  const app = createApi(workflow);
  // Run cleanup before removing the test data, even if an assertion fails.
  try {
    const { edits } = workflow.discussions;
    const base = `/api/sessions/${id}`;
    await edits.act(id, { action: "mode", mode: "full" });
    const send = await app.inject({ method: "POST", url: base + "/messages", payload: { text: "请完整检查类型和测试，测试通过才构建" } });
    assert.equal(send.statusCode, 200);
    const read = async () => (await edits.plans.list(id))[0];
    const failed = await until(read, p => !!p && p.steps[1].state === "failed");
    assert.deepEqual(count(), ["typecheck", "test"]);
    assert.equal(failed.steps[2].reason, "dependency");
    assert.equal(failed.steps[2].attempts.length, 0);
    assert.equal(failed.steps[1].attempts[0].exitCode, 17);
    assert.equal(failed.messageId, store.mainDetail(id).messages[0].id);
    const trace = failed.steps[1].attempts[0].id;
    const details = await app.inject({ url: `${base}/commands/${trace}` });
    assert.match(details.body, /PRIVATE-ERROR/);
    assert.equal((await app.inject({ url: `/api/sessions/${other}/commands/${trace}` })).statusCode, 404);
    assert.doesNotMatch(JSON.stringify([failed, store.mainDetail(id), edits.prompt(id)]), /PRIVATE-|pnpm test/);
    const retry = operation(failed, "retry", "B");
    assert.throws(() => edits.plans.control(other, retry));
    writeFileSync(join(tmp, "pass"), "");
    const post = () => app.inject({ method: "POST", url: base + "/edits/plans", payload: retry });
    const replies = await Promise.all([post(), post()]);
    assert.ok(replies.every(r => r.statusCode === 200));
    assert.throws(() => edits.plans.control(id, operation(failed, "retry", "B")));
    const passed = await until(read, p => p.report.passed);
    assert.deepEqual(passed.report.counts, { success: 3 });
    assert.equal(passed.report.tests, undefined);
    assert.equal(passed.steps[1].attempts.length, 2);
    assert.deepEqual(count(), ["typecheck", "test", "test", "build"]);
    writeFileSync(join(root, "vitest.config.ts"), "export default {};");
    const stale = await read();
    assert.equal(stale.report.passed, false);
    assert.deepEqual(stale.steps.map(s => s.attempts.at(-1)?.validity), ["valid", "stale", "stale"]);
    assert.equal(stale.steps[2].reason, "dependency");
    edits.plans.control(id, operation(stale, "retry", "B"));
    const partial = await until(read, p => p.steps[1].state === "success" && p.steps[1].attempts.length === 3);
    assert.equal(partial.steps[2].retryable, true);
    edits.plans.control(id, operation(partial, "retry", "C"));
    await until(read, p => p.report.passed);
    assert.deepEqual(count(), ["typecheck", "test", "test", "build", "test", "build"]);
    assert.equal(calls, 1);
    assert.equal(store.tasks(project.id).length, 0);
    assert.deepEqual(edits.state(id).runs, []);
  } finally { await app.close(); await workflow.close(); }
});

test("reopen tracks the existing process and adopts only its durable receipt; an old progress callback cannot overwrite a retry", unix, async t => {
  const { root, tmp, store, id, count } = fixture(t);
  const open = () => new SessionEditing(store.db, [], () => ({ root, project: "one", busy: false, grants: ["edit"] }), store.localCommands);
  let edits = open();
  await edits.act(id, { action: "mode", mode: "full" });
  const read = async () => (await edits.plans.list(id))[0];
  writeFileSync(join(tmp, "hold"), "");
  edits.plans.accept(id, "one", data);
  const running = await until(read, p => p.steps[0].state === "running" && count().length === 1);
  const attempt = running.steps[0].attempts[0].id;
  edits.close(); edits = open();
  const recovered = await read();
  assert.equal(recovered.reason, "restart");
  assert.equal(recovered.steps[0].attempts[0].id, attempt);
  assert.ok(["running", "unconfirmed"].includes(recovered.steps[0].state));
  const resume = operation(recovered, "resume");
  edits.plans.control(id, resume); edits.plans.control(id, resume);
  assert.deepEqual(count(), ["typecheck"]);
  rmSync(join(tmp, "hold"));
  await until(read, () => !!store.localCommands.checkReceipt(id, attempt));
  edits.close(); edits = open();
  const adopted = await read();
  assert.equal(adopted.steps[0].state, "success");
  assert.equal(adopted.intent, "paused");
  assert.deepEqual(count(), ["typecheck"]);
  edits.plans.control(id, operation(adopted, "resume"));
  const failure = await until(read, p => p.steps[1].state === "failed");
  const old = failure.steps[1].attempts[0];
  writeFileSync(join(tmp, "pass"), "");
  edits.plans.control(id, operation(failure, "retry", "B"));
  const passed = await until(read, p => p.report.passed);
  new CheckStore(store.db).progress(old.id, Date.now() + 60000);
  assert.deepEqual(await read(), passed);
  assert.deepEqual(count(), ["typecheck", "test", "test", "build"]);
  edits.close();
});

test("approval cannot outlive input changes, rejection, isolation, or a restart; legacy data stays readable", unix, async t => {
  const { root, store, id, count } = fixture(t);
  let grants = ["edit"];
  const open = () => new SessionEditing(store.db, [], () => ({ root, project: "project", busy: false, grants }), store.localCommands);
  const legacy = randomUUID();
  store.localCommands.start(id, legacy, "bash", "legacy", "pwd").finish({ exitCode: undefined, output: "old", failed: false, truncated: false });
  let edits = open();
  const read = async () => (await edits.plans.list(id))[0];
  const planId = edits.plans.accept(id, "user", data);
  assert.equal(edits.plans.accept(id, "user", data), planId);
  assert.throws(() => edits.plans.accept(id, "user", { steps: steps.slice(0, 2) }));
  const pending = await until(read, p => p.steps[0].state === "approval");
  assert.deepEqual(pending.steps[0].attempts, []);
  writeFileSync(join(root, "input.ts"), "new");
  edits.plans.control(id, operation(pending, "approve", "A"));
  const changed = await until(read, p => p.steps[0].state === "approval");
  assert.deepEqual(count(), []);
  edits.close(); edits = open();
  assert.equal((await read()).reason, "restart");
  assert.throws(() => edits.plans.control(id, operation(changed, "approve", "A")));
  const resume = operation(await read(), "resume");
  edits.plans.control(id, resume); edits.plans.control(id, resume);
  const next = await until(read, p => p.steps[0].state === "approval");
  grants = [];
  assert.throws(() => edits.plans.control(id, operation(next, "approve", "A")));
  grants = ["write"];
  edits.plans.control(id, operation(next, "deny", "A"));
  edits.close(); edits = open();
  assert.equal((await read()).intent, "denied");
  assert.throws(() => edits.plans.control(id, operation(next, "resume")));
  await edits.act(id, { action: "workspace", workspaceMode: "isolated" });
  assert.throws(() => edits.plans.control(id, operation(next, "retry", "A")));
  assert.throws(() => edits.plans.accept(id, "isolated", data));
  assert.equal(store.localCommands.read(id, legacy)?.output, "old");
  assert.deepEqual(count(), []);
  edits.close();
});

test("pause drains only the running child; repeated resume and stop do not replay, unknown launch keeps its slot", unix, async t => {
  const { root, tmp, store, id, count } = fixture(t);
  const open = () => new SessionEditing(store.db, [], () => ({ root, project: "one", busy: false, grants: ["write"] }), store.localCommands);
  let edits = open();
  const read = async () => (await edits.plans.list(id))[0];
  await edits.act(id, { action: "mode", mode: "full" });
  writeFileSync(join(tmp, "hold"), "");
  edits.plans.accept(id, "one", data);
  const running = await until(read, p => p.steps[0].state === "running" && count().length === 1);
  edits.plans.control(id, operation(running, "pause"));
  rmSync(join(tmp, "hold"));
  const paused = await until(read, p => p.steps[0].state === "success");
  assert.equal(paused.intent, "paused");
  assert.deepEqual(count(), ["typecheck"]);
  writeFileSync(join(tmp, "hold"), "");
  const resume = operation(paused, "resume");
  edits.plans.control(id, resume); edits.plans.control(id, resume);
  const second = await until(read, p => p.steps[1].state === "running" && count().length === 2);
  edits.plans.control(id, operation(second, "stop"));
  await until(read, p => p.steps[1].state === "stopped");
  edits.close(); edits = open();
  assert.equal((await read()).intent, "stopped");
  assert.deepEqual(count(), ["typecheck", "test"]);
  assert.throws(() => edits.plans.control(id, operation(second, "resume")));
  const unknown = edits.plans.accept(id, "crash", data);
  edits.close();
  new CheckStore(store.db).change(unknown, p => {
    p.steps[0].attempts.push({ id: randomUUID(), state: "starting", sequence: 1, timeoutMs: 500, validity: "unknown" });
  });
  edits = open();
  const unresolved = (await edits.plans.list(id))[1];
  edits.plans.control(id, operation(unresolved, "resume"));
  const after = (await edits.plans.list(id))[1];
  assert.equal(after.steps[0].state, "unconfirmed");
  assert.equal(after.steps[0].attempts[0].exitCode, undefined);
  assert.throws(() => edits.plans.control(id, operation(after, "retry", "A")));
  assert.deepEqual(count(), ["typecheck", "test"]);
  edits.close();
});
