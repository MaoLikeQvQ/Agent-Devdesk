import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { Task } from "@agent-devdesk/contracts";
import { runAgent } from "../src/agent/agent.js";
import { Store } from "../src/storage/store.js";
import { progressReport } from "../src/workflow/consultation.js";
import { proposalHash } from "../src/workflow/proposals.js";
import { includeDependencies, parseScope, planContext, scopeParameters } from "../src/workflow/task-plan.js";
import { Workflow } from "../src/workflow/workflow.js";
import { git } from "../src/workspace/commands.js";
import { WorkspaceWrites } from "../src/workspace/shared-workspace.js";

const item = (key: string, dependsOn: string[] = []) => ({
  key, title: key, goal: "完成 " + key, independentOutcome: "用户可读取 " + key,
  criteria: ["输出 " + key], verification: "non_application" as const, dependsOn,
});
const scope = { title: "生成文档", goal: "集成文档", verification: "non_application", criteria: ["文档可读"] };

function planTask(key: string, dependsOn: string[] = []): Task {
  return {
    id: key, title: key + " 文档", goal: key, revision: 1, projectId: "docs", createdAt: "", updatedAt: "",
    status: "review", verification: "non_application",
    plan: { id: "plan", title: scope.title, key, dependsOn, integration: key === "integration", waiting: !!dependsOn.length },
  };
}

test("waiting tasks identify actionable dependencies across the plan, without duplicating or persisting blockers", t => {
  const store = new Store(":memory:");
  t.after(() => store.db.close());
  store.saveProject({ id: "docs", path: "/docs", name: "docs", branch: "main" });
  const api = store.saveTask({ ...planTask("api"), status: "failed" });
  store.saveTask(planTask("ui", ["api"]));
  const other = store.saveTask({ ...planTask("other"), status: "interrupted" });
  const task = store.saveTask(planTask("integration", ["ui", "api", "other"]));
  const blockers = () => store.boardTasks().find(row => row.id === task.id)!.planBlockers;
  const failed = [
    { id: api.id, key: "api", title: api.title, reason: "failed" },
    { id: other.id, key: "other", title: other.title, reason: "interrupted" },
  ];
  assert.deepEqual(blockers(), failed);
  assert.deepEqual(store.detail(task.id).planBlockers, failed);
  assert.match(progressReport(store, task), /api 文档.*失败/);
  assert.match(progressReport(store, task), /other 文档.*中断/);
  store.update(api.id, { status: "implementing" });
  store.update(other.id, { status: "ready" });
  const question = store.saveQuestion({ id: "q", taskId: api.id, text: "请核对", role: "taskLead", status: "pending", runId: "r", createdAt: "" });
  assert.deepEqual(blockers(), [{ ...failed[0], reason: "awaitingAnswer" }]);
  store.saveQuestion({ ...question, status: "answered" });
  assert.equal(blockers(), undefined);
  assert.equal(store.detail(task.id).planBlockers, undefined);
  assert.deepEqual(store.task(task.id), task);
});

test("a confirmed plan interrupted before its first turn still enforces the original worktree boundary", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "devdesk-plan-start-")));
  const cwd = join(root, "root");
  await mkdir(cwd);
  const store = new Store(":memory:");
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1", modelId: "fixture", apiKey: "" });
  const workflow = new Workflow(store, root, { agent: async () => { throw new Error("unexpected lead"); },
    browser: async () => { throw new Error("unexpected browser"); } });
  t.after(async () => { await workflow.close(); store.db.close(); await rm(root, { recursive: true, force: true }); });
  await git(cwd, ["init", "-b", "agent-devdesk/root"]);
  await git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "base"]);
  const baseSha = await git(cwd, ["rev-parse", "HEAD"]);
  store.saveProject({ id: "docs", path: cwd, name: "docs", branch: "main" });
  const proposal = { files: [{ path: "tasks.md", content: "- [ ] Write\n" }], revision: 1, approvedAt: "confirmed" };
  const task = store.saveTask({ ...planTask("root"), changeId: "root", worktree: cwd, baseSha, planHash: proposalHash(proposal) });
  store.saveProposal(task.id, proposal);
  const folder = join(cwd, "openspec", "changes", "root");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "tasks.md"), proposal.files[0].content);
  await writeFile(join(cwd, "user.txt"), "keep");
  store.recover();
  assert.equal(store.task(task.id).status, "interrupted");
  workflow.action(task.id, "resume");
  const signal = AbortSignal.timeout(10_000);
  while (workflow.isActive(task.id)) await delay(20, undefined, { signal });
  assert.match(store.task(task.id).error!, /提案之外的改动/);
  assert.equal(store.runs(task.id).length, 0);
  assert.equal(await readFile(join(cwd, "user.txt"), "utf8"), "keep");
});

