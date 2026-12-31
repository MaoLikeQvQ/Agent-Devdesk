import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Task } from "@agent-devdesk/contracts";
import type { EditMode } from "@agent-devdesk/contracts/engine/session-edits.js";
import { git } from "../src/workspace/commands.js";
import { Store } from "../src/storage/store.js";
import { LeadTurn } from "../src/workflow/lead-turn.js";
import { sharedDiagnostics } from "../src/workflow/shared-diagnostics.js";

async function fixture(t: TestContext, paths: string[] = [], snapshot?: () => Promise<string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "diagnostics-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  await git(root, ["init", "-b", "main"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "fixture"]);
  const task: Task = {
    id: "id", projectId: "project", title: "test", goal: "test", status: "implementing", revision: 1, createdAt: "", updatedAt: "",
    workspaceMode: "shared", worktree: root, targetBranch: "main", baseSha: await git(root, ["rev-parse", "HEAD"]),
  };
  const controller = new AbortController();
  const records: unknown[] = [];
  let mode: EditMode = "smart";
  const options = {
    snapshot,
    changedPaths: () => paths,
    assertIdle: () => {}, editMode: () => mode, redact: (text: string) => text.replaceAll("PRIVATE", "***"),
    record: (details: unknown) => records.push(details),
  };
  assert.deepEqual(sharedDiagnostics({ ...task, workspaceMode: "isolated" }, controller.signal, options), []);
  for (const restricted of ["ask", "smart"] as const) {
    mode = restricted;
    assert.deepEqual(sharedDiagnostics(task, controller.signal, options).map(tool => tool.name), ["inspect_workspace"]);
  }
  mode = "full";
  const [inspect, targeted] = sharedDiagnostics(task, controller.signal, options);
  assert.notEqual(inspect.executionMode, "sequential");
  assert.equal(targeted.executionMode, "sequential");
  // A capability exposed before a downgrade must still check current permission.
  mode = "smart";
  const invoke = async (tool: typeof inspect, args: object) =>
    (await tool.execute("test", args, controller.signal, undefined, {} as never)).details;
  return { root, write, task, records, controller, full: () => { mode = "full"; }, inspect: () => invoke(inspect, {}),
    restrict: () => { mode = "smart"; },
    check: (args: object) => invoke(targeted, args) };
}

test("diagnostics report real Git states without touching the index, private paths or scripts", async t => {
  const f = await fixture(t);
  f.write("both spaces.ts", "a");
  await git(f.root, ["add", "both spaces.ts"]);
  f.write("both spaces.ts", "ab");
  f.write(".env", "private");
  f.write("new.ts", "c");
  const before = readFileSync(join(f.root, ".git/index"));
  assert.partialDeepStrictEqual(await f.inspect(), {
    head: f.task.baseSha, branch: "main", matchesBase: true, staged: ["both spaces.ts"], unstaged: ["both spaces.ts"],
    untracked: ["new.ts"], conflicts: [], omitted: 1,
  });
  assert.deepEqual(readFileSync(join(f.root, ".git/index")), before);
  await git(f.root, ["config", "filter.test.clean", "exit 1"]);
  await assert.rejects(f.inspect(), /过滤器/);
});

