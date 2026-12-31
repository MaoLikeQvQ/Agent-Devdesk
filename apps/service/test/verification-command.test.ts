import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskTeam } from "@agent-devdesk/contracts";
import { AppError } from "../src/domain/domain.js";
import { sharedSnapshot } from "../src/workflow/shared-delivery.js";
import { Store } from "../src/storage/store.js";
import { git } from "../src/workspace/commands.js";
import { LeadTurn } from "../src/workflow/lead-turn.js";
import { projectTest } from "../src/workflow/verification-command.js";

test("timeout retains emitted output, cancellation remains a cancellation", async () => {
  const chunks: string[] = [];
  const signal = new AbortController().signal;
  await assert.rejects(projectTest("echo diagnostic-output; sleep 5", process.cwd(), signal,
    text => chunks.push(text), 700), /超时[\s\S]*diagnostic-output/);
  assert.match(chunks.join(""), /diagnostic-output/);
  await assert.rejects(projectTest("echo unexpected", process.cwd(), AbortSignal.abort(new Error("stopped")),
    () => assert.fail()), /stopped/);
});

test("shared source checks keep failure output and avoid identical failed reruns until input changes", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "check-recovery-")));
  const store = new Store(":memory:");
  t.after(async () => { store.db.close(); await rm(root, { recursive: true, force: true }); });
  await git(root, ["init", "-b", "main"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "base"]);
  const project = store.saveProject({ id: "project", path: root, name: "test", branch: "main" });
  const task = store.saveTask({ id: "task", title: "test", goal: "test", projectId: project.id, workspaceMode: "shared",
    worktree: root, targetBranch: "main", baseSha: await git(root, ["rev-parse", "HEAD"]), revision: 1,
    status: "implementing", createdAt: "", updatedAt: "", testCommand: "echo check-log; test -f ready" });
  store.saveProposal(task.id, { revision: 1, files: [], approvedAt: "ok" });
  const signal = new AbortController().signal;
  const lead = new LeadTurn(store, task, signal, async t => t, text => text,
    { data: root, editMode: () => "full", prepare: async t => t, verify: async t => t });
  const tools = lead.tools();
  assert.ok(tools.some(tool => tool.name === "inspect_workspace"));
  assert.ok(tools.some(tool => tool.name === "run_targeted_check"));
  const check = () => tools.find(tool => tool.name === "run_check")!.execute("test", { phase: "source" }, signal, undefined, {} as never);
  const local = store.localCommands.start(task.id, "trace", "run_check", "test", task.testCommand);
  let liveOutput = "";
  store.emit = event => {
    if (event.kind === "check.test_output")
      liveOutput = store.localCommands.read(task.id, "trace", "live")?.output ?? "";
  };
  const result = await check();
  assert.match(liveOutput, /check-log/);
  assert.match(JSON.stringify(result.details), /check-log/);
  // Before tool_execution_end the expanded command already has its output.
  const live = store.localCommands.read(task.id, "trace", "live");
  assert.match(live?.output ?? "", /check-log/);
  assert.ok(live?.progress?.lastOutputAt);
  assert.equal(live.progress.timeoutMs, 30 * 60_000);
  assert.equal(store.localCommands.read(task.id, "trace", "progress")?.output, "");
  assert.equal(store.localCommands.read("other", "trace", "live"), null);
  local.finish();
  const resumed = new LeadTurn(store, task, signal, async t => t, text => text);
  const scope = await resumed.readScope();
  assert.match(scope.previousSourceFailure?.output ?? "", /check-log/);
  assert.equal(scope.receipt, undefined);
  store.update(task.id, { testCommand: "echo different" });
  assert.equal((await resumed.readScope()).previousSourceFailure, undefined);
  store.update(task.id, { testCommand: task.testCommand });
  await assert.rejects(lead.finish(), /来源检查未通过/);
  await assert.rejects(check(), /相同输入/);
  await writeFile(join(root, "ready"), "ok");
  assert.match(JSON.stringify((await check()).details), /"exitCode":0/);
  assert.equal((await lead.readScope()).lastFailure, undefined);
  await assert.rejects(lead.finish(), /尚未提交有效交付报告/);
  assert.equal(store.checks(task.id).length, 0);
  assert.equal((await resumed.readScope()).previousSourceFailure, undefined);

  await mkdir(join(root, "scripts"));
  const wrapper = join(root, "scripts/check-project.mjs");
  await writeFile(wrapper, "run('node', ['scripts/missing.mjs'])");
  store.update(task.id, { testCommand: "node scripts/check-project.mjs" });
  await assert.rejects(check(), /scripts\/missing.mjs/);
  await writeFile(wrapper, "console.log('baseline')");
  store.update(task.id, { testCommand: "node scripts/check-project.mjs", progress: { total: 2, remaining: 1, complete: 1 } });
  await assert.rejects(check(), /run_targeted_check/);
  const baseline = await tools.find(tool => tool.name === "run_check")!.execute("baseline",
    { phase: "source", reason: "对比修复前的基线" }, signal, undefined, {} as never);
  assert.match(JSON.stringify(baseline.details), /baseline/);
  assert.equal(store.checks(task.id).length, 0);
});