test("resume on either side of a dependency fast-forward only trusts the recorded input and approved proposal", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "devdesk-plan-restart-")));
  const db = join(root, "data.sqlite");
  let store = new Store(db);
  t.after(async () => { store.db.close(); await rm(root, { recursive: true, force: true }); });
  const project = join(root, "docs"), cwd = join(root, "ui");
  await mkdir(project);
  await git(project, ["init", "-b", "main"]);
  const commit = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m"];
  await git(project, [...commit, "base"]);
  const baseSha = await git(project, ["rev-parse", "HEAD"]);
  await git(project, ["worktree", "add", "-b", "agent-devdesk/ui", cwd, baseSha]);
  const source = join(root, "api");
  await git(project, ["worktree", "add", "-b", "agent-devdesk/api", source, baseSha]);
  const archivePath = "openspec/changes/archive/api";
  const pending = "openspec/changes/ui";
  const proposal = { files: [{ path: "tasks.md", content: "- [ ] Write\n" }], revision: 1, approvedAt: "confirmed" };
  for (const dir of [join(cwd, pending), join(source, archivePath)]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "tasks.md"), dir.startsWith(source) ? "- [x] Write\n" : proposal.files[0].content);
  }
  await git(source, ["add", "."]);
  await git(source, [...commit, "verified"]);
  const candidateSha = await git(source, ["rev-parse", "HEAD"]);
  store.saveProject({ id: "docs", name: "docs", path: project, branch: "main" });
  const planHash = proposalHash(proposal);
  const api = store.saveTask({ ...planTask("api"), worktree: source, archivePath, candidateSha, status: "ready",
    verificationId: "checks", planHash, baseSha });
  for (const kind of ["review", "test"] as const) store.saveCheck({ id: kind, kind, taskId: api.id, sha: candidateSha,
    revision: 1, verificationId: api.verificationId, name: kind, success: true, output: "ok" });
  const ui = planTask("ui", ["api"]);
  store.saveTask({ ...ui, worktree: cwd, changeId: "ui", status: "implementing", resumeAt: "implement", baseSha, planHash,
    plan: { ...ui.plan!, waiting: false, inputIntent: candidateSha } });
  for (const key of ["ui", "api"]) store.saveProposal(key, proposal);
  const restart = () => {
    store.db.close();
    store = new Store(db);
    store.recover();
    assert.equal(store.task(ui.id).status, "interrupted");
  };
  const resume = () => includeDependencies(store, store.task(ui.id), AbortSignal.timeout(10_000));
  restart();
  // Process stopped before Git, then after Git but before starting TaskLead.
  assert.equal((await resume()).plan?.inputSha, candidateSha);
  assert.equal(await git(cwd, ["rev-parse", "HEAD"]), candidateSha);
  assert.equal(store.task(ui.id).plan?.inputIntent, candidateSha);
  assert.equal(store.task(ui.id).plan?.inputSha, undefined);
  const log = await git(cwd, ["reflog", "show", "HEAD"]);
  restart();
  assert.equal((await resume()).plan?.inputSha, candidateSha);
  assert.equal(await git(cwd, ["reflog", "show", "HEAD"]), log);
  await git(source, [...commit, "new candidate"]);
  const changed = await git(source, ["rev-parse", "HEAD"]);
  store.update(api.id, { candidateSha: changed, verificationId: "new" });
  await assert.rejects(resume(), { code: "PLAN_EVIDENCE" });
  for (const check of store.checks(api.id)) {
    store.saveCheck({ ...check, id: "new-" + check.id, sha: changed, verificationId: "new" });
  }
  await assert.rejects(resume(), { code: "PLAN_STALE" });
  store.saveTask(api);
  const file = join(cwd, pending, "tasks.md");
  await writeFile(file, "- [x] Write\n");
  await assert.rejects(resume(), { code: "PLAN_CHANGED" });
  await writeFile(file, proposal.files[0].content);
  await writeFile(join(cwd, "user.txt"), "keep");
  await assert.rejects(resume(), { code: "PLAN_SCOPE" });
  await git(cwd, ["add", "user.txt"]);
  await git(cwd, [...commit, "unrelated"]);
  await assert.rejects(resume(), { code: "PLAN_BASE_CHANGED" });
  assert.equal(await readFile(join(cwd, "user.txt"), "utf8"), "keep");
  assert.equal(await git(project, ["rev-parse", "HEAD"]), baseSha);
});