test("inspect suggests only current task tests and available checks without launching them", async t => {
  const paths = ["apps/service/src/workflow/dispatch.ts", "apps/service/test/dispatch.test.ts",
    "apps/web/src/features/settings/update.tsx", "apps/desktop/src-tauri/src/main.rs", "scripts/update-release.mjs",
    "apps/service/src/PRIVATE.ts", "apps/service/src/missing.ts", "apps/service/src/alias.ts"];
  const f = await fixture(t, paths);
  for (const dir of ["apps/service/test", "apps/service/tests", "apps/web/test", "apps/desktop/src-tauri"])
    mkdirSync(join(f.root, dir), { recursive: true });
  for (const file of ["apps/service/test/dispatch.test.ts", "apps/service/tests/dispatch.test.ts",
    "apps/web/test/update.test.ts", "apps/service/test/PRIVATE.test.ts", "apps/service/test/unrelated.test.ts",
    "apps/desktop/src-tauri/Cargo.toml"]) f.write(file, "");
  if (process.platform !== "win32")
    symlinkSync(join(f.root, "apps/service/test/unrelated.test.ts"), join(f.root, "apps/service/test/alias.test.ts"));
  assert.equal(Object.hasOwn(await f.inspect() as object, "suggestedChecks"), false);
  f.full();
  const tests = ["apps/service/test/dispatch.test.ts", "apps/service/tests/dispatch.test.ts", "apps/web/test/update.test.ts"]
    .map(file => ({ check: "test-file", file }));
  assert.deepEqual((await f.inspect() as { suggestedChecks: unknown[] }).suggestedChecks, tests);
  f.write("package.json", JSON.stringify({ scripts: { "test:update-release": "node --version" } }));
  f.write("apps/desktop/src-tauri/Cargo.lock", "");
  assert.deepEqual((await f.inspect() as { suggestedChecks: unknown[] }).suggestedChecks,
    [{ check: "cargo-check" }, { check: "test:update-release" }, ...tests]);
  f.task.baseSha = "outdated";
  assert.equal(Object.hasOwn(await f.inspect() as object, "suggestedChecks"), false);
  assert.deepEqual(f.records, []);
});

test("targeted tests require current permission and an allowed script or local test path, and preserve redacted failure output", async t => {
  const f = await fixture(t);
  f.write("package.json", JSON.stringify({ scripts: { typecheck: "node failure.cjs" } }));
  f.write("failure.cjs", "console.error('FAILED: PRIVATE'); process.exit(7)");
  await assert.rejects(f.check({ check: "typecheck" }), /未授权/);
  f.full();
  for (const args of [{ check: "test;rm" }, { check: "typecheck", command: "sh" }, { check: "test-file", file: "../outside.test.ts" },
    { check: "test-file", file: "apps/service/test/name.test.ts;command" }, { check: "test-file", file: "apps/service/src/a.test.ts" }])
    await assert.rejects(f.check(args));
  if (process.platform !== "win32") {
    mkdirSync(join(f.root, "apps/service/test"), { recursive: true });
    symlinkSync(join(f.root, "failure.cjs"), join(f.root, "apps/service/test/symlink.test.ts"));
    await assert.rejects(f.check({ check: "test-file", file: "apps/service/test/symlink.test.ts" }), /符号链接/);
  }
  assert.deepEqual(f.records, []);
  const failure = await f.check({ check: "typecheck" }) as { output: string };
  assert.partialDeepStrictEqual(failure, { phase: "diagnostic", success: false });
  assert.match(failure.output, /FAILED: \*\*\*/);
  assert.doesNotMatch(failure.output, /PRIVATE/);
  assert.deepEqual(f.records, [failure]);
  f.controller.abort();
  await assert.rejects(f.check({ check: "typecheck" }), /aborted/);
});

test("release diagnostics are permission checked and Cargo only runs against a locked desktop project", async t => {
  const f = await fixture(t);
  for (const check of ["test:update-release", "cargo-check", "cargo-test"])
    await assert.rejects(f.check({ check }), /未授权/);
  f.full();
  await assert.rejects(f.check({ check: "test:update-release" }), /未声明|ENOENT/);
  f.write("package.json", JSON.stringify({ scripts: { "test:update-release": "node --version" } }));
  assert.partialDeepStrictEqual(await f.check({ check: "test:update-release" }), { phase: "diagnostic", success: true });
  await assert.rejects(f.check({ check: "cargo-check", file: "apps/service/test/a.test.ts" }), /只有 test-file/);
  mkdirSync(join(f.root, "apps/desktop/src-tauri"), { recursive: true });
  f.write("apps/desktop/src-tauri/Cargo.toml", "");
  await assert.rejects(f.check({ check: "cargo-test" }), /Cargo.lock/);
});