test("shared resume identifies prior interrupted work before starting a configured project check", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "check-interrupted-")));
  const store = new Store(":memory:");
  t.after(async () => { store.db.close(); await rm(root, { recursive: true, force: true }); });
  await git(root, ["init", "-b", "main"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "base"]);
  const project = store.saveProject({ id: "project", path: root, name: "test", branch: "main" });
  const worker = { title: "test", goal: "test", writePaths: ["src"], dependsOn: [], goalRevision: 2 };
  const task = store.saveTask({ id: "task", title: "test", goal: "test", projectId: project.id, workspaceMode: "shared",
    worktree: root, targetBranch: "main", baseSha: await git(root, ["rev-parse", "HEAD"]), revision: 1, goalVersion: 2,
    status: "implementing", createdAt: "", updatedAt: "", testCommand: "echo suite",
    team: { round: 1, workers: [
      { ...worker, id: "api", status: "cancelled" },
      { ...worker, id: "ui", status: "completed" },
      { ...worker, id: "old", status: "cancelled", goalRevision: 1 },
    ] } });
  store.saveProposal(task.id, { revision: 1, files: [], approvedAt: "ok" });
  const signal = new AbortController().signal;
  const lead = new LeadTurn(store, task, signal, async t => t, text => text,
    { data: root, editMode: () => "full", prepare: async t => t, verify: async t => t });
  const check = (reason?: string) => lead.tools().find(tool => tool.name === "run_check")!
    .execute("test", { phase: "source", reason }, signal, undefined, {} as never);
  assert.equal((await lead.readScope()).interruptedWorkerIds, undefined);
  store.update(task.id, { team: task.team });
  assert.deepEqual((await lead.readScope()).interruptedWorkerIds, ["api"]);
  await assert.rejects(check(), /上轮中断的分工有 api/);
  assert.equal(store.events(task.id).some(event => event.kind === "check.test_output"), false);
  assert.match(JSON.stringify((await check("核对接口基线")).details), /suite/);
  store.update(task.id, { team: { round: 2, workers: [{ ...worker, id: "api2", status: "completed" }] } });
  assert.equal((await lead.readScope()).interruptedWorkerIds, undefined);
  assert.match(JSON.stringify((await check()).details), /suite/);
  assert.equal(store.checks(task.id).length, 0);
});

test("acceptance diagnostics suppress split credentials and preserve adjacent failures", async () => {
  const chunks: string[] = [];
  const check = await projectTest("printf 'Authorization: Bearer '; printf 'private-value\\nfailed step\\n'; exit 7",
    process.cwd(), new AbortController().signal, line => chunks.push(line));
  assert.equal(check.code, 7);
  assert.match(check.output, /failed step/);
  assert.doesNotMatch(check.output + chunks.join(""), /private-value/);
});