test("Main keeps simple scopes and validates dependencies before planning", () => {
  assert.deepEqual(parseScope(scope), scope);
  assert.match(JSON.stringify(scopeParameters), /dependsOn/);
  for (const tasks of [[item("a"), item("a")], [item("a"), item("b", ["missing"])],
    [item("a", ["b"]), item("b", ["a"])], [item("a"), item("integration")]]) {
    assert.throws(() => parseScope({ ...scope, tasks }));
  }
  assert.equal(parseScope({ ...scope, tasks: [item("a"), { ...item("b"), verification: "web" }] }).verification, "web");
});

test("one interaction stays in one scope even when different rows need separate checks", () => {
  const arrows = {
    title: "统一展开箭头", goal: "仅在悬停时显示展开箭头", verification: "web",
    criteria: ["分组悬停显示箭头", "明细行悬停显示箭头", "移开后均隐藏"],
  };
  const rows = [
    { ...item("group"), goal: "修改分组", independentOutcome: "悬停时显示展开箭头。", criteria: [arrows.criteria[0]] },
    { ...item("row"), goal: "修改明细行", independentOutcome: "悬停时 显示展开箭头", criteria: [arrows.criteria[1]] },
  ];
  assert.throws(() => parseScope({ ...arrows, tasks: rows }), /合并同一成果.*保留所有验收条件/);
  assert.throws(() => parseScope({ ...arrows, tasks: rows.map(row => ({ ...row, independentOutcome: undefined })) }), /independentOutcome/);
  assert.deepEqual(parseScope(arrows), arrows);
});

test("independent outcomes survive planning and historical reviewed plans still work without the new field", () => {
  const tasks = [item("api"), item("ui", ["api"])];
  const plan = { ...parseScope({ ...scope, tasks }), id: "plan" };
  assert.match(planContext(plan, tasks[1]), /用户可读取 ui/);
  const legacy = { ...plan, tasks: tasks.map(({ independentOutcome, ...rest }) => rest) };
  assert.match(planContext(legacy, legacy.tasks[1]), /仅规划 ui/);
  assert.doesNotMatch(planContext(legacy), /independentOutcome/);
});

test("Pi advertises independent deliverables to Main and accepts a corrected dependency graph", async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "devdesk-plan-main-")));
  const card = { ...scope, tasks: [item("api"), item("ui", ["api"])] };
  const calls = [{ ...card, tasks: [item("api", ["ui"]), item("ui", ["api"])] }, card];
  const requests: string[] = [];
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(body);
    const call = calls.shift();
    const delta = call ? { tool_calls: [{ index: 0, id: "scope" + requests.length, type: "function",
      function: { name: "review_task_scope", arguments: JSON.stringify(call) } }] } : { content: "请审阅" };
    const packet = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
      id: "fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    response.setHeader("Content-Type", "text/event-stream");
    response.end(packet({ role: "assistant", ...delta }, null) + packet({}, call ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    provider.closeAllConnections();
    provider.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const accepted: unknown[] = [];
  await runAgent({
    role: "main", instructions: "test", prompt: "生成文档", cwd, sessionDir: join(cwd, "sessions"),
    model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "" },
    tools: [], skillPaths: [], extensionPaths: [], reviewScope: input => { accepted.push(parseScope(input)); },
  }, AbortSignal.timeout(15000), () => {});
  const tool = JSON.parse(requests[0]).tools.find((entry: { function: { name: string } }) => entry.function.name === "review_task_scope");
  assert.ok(tool.function.parameters.properties.tasks.items.properties.dependsOn);
  assert.ok(tool.function.parameters.properties.tasks.items.required.includes("independentOutcome"));
  assert.match(requests[1], /不可重复或形成循环/);
  assert.deepEqual(accepted, [card]);
});