test("reuse is opt-in, scoped to unchanged inputs, and never records a fresh receipt", async t => {
  let snapshot = "original";
  const f = await fixture(t, [], async () => snapshot);
  f.full();
  f.write("package.json", JSON.stringify({ scripts: { typecheck: "node --version", "test:web": "node --version" } }));
  const input = { check: "typecheck", cache: "reuse" };
  assert.partialDeepStrictEqual(await f.check(input), { success: true });
  const hit = await f.check(input) as { reused: boolean; sourceCompletedAt: string; sourceElapsedMs: number };
  assert.ok(hit.reused && hit.sourceCompletedAt && hit.sourceElapsedMs >= 0);
  assert.equal(f.records.length, 1);
  f.restrict();
  await assert.rejects(f.check(input), /未授权/);
  f.full();
  await f.check({ ...input, cache: "refresh" });
  await f.check({ ...input, check: "test:web" });
  snapshot = "different";
  await f.check(input);
  f.write("source.ts", "export {}");
  await f.check(input);
  await f.check({ check: "typecheck" });
  assert.equal(f.records.length, 6);
});

test("changed or unknown snapshots and failed commands never seed diagnostic reuse", async t => {
  let calls = 0;
  const f = await fixture(t, [], async () => {
    if (++calls > 4) throw new Error("no snapshot");
    return calls === 1 ? "before" : "after";
  });
  f.full();
  f.write("package.json", JSON.stringify({ scripts: { typecheck: "node --version", "test:web": "node missing.cjs" } }));
  for (let i = 0; i < 3; i++) {
    assert.partialDeepStrictEqual(await f.check({ check: "typecheck", cache: "reuse" }), { success: true });
  }
  for (let i = 0; i < 2; i++) {
    assert.partialDeepStrictEqual(await f.check({ check: "test:web", cache: "reuse" }), { success: false });
  }
  assert.equal(f.records.length, 5);
});

test("a resumed LeadTurn can request the latest matching diagnostic after reopening the store", async t => {
  const f = await fixture(t);
  const data = mkdtempSync(join(tmpdir(), "diagnostic-store-"));
  const db = join(data, "data.sqlite");
  let store = new Store(db);
  t.after(() => { store.db.close(); rmSync(data, { recursive: true, force: true }); });
  store.saveProject({ id: f.task.projectId, path: f.root, name: "test", branch: "main" });
  store.saveTask(f.task);
  store.saveProposal(f.task.id, { revision: 1, files: [], approvedAt: "ok" });
  f.write("package.json", JSON.stringify({ scripts: { typecheck: "node --version" } }));
  const signal = f.controller.signal;
  const run = async (cache: string) => {
    const lead = new LeadTurn(store, store.task(f.task.id), signal, async task => task, text => text,
      { data, editMode: () => "full", prepare: async task => task, verify: async task => task });
    const diagnostic = lead.tools().find(tool => tool.name === "run_targeted_check")!;
    const result = await diagnostic.execute("check", { check: "typecheck", cache }, signal, undefined, {} as never);
    return result.details as { reused?: boolean; success: boolean; output: string };
  };
  assert.equal((await run("resume")).success, true);
  store.db.close();
  store = new Store(db);
  const hit = await run("resume");
  assert.equal(hit.reused, true);
  assert.match(hit.output, /未执行/);
  assert.equal(store.events(f.task.id).filter(event => event.kind === "delivery.diagnostic").length, 1);
  assert.deepEqual(store.checks(f.task.id), []);
  store.event(f.task.id, "delivery.diagnostic_started", "interrupted", { check: "typecheck" }, "taskLead");
  assert.equal((await run("resume")).reused, undefined);
  store.event(f.task.id, "delivery.diagnostic", "failed", { check: "typecheck", success: false }, "taskLead");
  assert.equal((await run("resume")).reused, undefined);
  store.update(f.task.id, { goalVersion: 2 });
  assert.equal((await run("resume")).reused, undefined);
  store.saveProposal(f.task.id, { revision: 2, files: [], approvedAt: "ok" });
  store.update(f.task.id, { revision: 2 });
  assert.equal((await run("resume")).reused, undefined);
  assert.equal((await run("reuse")).reused, undefined);
  assert.equal((await run("resume")).reused, undefined);
});