test("a failed shared acceptance is bound to the actual verification batch and input", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "formal-recovery-")));
  const store = new Store(":memory:");
  t.after(async () => { store.db.close(); await rm(root, { recursive: true, force: true }); });
  await git(root, ["init", "-b", "main"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "base"]);
  const project = store.saveProject({ id: "project", path: root, name: "test", branch: "main" });
  const task = store.saveTask({ id: "task", title: "test", goal: "test", projectId: project.id, workspaceMode: "shared",
    worktree: root, targetBranch: "main", baseSha: await git(root, ["rev-parse", "HEAD"]), revision: 1,
    status: "implementing", createdAt: "", updatedAt: "", testCommand: "unused", verification: "non_application" });
  store.saveProposal(task.id, { revision: 1, files: [], approvedAt: "ok" });
  const signal = new AbortController().signal;
  let calls = 0;
  const lead = new LeadTurn(store, task, signal, async current => {
    const sha = await sharedSnapshot(store, current, signal);
    const verificationId = String(++calls);
    store.update(task.id, { candidateSha: sha, verificationId });
    store.saveCheck({ id: verificationId, taskId: task.id, kind: "test", name: "test", output: "last line",
      revision: 1, success: false, sha, verificationId });
    throw new AppError(408, "COMMAND_TIMEOUT", "timeout");
  }, text => text);
  const result = await lead.runDelivery("check");
  assert.equal(result.recovery?.code, "COMMAND_TIMEOUT");
  assert.equal(result.output, "last line");
  await assert.rejects(lead.runDelivery("repeat"), /相同输入/);
  assert.equal(calls, 1);
  await writeFile(join(root, "fixed"), "yes");
  assert.equal((await lead.runDelivery("fixed")).ok, false);
  assert.equal(calls, 2);
});

for (const scenario of ["success", "cancel", "revision", "config", "permission", "failed"] as const) {
  test("explicit check waits for active workers and revalidates before executing · " + scenario, async t => {
    const store = new Store(":memory:");
    t.after(() => store.db.close());
    const project = store.saveProject({ id: "project", path: process.cwd(), name: "test", branch: "main" });
    const task = store.saveTask({ id: "task", title: "test", goal: "test", projectId: project.id, workspaceMode: "shared",
      worktree: process.cwd(), targetBranch: "main", revision: 1, verification: "non_application",
      status: "implementing", createdAt: "", updatedAt: "", testCommand: "unused" });
    store.saveProposal(task.id, { revision: 1, files: [], approvedAt: "ok" });
    const control = new AbortController();
    const pending = Promise.withResolvers<TaskTeam>();
    let busy = true;
    let calls = 0;
    let full = true;
    const verify = async () => {
      calls++;
      throw new AppError(409, "TASKS_INCOMPLETE", "remaining");
    };
    const lead = new LeadTurn(store, task, control.signal, verify, text => text, {
      data: process.cwd(), waitForWorkers: () => pending.promise, editMode: () => full ? "full" : "ask",
      assertIdle: () => assert.ok(!busy), prepare: verify, verify,
    });
    const result = lead.runDelivery("check");
    assert.equal(calls, 0);
    assert.throws(() => lead.beforeDelegation(), /检查中/);
    if (scenario === "cancel") {
      control.abort(new Error("cancelled"));
      await assert.rejects(result, /cancelled/);
    }
    if (scenario === "revision") store.update(task.id, { goalVersion: 42 });
    if (scenario === "config") store.update(task.id, { testCommand: "other" });
    if (scenario === "permission") full = false;
    busy = false;
    pending.resolve({ round: 1, workers: [{ id: "worker", goal: "task", title: "worker", dependsOn: [], writePaths: [],
      status: scenario === "failed" ? "failed" : "completed" }] });
    if (scenario === "success") assert.equal((await result).error, "remaining");
    else if (scenario !== "cancel") await assert.rejects(result, /变化|分工未完成/);
    assert.equal(calls, scenario === "success" ? 1 : 0);
  });
}