for (const { scenario, conflict, unresolved, attempts, shared } of [
  { scenario: "serializes shared work and verifies dependencies without Git writes", conflict: false, unresolved: false, attempts: 0, shared: true },
  { scenario: "merges only after combined checks", conflict: false, unresolved: false, attempts: 0 },
  { scenario: "resolves conflicts with the integration TaskLead", conflict: true, unresolved: false, attempts: 1 },
  { scenario: "preserves conflicting candidates", conflict: true, unresolved: true, attempts: 3 },
]) test("reviewed plan " + (shared ? "" : "isolates work and ") + scenario, async () => {
  const repairDirs: string[] = [];
  const root = await mkdtemp(join(tmpdir(), "devdesk-plan-"));
  const path = join(root, "project");
  await mkdir(path);
  const store = new Store(join(root, "test.sqlite"));
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1", modelId: "fixture", apiKey: "" });
  const agent: typeof runAgent = async (input, signal, emit) => {
    if (input.reviewScope) {
      emit("agent.output_delta", "保留");
      emit("agent.message_completed", "保留");
      emit("agent.output_delta", "半截");
      emit("agent.retry_scheduled", "等待", { discardDraft: true });
      emit("agent.output_delta", "完成");
      input.reviewScope({ ...scope, tasks: [item("alpha"), item("beta"), ...conflict ? [] : [item("gamma", ["alpha"])]] });
      return "保留完成";
    }
    if (input.proposalDir) {
      const dir = input.proposalDir;
      const capability = basename(dir);
      await mkdir(join(dir, "specs", capability), { recursive: true });
      await writeFile(join(dir, "proposal.md"), "## Why\n\nRead documents.\n\n## What Changes\n\nWrite files.\n\n## Impact\n\nDocumentation.\n");
      await writeFile(join(dir, "design.md"), "## Context\n\nDocument.\n");
      await writeFile(join(dir, "tasks.md"), "## 1. Delivery\n\n- [ ] 1.1 Write document\n");
      await writeFile(join(dir, "specs", capability, "spec.md"), [
        "## ADDED Requirements", "### Requirement: Document " + capability, "The system SHALL provide the document.",
        "#### Scenario: Read it", "- **WHEN** opening the file", "- **THEN** the document is visible", "",
      ].join("\n\n"));
      return capability;
    }
    if (input.role === "taskLead" && input.writePaths?.length) {
      assert.deepEqual(input.writePaths, ["same"]);
      assert.equal(input.tools.includes("bash"), false);
      assert.equal(input.leadTools, undefined);
      assert.notEqual(input.cwd, path);
      assert.ok(store.tasks().every(task => task.worktree !== input.cwd));
      repairDirs.push(input.cwd);
      const current = await readFile(join(input.cwd, "same"), "utf8");
      assert.match(current, /^<<<<<<< /m);
      assert.match(current, /alpha/);
      assert.match(current, /beta/);
      if (unresolved) return "无法判断如何合并";
      await writeFile(join(input.cwd, "same"), "alpha 和 beta");
      return "已保留两项内容";
    }
    const call = (name: string, params: object) => input.extraTools!.find(tool => tool.name === name)!
      .execute(name, params, signal, undefined, {} as never);
    if (input.extraTools?.some(tool => tool.name === "finish_task")) {
      await call("finish_task", { summary: "已复验" });
      return "完成";
    }
    const tools = input.leadTools!;
    const task = input.sharedTask?.task ?? store.tasks().find(row => row.worktree === input.cwd)!;
    if (shared) {
      assert.equal(input.cwd, store.project(task.projectId).path);
      assert.equal(input.sharedTask?.task.workspaceMode, "shared");
      assert.equal(store.tasks().filter(t => t.status === "implementing").length, 1);
      assert.equal(input.extraTools?.some(tool => tool.name === "register_delivery_material"), false);
      const other = new WorkspaceWrites(input.cwd, store.db);
      assert.throws(() => other.claim(["unrelated"]), { code: "WORKSPACE_BUSY" });
      await assert.rejects(call("configure_verification", { testCommand: "git add ." }), /只读 Git/);
    }
    const plan = task.plan!;
    if (conflict && plan.integration) {
      assert.equal(await readFile(join(input.cwd, "same"), "utf8"), "alpha 和 beta");
    } else {
      for (const key of plan.dependsOn) assert.equal(await readFile(join(input.cwd, key), "utf8"), key);
    }
    await writeFile(join(input.cwd, conflict && !plan.integration ? "same" : plan.key), plan.key);
    await call("update_plan_progress", { completed: [1], evidence: "文件存在" });
    await call("configure_verification", { testCommand: "node --version" });
    const receipt = await tools.runDelivery("验证文档") as { ok: boolean; verificationId: string; candidateSha: string };
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    const submission = { candidateSha: receipt.candidateSha, verificationId: receipt.verificationId, summary: "通过", limitations: [] };
    if (shared && plan.integration) {
      await writeFile(join(input.cwd, "alpha"), "changed");
      await assert.rejects(tools.submitDelivery(submission), { code: "VERIFIED_VERSION_CHANGED" });
      await writeFile(join(input.cwd, "alpha"), "alpha");
    }
    await tools.submitDelivery(submission);
    return "文档就绪";
  };
  const workflow = new Workflow(store, root, { agent, browser: async () => { throw new Error("unexpected browser"); } });
  try {
    await git(path, ["init", "-b", "main"]);
    await git(path, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "base"]);
    const base = await git(path, ["rev-parse", "HEAD"]);
    const project = await workflow.registerProject(path);
    const session = store.sessions(project.id)[0].id;
    const discussions = workflow.discussions;
    const live: string[] = [];
    discussions.emit = event => {
      if (!event.done) live.push(discussions.detail(session).activity?.stream ?? "");
    };
    const signal = AbortSignal.timeout(90_000);
    async function idle() {
      while (discussions.busySessionIds().length || store.tasks().some(task => workflow.isActive(task.id))) await delay(25, undefined, { signal });
      const detail = discussions.detail(session);
      assert.equal(detail.error, undefined, detail.error);
      return detail;
    }
    discussions.message(session, "生成文档");
    const range = (await idle()).scope!;
    assert.deepEqual(live, ["保留", "保留半截", "保留", "保留完成"]);
    if (shared) {
      await discussions.edits.act(session, { action: "mode", mode: "full" });
      await writeFile(join(path, "unrelated"), "staged");
      await git(path, ["add", "unrelated"]);
      await writeFile(join(path, "unrelated"), "local");
    } else await discussions.edits.act(session, { action: "workspace", workspaceMode: "isolated" });
    discussions.plan(session, range.id);
    const proposal = (await idle()).proposal!;
    assert.equal(proposal.tasks?.length, range.tasks?.length);
    assert.equal(store.tasks().length, 0);
    discussions.confirm(session, proposal.id, {}, "human");
    await idle();
    const tasks = store.tasks();
    assert.equal(new Set(tasks.map(task => task.worktree)).size, shared ? 1 : range.tasks!.length + 1);
    assert.equal(store.sessions(project.id).length, tasks.length + 1);
    assert.equal(await git(path, ["rev-parse", "HEAD"]), base);
    const integration = store.task(proposal.id);
    const members = tasks.filter(task => !task.plan!.integration);
    if (shared) {
      for (const task of tasks) {
        assert.equal(task.status, "delivered", task.error);
        assert.equal(task.workspaceMode, "shared");
        for (const action of ["plan", "merge", "refresh", "verify", "repair"] as const)
          assert.throws(() => workflow.action(task.id, action), { code: "SHARED_WORKSPACE" });
        assert.equal(task.worktree, project.path);
        assert.equal(task.archivePath, undefined);
        assert.equal(task.mergeSha, undefined);
        assert.match(task.candidateSha!, /^[a-f0-9]{64}$/);
        assert.equal(await readFile(join(path, task.plan!.key), "utf8"), task.plan!.key);
      }
      assert.equal(await git(path, ["show", ":unrelated"]), "staged");
      assert.equal(await readFile(join(path, "unrelated"), "utf8"), "local");
      assert.equal(await git(path, ["branch", "--format=%(refname:short)"]), "main");
      assert.equal((await git(path, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)?.length, 1);
      return;
    }
    for (const task of members) {
      assert.equal(task.status, "ready", task.error);
      assert.ok(task.goal.includes("用户可读取 " + task.plan!.key));
      assert.throws(() => workflow.action(task.id, "merge", 1, task.candidateSha, undefined, task.verificationId), /统一集成/);
      assert.equal(await git(task.worktree!, ["rev-parse", "HEAD"]), task.candidateSha);
    }
    assert.equal(repairDirs.length, attempts, integration.error);
    for (const dir of new Set(repairDirs)) await assert.rejects(readFile(join(dir, "same")), { code: "ENOENT" });
    if (unresolved) {
      assert.equal(integration.status, "failed", integration.error);
      assert.match(integration.error!, /集成冲突/);
      assert.equal(await git(integration.worktree!, ["rev-parse", "HEAD"]), base);
      return;
    }
    assert.equal(integration.status, "ready", integration.error);
    assert.ok(integration.plan?.inputSha);
    assert.equal(integration.plan?.inputIntent, undefined);
    for (const member of members) assert.equal(await git(path, ["merge-base", integration.candidateSha!, member.candidateSha!]), member.candidateSha);
    workflow.action(integration.id, "merge", 1, integration.candidateSha, undefined, integration.verificationId);
    await idle();
    assert.equal(await git(path, ["rev-parse", "HEAD"]), integration.candidateSha);
    if (conflict) assert.equal(await readFile(join(path, "same"), "utf8"), "alpha 和 beta");
    for (const task of store.tasks()) {
      assert.equal(task.status, "delivered", task.error);
      if (!task.plan!.integration) assert.equal(task.plan!.deliveredIn, integration.candidateSha);
    }
  } finally {
    await workflow.close();
    store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});
