import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zipSync, strToU8 } from "fflate";
import { createApi } from "../src/http/api.js";
import { git } from "../src/workspace/commands.js";
import { Store } from "../src/storage/store.js";
import { reconcileDeliveries } from "../src/workflow/delivery.js";
import { reviewEvidence } from "../src/workflow/review-evidence.js";
import { Workflow } from "../src/workflow/workflow.js";
import type { runAgent } from "../src/agent/agent.js";
import { runBrowser } from "../src/verification/browser.js";
import { fakeAwake } from "./task-awake-fixture.js";

const preview = [
  'import http from "node:http";',
  'import { readFileSync } from "node:fs";',
  'http.createServer((_, response) => { response.setHeader("Content-Type", "text/html; charset=utf-8"); response.end(readFileSync("index.html")); }).listen(Number(process.env.PORT), process.env.HOST);',
].join("\n");
const spec = [
  "## ADDED Requirements", "", "### Requirement: Result is visible",
  "The application SHALL show the delivered result.", "", "#### Scenario: Open the result page",
  "- **WHEN** a user opens the app", "- **THEN** the delivered result is visible", "",
].join("\n");

async function fixture(expectFailure = false, askQuestion = false, mode: "normal" | "skip" | "tamper" | "configure" | "retry-conflict" = "normal") {
  const root = await mkdtemp(join(tmpdir(), "agent-devdesk-test-"));
  const project = join(root, "site");
  const data = join(root, "data");
  await mkdir(project); await mkdir(data);
  await git(project, ["init", "-b", "main"]);
  await writeFile(join(project, "index.html"), "<main>Before</main>");
  await writeFile(join(project, "preview.mjs"), preview);
  await git(project, ["add", "."]);
  await git(project, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "initial"]);
  const base = await git(project, ["rev-parse", "HEAD"]);
  const store = new Store(join(data, "site.sqlite"));
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", modelId: "fixture", apiKey: "test-only" });
  const inputs: Parameters<typeof runAgent>[0][] = [];
  const agent: typeof runAgent = async (input, signal, emit) => {
    inputs.push(input);
    signal.throwIfAborted();
    emit("agent.output_delta", "测试角色输出");
    if (input.role === "main") {
      if (input.reviewScope) {
        emit("agent.tool_started", "先列目录", { tool: "ls", id: "ignored" });
        for (let i = 0; i < 11; i++) emit("agent.tool_started", "读取", { tool: "read" });
        emit("agent.tool_started", "搜索", { tool: "grep", args: "private" });
        emit("agent.tool_completed", "工具输出", { tool: "grep" });
        emit("agent.tool_started", "无工具名");
        if (input.prompt.endsWith("更新首页")) {
          input.reviewScope({ title: "首页交付", goal: "更新首页", criteria: ["页面含 Delivered"] });
        }
        return "已分析当前项目";
      }
      assert.ok(input.proposalDir);
      if (askQuestion) {
        assert.ok(input.askUser);
        assert.equal(await input.askUser("要更新哪个页面？"), "更新首页");
      }
      const folder = input.proposalDir;
      await writeFile(join(folder, "proposal.md"), "## Why\n\nShow result.\n\n## What Changes\n\nUpdate the page.\n\n## Capabilities\n\n### New Capabilities\n\n- `delivery`: Show the result.\n\n### Modified Capabilities\n\nNone.\n\n## Impact\n\nHome page.\n");
      await writeFile(join(folder, "design.md"), "## Context\n\nLocal application.\n\n## Goals / Non-Goals\n\nShow result.\n\n## Decisions\n\nRender a main element.\n");
      await writeFile(join(folder, "tasks.md"), "## 1. Delivery\n\n- [ ] 1.1 Update home page\n");
      await mkdir(join(folder, "specs", "delivery"), { recursive: true });
      await writeFile(join(folder, "specs", "delivery", "spec.md"), spec);
      return "已生成规格";
    }
    assert.equal(input.role, "taskLead");
    const finish = input.extraTools?.find(tool => tool.name === "finish_task");
    if (finish) {
      assert.deepEqual(input.tools, []);
      assert.deepEqual(input.extensionPaths, []);
      assert.deepEqual(input.extraTools?.map(tool => tool.name), ["finish_task"]);
      assert.equal(input.delegateWorkers, undefined);
      assert.match(input.prompt, /本批次自动化证据/);
      await finish.execute("done", { summary: "正式复验通过" }, signal, undefined, {} as never);
      return "完成复验";
    }
    if (input.writePaths?.length) {
      assert.deepEqual(input.writePaths, ["index.html"]);
      assert.ok(input.askUser);
      assert.ok(!input.tools.includes("bash"));
      assert.equal(input.leadTools, undefined);
      const page = join(input.cwd, "index.html");
      const conflict = await readFile(page, "utf8");
      assert.match(conflict, /<<<<<<< /);
      if (conflict.includes("Other change")) return "需要核对业务规则，保留冲突现场";
      const retry = input.prompt.includes("上一版解决冲突后项目测试失败");
      await writeFile(page, mode === "retry-conflict" && !retry ? "<header>latest header</header>" : "<main>Delivered with latest header</main>");
      return "保留最新标题和任务内容";
    }
    const tools = input.leadTools!;
    assert.ok(tools);
    const scope = await tools.readScope() as { changeId: string; archive?: string; verification?: string; checklist?: { index: number; done: boolean }[] };
    if (mode === "skip") return "文字声称检查完成";
    if (!scope.archive) {
      await writeFile(join(input.cwd, "index.html"), "<main>Delivered</main>");
      const progress = input.extraTools!.find(tool => tool.name === "update_plan_progress")!;
      const mark = (completed: number[]) => progress.execute("progress", { completed, evidence: "首页已实现" }, signal, undefined, {} as never);
      assert.equal(scope.checklist?.[0].done, false);
      await assert.rejects(mark([1, 2]), /序号/);
      assert.match(await readFile(join(input.cwd, "openspec", "changes", scope.changeId, "tasks.md"), "utf8"), /- \[ \]/);
      await mark([1]);
      assert.equal(await readFile(join(input.cwd, "openspec", "changes", scope.changeId, "tasks.md"), "utf8"), "## 1. Delivery\n\n- [x] 1.1 Update home page\n");
    } else if (input.delegateWorkers) {
      await writeFile(join(input.cwd, "index.html"), "<main>Delivered after repair</main>");
    } else {
      assert.ok(!input.tools.some(tool => ["bash", "edit", "write"].includes(tool)));
    }
    const configure = input.extraTools?.find(tool => tool.name === "configure_verification");
    if (mode === "configure" && configure) {
      const scope = await tools.readScope() as { verificationMissing: { testCommand: boolean; previewCommand: boolean; browserSteps: boolean } };
      const runConfig = (params: object) => configure.execute("configure", params, signal, undefined, {} as never);
      await assert.rejects(runConfig({ testCommand: "node --version", browserSteps: [{ kind: "goto", value: "//elsewhere" }] }));
      await runConfig({
        ...(scope.verificationMissing.testCommand ? { testCommand: "node --version" } : {}),
        ...(scope.verificationMissing.previewCommand ? { previewCommand: "node preview.mjs" } : {}),
        ...(scope.verificationMissing.browserSteps ? { browserSteps: [{ kind: "goto", value: "/" }, { kind: "text", selector: "main", value: "Delivered" }] } : {}),
      });
      await assert.rejects(runConfig({ testCommand: "node --version" }), /已完整/);
    }
    const receipt = await tools.runDelivery("检查首页") as { ok: boolean; candidateSha: string; verificationId: string; evidence: string };
    if (!receipt.ok) return "交付未通过";
    const report = { candidateSha: receipt.candidateSha, verificationId: receipt.verificationId, summary: "已验证首页", limitations: [] };
    await assert.rejects(tools.submitDelivery({ ...report, verificationId: "old" }), /最新/);
    await assert.rejects(tools.submitDelivery({ ...report, candidateSha: "old" }), /最新/);
    if (scope.verification !== "non_application") assert.ok(receipt.evidence.includes('"selector":"main"'));
    const register = input.extraTools!.find(tool => tool.name === "register_delivery_material");
    if (register && !input.sharedTask && scope.verification === "web" && input.prompt.includes("首页交付")) {
      const result = await register.execute("register", { path: "index.html" }, signal, undefined, {} as never);
      const { materialRef } = result.details as { materialRef: string };
      await tools.submitDelivery({ ...report, usage: "访问首页", unverified: [],
        evidence: [{ kind: "file", materialRef, title: "首页", description: "检查归档提交中的页面内容" }] });
    } else await tools.submitDelivery(report);
    if (mode === "tamper") await writeFile(join(input.cwd, "index.html"), "dirty");
    return "已汇总";
  };
  const browser: typeof runBrowser = async (input, signal, emit) => {
    const response = await fetch(input.url, { signal });
    assert.match(await response.text(), /Delivered/);
    assert.equal(input.steps[1]?.kind, "text");
    if (process.env.AGENT_DEVDESK_TEST_REAL_BROWSER === "1") {
      // "Delivered" contains "liver" but cannot pass an exact assertion for that substring.
      const steps = expectFailure ? [...input.steps, { kind: "exactText" as const, selector: "main", value: "liver" }] : input.steps;
      return runBrowser({ ...input, steps }, signal, emit);
    }
    emit("check.browser_step", "预览步骤已读取");
    return { success: !expectFailure, output: expectFailure ? "受控断言失败" : "受控浏览器适配器验证实际启动页面" };
  };
  const workflow = new Workflow(store, data, { agent, browser });
  const { awake, processes } = fakeAwake();
  workflow.taskAwake = awake;
  const app = createApi(workflow, "secret-token");
  const send = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: "Bearer secret-token" }, payload });
  async function wait(id: string) {
    const deadline = Date.now() + 40_000;
    while (workflow.isActive(id) && Date.now() < deadline) await new Promise(done => setTimeout(done, 30));
    assert.equal(workflow.isActive(id), false);
    return store.detail(id);
  }
  async function prepare(beforeApproval?: (id: string) => Promise<void>) {
    const registered = await send("POST", "/api/projects", { path: project });
    assert.equal(registered.statusCode, 200, registered.body);
    const pid = registered.json().id;
    const created = await send("POST", "/api/projects/" + pid + "/tasks", {
      title: "交付示例", goal: "验证实际页面显示结果", testCommand: 'node -e "if(!require(\'node:fs\').readFileSync(\'index.html\',\'utf8\').includes(\'Delivered\')) process.exit(1)"',
      previewCommand: "node preview.mjs", browserSteps: [{ kind: "goto", value: "/" }, { kind: "text", selector: "main", value: "Delivered" }],
    });
    assert.equal(created.statusCode, 200, created.body);
    const id = created.json().id;
    assert.equal((await send("POST", "/api/tasks/" + id + "/actions", { action: "plan" })).statusCode, 200);
    if (askQuestion) {
      for (let index = 0; index < 100 && !store.question(id); index++) await new Promise(done => setTimeout(done, 25));
      const pending = await send("GET", "/api/tasks/" + id);
      assert.equal(pending.json().question?.text, "要更新哪个页面？");
      assert.deepEqual(processes.map(child => child.kills), [1]);
      const answer = { text: "更新首页", questionId: pending.json().question.id };
      const url = "/api/tasks/" + id + "/messages";
      assert.equal((await send("POST", url, { ...answer, questionId: id })).statusCode, 409);
      assert.equal((await send("POST", url, answer)).statusCode, 200);
      assert.equal((await send("POST", url, answer)).statusCode, 409);
      assert.equal(store.messages(id).filter(message => message.role === "user").length, 1);
    }
    const review = await wait(id);
    if (askQuestion) assert.deepEqual(processes.map(child => child.kills), [1, 1]);
    assert.equal(review.question, undefined);
    assert.equal(review.task.status, "review", review.task.error);
    assert.ok(review.proposal?.files.some(file => file.path === "tasks.md"));
    const obsolete = await send("POST", "/api/tasks/" + id + "/actions", { action: "approve", revision: 0 });
    assert.equal(obsolete.statusCode, 409);
    assert.deepEqual(review.task.progress, { total: 1, complete: 0, remaining: 1 });
    await beforeApproval?.(id);
    const approved = await send("POST", "/api/tasks/" + id + "/actions", { action: "approve", revision: review.task.revision });
    assert.equal(approved.statusCode, 200, approved.body);
    return id;
  }
  const close = async () => { await workflow.close(); await app.close(); store.db.close(); await rm(root, { recursive: true, force: true }); };
  return { app, store, send, close, project, base, wait, prepare, inputs, processes, allowBrowser: () => { expectFailure = false; } };
}

test("HTTP workflow validates an OpenSpec proposal, archives it and merges the checked Git commit", async () => {
  const f = await fixture(false, true);
  try {
    assert.equal((await f.app.inject({ url: "/api/snapshot" })).statusCode, 401);
    const id = await f.prepare();
    const ready = await f.wait(id);
    assert.equal(ready.task.status, "ready", ready.task.error);
    assert.match(ready.task.archivePath ?? "", /^openspec\/changes\/archive\//);
    assert.ok(ready.proposal?.approvedAt);
    assert.equal(ready.proposal.baseSha, f.base);
    assert.deepEqual(ready.task.progress, { total: 1, complete: 1, remaining: 0 });
    assert.ok(ready.task.verificationId);
    assert.equal(ready.checks[0].exitCode, 0);
    assert.equal(ready.checks[2].runId, ready.runs.at(-1)?.id);
    assert.ok(ready.checks.every(check => check.verificationId === ready.task.verificationId && check.revision === ready.task.revision));
    assert.deepEqual(ready.checks.map(check => check.kind), ["test", "browser", "review"]);
    assert.ok(ready.checks.every(check => check.sha === ready.task.candidateSha && check.success));
    assert.equal(await git(f.project, ["rev-parse", "HEAD"]), f.base);
    assert.deepEqual(f.inputs.map(input => input.role), ["main", "taskLead"]);
    assert.equal(ready.checks[2].output, "已验证首页");
    const check = ready.checks[0];
    for (const changes of [{ sha: f.base }, { revision: 0 }, { verificationId: "previous" }]) {
      f.store.saveCheck({ ...check, ...changes, id: crypto.randomUUID(), output: "stale-evidence" });
    }
    const evidence = await reviewEvidence(f.store, ready.task, new AbortController().signal);
    assert.doesNotMatch(evidence, /stale-evidence/);
    assert.ok(evidence.includes("M\\tindex.html"));
    const response = await f.send("POST", "/api/tasks/" + id + "/actions", { action: "merge" });
    assert.equal(response.statusCode, 200, response.body);
    const final = await f.wait(id);
    assert.equal(final.task.status, "delivered", final.task.error);
    assert.equal(await git(f.project, ["rev-parse", "HEAD"]), final.task.candidateSha);
    assert.match(await readFile(join(f.project, "index.html"), "utf8"), /Delivered/);
    const verify = () => f.send("POST", "/api/tasks/" + id + "/actions", { action: "verify", candidateSha: final.task.candidateSha });
    assert.equal((await verify()).statusCode, 200);
    assert.equal((await f.send("GET", "/api/tasks/" + id)).json().rechecking, true);
    const verified = await f.wait(id);
    assert.equal(verified.task.status, "delivered", verified.task.error);
    assert.equal(verified.task.error, undefined);
    assert.notEqual(verified.task.verificationId, final.task.verificationId);
    assert.equal(verified.checks.at(-1)?.output, "正式复验通过");
    assert.equal(verified.checks.at(-1)?.verificationId, verified.task.verificationId);
    await git(f.project, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "move"]);
    await verify();
    const moved = await f.wait(id);
    assert.equal(moved.task.status, "delivered");
    assert.match(moved.task.error ?? "", /目标分支已变化/);
    assert.equal(moved.task.verificationId, verified.task.verificationId);
    assert.equal(moved.checks.length, verified.checks.length);
  } finally { await f.close(); }
});

test("a failed browser check preserves the candidate and blocks local merge", async () => {
  const f = await fixture(true);
  try {
    const id = await f.prepare();
    const failed = await f.wait(id);
    assert.equal(failed.task.status, "failed", failed.task.error);
    assert.deepEqual(f.processes.map(child => child.kills), [1, 1]);
    assert.equal(failed.task.resumeAt, "verify");
    assert.equal(failed.checks.find(check => check.kind === "browser")?.success, false);
    if (process.env.AGENT_DEVDESK_TEST_REAL_BROWSER === "1") {
      const output = failed.checks.find(check => check.kind === "browser")!.output;
      assert.match(output, /检查元素文字 main 通过/);
      assert.match(output, /精确检查文字 main 失败/);
      assert.ok(failed.checks.find(check => check.kind === "browser")?.screenshot);
      const evidence = await f.send("GET", failed.checks.find(check => check.kind === "browser")!.screenshot!);
      assert.equal(evidence.statusCode, 200);
      assert.match(evidence.headers["content-type"] ?? "", /image\/png/);
    }
    assert.ok(failed.task.candidateSha);
    const response = await f.send("POST", "/api/tasks/" + id + "/actions", { action: "merge" });
    assert.equal(response.statusCode, 409);
    assert.equal(await git(f.project, ["rev-parse", "HEAD"]), f.base);
  } finally { await f.close(); }
});

test("per-project role overrides retain a clear source and can be reset", async () => {
  const f = await fixture();
  try {
    const result = await f.send("POST", "/api/projects", { path: f.project });
    const id = result.json().id;
    const original = (await f.send("GET", "/api/projects/" + id + "/roles")).json();
    assert.equal(original.sources.main, "global");
    const connection = await f.send("POST", "/api/settings/connections", { name: "第二连接", protocol: "openai-completions", baseUrl: "https://models.example/v1", modelId: "fixture", apiKey: "private-model-key" });
    assert.equal(connection.statusCode, 200, connection.body);
    assert.equal(connection.json().hasKey, true);
    const snapshot = await f.send("GET", "/api/snapshot");
    assert.equal(snapshot.json().connections[0].name, "第二连接");
    assert.equal(snapshot.body.includes("private-model-key"), false);
    const role = { ...original.roles[0], instructions: "项目专用指令", modelId: "another-model", connectionId: connection.json().id };
    const changed = (await f.send("PUT", "/api/projects/" + id + "/roles", { roles: [role] })).json();
    assert.equal(changed.sources.main, "project");
    assert.equal(changed.roles[0].modelId, "another-model");
    assert.equal(changed.roles[0].connectionId, connection.json().id);
    const reset = (await f.send("PUT", "/api/projects/" + id + "/roles", { roles: [] })).json();
    assert.equal(reset.sources.main, "global");
  } finally { await f.close(); }
});

test("creating a project from a folder keeps its files intact and reuses the registered identity", async () => {
  const temp = await mkdtemp(join(tmpdir(), "agent-devdesk-folder-"));
  const folder = join(temp, "普通目录");
  await mkdir(folder);
  await writeFile(join(folder, "note.txt"), "original");
  const store = new Store(join(temp, "projects.sqlite"));
  const workflow = new Workflow(store, temp);
  const app = createApi(workflow);
  try {
    const directory = await app.inject({ method: "GET", url: "/api/project-folders?" + new URLSearchParams({ path: temp }) });
    assert.equal(directory.statusCode, 200, directory.body);
    assert.deepEqual(directory.json().folders.map((item: { name: string }) => item.name), ["普通目录"]);
    const inspected = await app.inject({ method: "POST", url: "/api/project-folders/inspect", payload: { path: folder } });
    assert.equal(inspected.statusCode, 200, inspected.body);
    assert.equal(inspected.json().name, "普通目录");
    const file = await app.inject({ method: "POST", url: "/api/project-folders/inspect", payload: { path: join(folder, "note.txt") } });
    assert.equal(file.statusCode, 400);
    const create = (name: string) => app.inject({ method: "POST", url: "/api/projects", payload: { path: folder, name } });
    const created = await create("我的项目");
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json().name, "我的项目");
    assert.equal(created.json().branch, "");
    assert.deepEqual((await create("第二个名字")).json(), created.json());
    assert.equal(await readFile(join(folder, "note.txt"), "utf8"), "original");
    await assert.rejects(readFile(join(folder, ".git", "HEAD")), { code: "ENOENT" });
  } finally {
    await workflow.close();
    await app.close();
    store.db.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("removing a project keeps files and restores the same sessions and tasks after restart", async t => {
  const temp = await mkdtemp(join(tmpdir(), "devdesk-remove-"));
  const folder = join(temp, "demo");
  await mkdir(folder);
  await writeFile(join(folder, "note.txt"), "original");
  const open = () => {
    const store = new Store(join(temp, "projects.sqlite"));
    const workflow = new Workflow(store, temp);
    const app = createApi(workflow);
    const close = async () => {
      await app.close();
      await workflow.close();
      store.db.close();
    };
    return { store, workflow, app, close };
  };
  let service = open();
  t.after(async () => {
    if (service.store.db.open) await service.close();
    await rm(temp, { recursive: true, force: true });
  });
  const { store, workflow, app } = service;
  const project = await workflow.registerProject(folder, "我的项目");
  const other = await workflow.registerProject(temp);
  const roles = store.setOverrides(project.id, [{ id: "main", instructions: "项目自定义指令" }], store.projectRoles(project.id).version);
  const main = store.ensureMain(project.id);
  store.chat(main.id, "user", "保留这条消息");
  store.createSession(project.id);
  const task = workflow.createTask(project, { title: "测试任务", goal: "验收" });
  store.saveQuestion({ id: task.id, taskId: task.id, runId: task.id, role: "taskLead", text: "问题", status: "pending", createdAt: task.createdAt });
  const before = store.sessions(project.id);
  const remove = () => app.inject({ method: "POST", url: "/api/projects/" + project.id + "/remove" });
  store.saveTask({ ...task, status: "implementing" });
  assert.equal((await remove()).statusCode, 409);
  assert.deepEqual(store.project(project.id), project);
  store.saveTask(task);
  assert.equal((await remove()).statusCode, 200);
  assert.equal((await app.inject("/api/sessions/" + main.id)).statusCode, 404);
  assert.equal((await app.inject("/api/tasks/" + task.id)).statusCode, 404);
  assert.equal(await readFile(join(folder, "note.txt"), "utf8"), "original");
  await service.close();
  service = open();
  const snapshot = (await service.app.inject("/api/snapshot")).json();
  assert.deepEqual(snapshot.projects, [other]);
  assert.deepEqual(snapshot.sessions, service.store.sessions(other.id));
  assert.deepEqual(snapshot.emptySessionIds, [service.store.ensureMain(other.id).id]);
  assert.deepEqual(snapshot.tasks, []);
  assert.deepEqual(snapshot.awaitingAnswerTaskIds, []);
  const restored = await service.app.inject({ method: "POST", url: "/api/projects", payload: { path: folder } });
  assert.deepEqual(restored.json(), project);
  assert.deepEqual(service.store.projectRoles(project.id), roles);
  assert.deepEqual(service.store.sessions(project.id), before);
  assert.equal(service.store.mainDetail(main.id).messages[0].text, "保留这条消息");
  assert.deepEqual(service.store.task(task.id), task);
  assert.deepEqual(service.store.awaitingAnswerTaskIds(), [task.id]);
});

test("approval blocks unrelated edits and each role gets its own project settings at handoff", async () => {
  const f = await fixture();
  try {
    const id = await f.prepare(async id => {
      const task = f.store.task(id);
      const config = "/api/projects/" + task.projectId + "/roles";
      const version = (await f.send("GET", config)).json().version;
      const result = await f.send("PUT", config, { version, overrides: [
        { id: "main", modelId: "next-run" },
        { id: "taskLead", instructions: "实施项目指令", modelId: "builder-model" },
        { id: "worker", modelId: "worker-model" },
      ] });
      assert.equal(result.statusCode, 200, result.body);
      await writeFile(join(task.worktree!, "index.html"), "unapproved");
    });
    const blocked = await f.wait(id);
    assert.equal(blocked.task.status, "review");
    assert.match(blocked.task.error!, /index.html/);
    assert.equal(blocked.proposal?.approvedAt, undefined);
    assert.equal(blocked.runs.length, 1);
    await writeFile(join(blocked.task.worktree!, "index.html"), "<main>Before</main>");
    await f.send("POST", "/api/tasks/" + id + "/actions", { action: "approve", revision: 1 });
    const ready = await f.wait(id);
    assert.equal(ready.task.status, "ready", ready.task.error);
    assert.deepEqual(f.inputs.map(input => input.model.modelId), ["fixture", "builder-model"]);
    assert.equal(f.inputs[1].instructions, "实施项目指令");
    assert.equal(ready.runs[0].model, "fixture");
    assert.equal(ready.runs[1].fieldSources?.instructions, "project");
    assert.equal(ready.runs.length, 2);
  } finally { await f.close(); }
});

test("repair hands back the failed report, preserves the archive and runs fresh checks", async () => {
  const f = await fixture(true);
  try {
    const id = await f.prepare();
    const failed = await f.wait(id);
    const actions = "/api/tasks/" + id + "/actions";
    f.allowBrowser();
    const result = await f.send("POST", actions, { action: "repair", candidateSha: failed.task.candidateSha });
    assert.equal(result.statusCode, 200, result.body);
    const ready = await f.wait(id);
    assert.equal(ready.task.status, "ready", ready.task.error);
    assert.ok(f.inputs[2].prompt.includes(failed.checks[1].output.slice(-8000)));
    assert.equal(ready.task.archivePath, failed.task.archivePath);
    assert.notEqual(ready.task.candidateSha, failed.task.candidateSha);
    assert.notEqual(ready.task.verificationId, failed.task.verificationId);
    assert.equal(ready.checks.length, 5);
    assert.equal((await f.send("POST", actions, { action: "merge", candidateSha: failed.task.candidateSha })).statusCode, 409);
    const archive = join(ready.task.worktree!, ready.task.archivePath!, "tasks.md");
    await writeFile(archive, "## 1. Delivery\n\n- [ ] 1.1 Update home page\n");
    await f.send("POST", actions, { action: "verify" });
    const altered = await f.wait(id);
    assert.equal(altered.task.status, "failed");
    assert.match(altered.task.error!, /清单/);
    assert.equal(altered.checks.length, 5);
    assert.equal((await f.send("POST", actions, { action: "plan" })).statusCode, 409);
    assert.equal(await git(f.project, ["rev-parse", "HEAD"]), f.base);
  } finally { await f.close(); }
});

test("refresh after target moves only updates the task and recovery reconciles a completed merge", async () => {
  const f = await fixture();
  try {
    const id = await f.prepare();
    const path = "/api/tasks/" + id;
    const ready = await f.wait(id);
    const file = join(ready.task.worktree!, "index.html");
    const original = await readFile(file, "utf8");
    await writeFile(file, "UNVERIFIED_WORKTREE_CHANGE");
    const pinnedDiff = await f.send("GET", path + "/diff?candidateSha=" + ready.task.candidateSha);
    assert.equal(pinnedDiff.statusCode, 200, pinnedDiff.body);
    assert.match(pinnedDiff.json().diff, /Delivered/);
    assert.doesNotMatch(pinnedDiff.json().diff, /UNVERIFIED_WORKTREE_CHANGE/);
    assert.equal((await f.send("GET", path + "/diff?candidateSha=" + f.base)).statusCode, 409);
    await writeFile(file, original);
    await writeFile(join(f.project, "other.txt"), "other project change");
    await git(f.project, ["add", "other.txt"]);
    await git(f.project, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "other"]);
    const target = await git(f.project, ["rev-parse", "HEAD"]);
    const delivery = (await f.send("GET", path + "/delivery")).json();
    assert.equal(delivery.moved, true);
    assert.equal(delivery.targetSha, target);
    await f.send("POST", path + "/actions", { action: "merge" });
    assert.match((await f.wait(id)).task.error!, /移动/);
    const response = await f.send("POST", path + "/actions", { action: "refresh", candidateSha: delivery.candidateSha, targetSha: target });
    assert.equal(response.statusCode, 200, response.body);
    const refreshed = await f.wait(id);
    assert.equal(refreshed.task.status, "ready", refreshed.task.error);
    assert.equal(refreshed.task.baseSha, target);
    assert.equal(refreshed.proposal?.baseSha, f.base);
    assert.equal(refreshed.checks.length, 6);
    assert.notEqual(refreshed.task.candidateSha, ready.task.candidateSha);
    assert.equal(await git(f.project, ["rev-parse", "HEAD"]), target);
    assert.equal(await readFile(join(refreshed.task.worktree!, "other.txt"), "utf8"), "other project change");
    f.store.update(id, { mergeIntent: refreshed.task.candidateSha });
    await git(f.project, ["merge", "--ff-only", refreshed.task.candidateSha!]);
    await reconcileDeliveries(f.store);
    assert.equal(f.store.task(id).status, "delivered");
    assert.equal(f.store.task(id).mergeSha, refreshed.task.candidateSha);
  } finally { await f.close(); }
});

test("a conflicting target leaves the candidate branch and both working directories intact", async () => {
  const f = await fixture();
  try {
    const id = await f.prepare();
    const { task } = await f.wait(id);
    await writeFile(join(f.project, "index.html"), "<main>Other change</main>");
    await git(f.project, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-am", "conflict"]);
    const targetSha = await git(f.project, ["rev-parse", "HEAD"]);
    const response = await f.send("POST", "/api/tasks/" + id + "/actions", { action: "refresh", candidateSha: task.candidateSha, targetSha });
    assert.equal(response.statusCode, 200, response.body);
    const after = await f.wait(id);
    assert.match(after.task.error!, /已尝试 3 次.*原候选和目标分支已保留/);
    assert.equal(f.inputs.filter(input => input.writePaths?.length).length, 3);
    assert.equal(after.task.candidateSha, task.candidateSha);
    assert.equal(after.task.verificationId, task.verificationId);
    assert.equal(await git(task.worktree!, ["rev-parse", "HEAD"]), task.candidateSha);
    assert.equal(await git(f.project, ["rev-parse", "HEAD"]), targetSha);
    assert.equal(await git(task.worktree!, ["status", "--porcelain"]), "");
    assert.equal(await git(f.project, ["status", "--porcelain"]), "");
  } finally { await f.close(); }
});

test("attachments persist separately and reach only the owning conversation and task", async () => {
  const f = await fixture();
  try {
    const pid = (await f.send("POST", "/api/projects", { path: f.project })).json().id;
    const session = f.store.ensureMain(pid);
    const url = "/api/sessions/" + session.id + "/messages";
    const image = { name: "示例.png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
    const doc = zipSync({ "word/document.xml": strToU8("<w:p><w:t>正文 &amp; 示例</w:t></w:p>") });
    const attachments = [image, { name: "说明.docx", data: Buffer.from(doc).toString("base64") },
      { name: "source.ts", data: Buffer.from("const value = 123").toString("base64") }, { name: "binary.bin", data: "AP8=" }];
    for (const invalid of [[], Array(9).fill(image), [{ ...image, name: "../test.png" }], [{ ...image, data: "invalid" }], [{ ...image, data: "AP8=" }]]) {
      assert.equal((await f.send("POST", url, { attachments: invalid })).statusCode, 400);
    }
    assert.equal(f.store.mainDetail(session.id).messages.length, 0);
    const sent = await f.send("POST", url, { attachments });
    assert.equal(sent.statusCode, 200, sent.body);
    assert.ok(!sent.body.includes(image.data));
    assert.equal(sent.json().session.name, image.name);
    const files = f.store.mainDetail(session.id).messages[0].attachments!;
    assert.deepEqual(files.map(file => file.status), ["image", "text", "text", "stored"]);
    assert.deepEqual(f.inputs[0].images, [{ type: "image", data: image.data, mimeType: "image/png" }]);
    assert.match(f.inputs[0].prompt, /正文 & 示例/);
    assert.match(f.inputs[0].prompt, /const value = 123/);
    assert.match(f.inputs[0].prompt, /仅保留原件/);
    assert.ok(!f.inputs[0].prompt.includes(image.data));
    const original = "/api/attachments/" + files[0].id;
    assert.equal((await f.app.inject({ url: original })).statusCode, 401);
    assert.deepEqual((await f.send("GET", original)).rawPayload, Buffer.from(image.data, "base64"));
    const other = f.store.createSession(pid);
    await f.send("POST", "/api/sessions/" + other.id + "/messages", { text: "继续" });
    assert.deepEqual(f.inputs[1].images, []);
    assert.doesNotMatch(f.inputs[1].prompt, /const value/);
    const task = await f.send("POST", "/api/projects/" + pid + "/tasks", { title: "核对附件", goal: "确认文件内容" });
    assert.equal(task.statusCode, 200, task.body);
    const id = task.json().id;
    const reply = await f.send("POST", "/api/tasks/" + id + "/messages", { text: "请看", attachments: [image] });
    assert.equal(reply.statusCode, 200, reply.body);
    const reopened = new Store(join(f.project, "..", "data", "site.sqlite"));
    try {
      assert.deepEqual(reopened.mainDetail(session.id).messages[0].attachments, files);
      assert.deepEqual(reopened.attachment(files[3].id).bytes, Buffer.from([0, 255]));
      assert.equal(reopened.detail(id).messages[0].attachments?.[0].name, image.name);
    } finally { reopened.db.close(); }
  } finally { await f.close(); }
});

test("main session model and reasoning choices stay local and reset to Main", async () => {
  const f = await fixture();
  try {
    const projectId = (await f.send("POST", "/api/projects", { path: f.project })).json().id;
    const first = f.store.ensureMain(projectId);
    const other = f.store.createSession(projectId);
    const url = "/api/sessions/" + first.id;
    assert.deepEqual((await f.send("GET", "/api/snapshot")).json().emptySessionIds.sort(), [first.id, other.id].sort());
    const connection = (await f.send("POST", "/api/settings/connections", {
      name: "second", modelId: "alternate", protocol: "openai-responses", baseUrl: "http://127.0.0.1:1/v1",
    })).json();
    const save = (body: object) => f.send("POST", url + "/preferences", body);
    assert.equal((await save({ connectionId: other.id })).statusCode, 404);
    assert.equal((await save({ thinkingLevel: "invalid" })).statusCode, 400);
    assert.equal((await save({ tools: ["bash"] })).statusCode, 400);
    const selection = { connectionId: connection.id, thinkingLevel: "high" };
    assert.deepEqual((await save(selection)).json().session.preferences, selection);
    assert.equal((await f.send("POST", url + "/messages", { text: "查看项目" })).statusCode, 200);
    assert.equal(f.inputs[0].model.modelId, "alternate");
    assert.equal(f.inputs[0].thinkingLevel, "high");
    assert.deepEqual((await f.send("GET", "/api/snapshot")).json().emptySessionIds, [other.id]);
    assert.equal((await f.send("GET", "/api/sessions/" + other.id)).json().session.preferences, undefined);
    assert.equal(f.store.defaultConnectionId(), null);
    assert.equal((await save({})).json().defaults.modelId, "fixture");
    assert.equal((await f.send("POST", url + "/messages", { text: "继续" })).statusCode, 200);
    assert.equal(f.inputs[1].model.modelId, "fixture");
    assert.equal(f.inputs[1].thinkingLevel, undefined);
  } finally { await f.close(); }
});

test("project discussions persist independently and only reviewed proposals create linked tasks", async () => {
  const f = await fixture(false, false, "configure");
  try {
    const register = async () => (await f.send("POST", "/api/projects", { path: f.project })).json().id;
    const projectId = await register();
    assert.equal(await register(), projectId);
    const snapshot = async () => (await f.send("GET", "/api/snapshot")).json() as import("@agent-devdesk/contracts").Snapshot;
    const initial = await snapshot();
    assert.equal(initial.sessions.length, 1);
    assert.equal(initial.sessions[0].target, "main");
    const session = (await f.send("POST", "/api/projects/" + projectId + "/sessions", {})).json();
    assert.notEqual(session.id, initial.sessions[0].id);
    const url = "/api/sessions/" + session.id;
    const send = (action: string, body: object) => f.send("POST", url + "/" + action, body);
    const wait = async () => {
      for (let index = 0; index < 1000; index++) {
        const detail = (await f.send("GET", url)).json();
        if (!detail.busy) {
          assert.equal(detail.error, undefined, detail.error);
          return detail;
        }
        await new Promise(done => setTimeout(done, 30));
      }
      throw new Error("session timeout");
    };
    const started = (await send("messages", { text: "项目做了什么" })).json();
    assert.equal(started.busy, "chat");
    const { startedAt } = started.activity;
    assert.equal(new Date(startedAt).toISOString(), startedAt);
    const chat = await wait();
    assert.equal(chat.messages.length, 2);
    assert.equal(chat.activity, undefined);
    assert.equal(chat.messages[0].activity, undefined);
    assert.deepEqual(chat.messages[1].activity, { startedAt, total: 13, tools: [...Array(11).fill("read"), "grep"] });
    assert.ok(chat.messages[1].createdAt >= startedAt);
    assert.equal(chat.session.name, "项目做了什么");
    assert.equal(chat.scope, undefined);
    assert.equal((await snapshot()).tasks.length, 0);
    assert.equal((await send("edits", { action: "workspace", workspaceMode: "isolated" })).statusCode, 200);
    await send("messages", { text: "更新首页" });
    const scope = (await wait()).scope;
    assert.equal((await send("plan", { scopeId: session.id })).statusCode, 409);
    await send("plan", { scopeId: scope.id });
    const draft = (await wait()).proposal;
    assert.equal(draft.baseSha, f.base);
    assert.equal((await snapshot()).tasks.length, 0);
    assert.equal((await send("reject", { version: draft.id })).statusCode, 200);
    assert.equal((await send("confirm", { proposalId: draft.id })).statusCode, 409);
    assert.equal((await snapshot()).tasks.length, 0);
    for (let i = 1; i <= 2; i++) {
      await send("messages", { text: "更新首页" });
      await send("plan", { scopeId: (await wait()).scope.id });
      const proposal = (await wait()).proposal;
      const approval = i === 1 ? "human" : "auto";
      const payload = { proposalId: proposal.id, approval, ...(i === 1 ? {} : {
        previewCommand: "node preview.mjs", testCommand: "node --version",
        browserSteps: [{ kind: "goto", value: "/" }, { kind: "text", selector: "main", value: "Delivered" }],
      }) };
      assert.equal((await send("confirm", payload)).statusCode, 200);
      assert.equal((await send("confirm", payload)).statusCode, 409);
      assert.equal((await wait()).proposal, undefined);
      const { task } = await f.wait(proposal.id);
      assert.equal(task.status, i === 1 ? "ready" : "delivered", task.error);
      assert.equal(task.deliveryPolicy?.approval, approval);
      assert.equal(task.originMainSessionId, session.id);
      assert.equal(task.testCommand, "node --version");
      assert.equal(task.previewCommand, "node preview.mjs");
      assert.equal(task.browserSteps?.at(-1)?.kind, "text");
      assert.throws(() => f.store.update(task.id, { deliveryPolicy: undefined }), /合入策略/);
      const detail = f.store.detail(task.id);
      const report = detail.checks.find(check => check.delivery);
      assert.ok(report?.delivery);
      const materialUrl = "/api/tasks/" + task.id + "/reviews/" + report.id + "/materials/";
      assert.equal((await f.send("GET", materialUrl + crypto.randomUUID())).statusCode, 404);
      const file = await f.send("GET", materialUrl + report.delivery.evidence[0].id);
      assert.equal(file.statusCode, 200, file.body);
      assert.equal(file.body, "<main>Delivered</main>");
      assert.equal(file.headers["content-type"], "application/octet-stream");
      const builder = detail.runs.find(run => run.role === "taskLead");
      assert.ok(builder && detail.messages.some(message => message.runId === builder.id && message.role === "taskLead"));
      const changes = await f.send("GET", "/api/tasks/" + task.id + "/changes");
      assert.equal(changes.statusCode, 200);
      assert.deepEqual(changes.json().find((item: { path: string }) => item.path === "index.html"),
        i === 1 ? { path: "index.html", added: 1, deleted: 1 } : undefined);
      if (i === 1) {
        const diff = await f.send("GET", "/api/tasks/" + task.id + "/file-diff?path=index.html");
        assert.equal(diff.statusCode, 200, diff.body);
        assert.match(diff.json().diff, /\+<main>Delivered<\/main>/);
      }
      const board = await snapshot();
      assert.equal(board.tasks.length, i);
      assert.equal(board.tasks.at(-1)?.activity?.passed, 3);
      assert.equal(board.sessions.filter(row => row.taskId === task.id).length, 1);
      assert.equal((await send("confirm", payload)).statusCode, 409);
      const act = (args: object) => f.send("POST", "/api/tasks/" + task.id + "/actions", args);
      if (i === 1) {
        const approve = { action: "merge", revision: task.revision, candidateSha: task.candidateSha, verificationId: task.verificationId, goalVersion: 1 };
        for (const stale of [{ verificationId: proposal.id }, { revision: 0 }, { candidateSha: f.base }, { goalVersion: 2 }]) {
          assert.equal((await act({ ...approve, ...stale })).statusCode, 409);
        }
        assert.equal((await act({ action: "merge" })).statusCode, 409);
        assert.equal(await git(f.project, ["rev-parse", "HEAD"]), f.base);
        assert.equal((await act(approve)).statusCode, 200);
      }
      const { task: result, checks } = await f.wait(task.id);
      assert.equal(result.status, "delivered", result.error);
      assert.equal(result.mergeApproval?.source, i === 1 ? "workbench" : "policy");
      assert.equal(result.mergeApproval?.candidateSha, result.mergeSha);
      assert.notEqual(result.mergeApproval?.verificationId, result.verificationId);
      for (const batch of [result.mergeApproval?.verificationId, result.verificationId]) {
        assert.deepEqual(checks.filter(check => check.verificationId === batch && check.success).map(check => check.kind), ["test", "browser", "review"]);
      }
      assert.equal(await git(f.project, ["rev-parse", "HEAD"]), result.mergeSha);
      const delivery = (await wait()).messages.at(-1);
      assert.equal(delivery.taskId, task.id);
      assert.match(delivery.text, /已合入/);
    }
    const reopened = new Store(f.store.db.name);
    try {
      assert.equal(reopened.sessions().length, 4);
      assert.deepEqual(reopened.mainDetail(session.id).messages[1].activity, chat.messages[1].activity);
      assert.equal(reopened.mainDetail(session.id).messages.length, (await wait()).messages.length);
    } finally { reopened.db.close(); }
  } finally { await f.close(); }
});

test("changing a goal preserves the old checkout but requires a fresh proposal, approval and evidence", async () => {
  const f = await fixture();
  try {
    const id = await f.prepare();
    const path = "/api/tasks/" + id;
    const previous = (await f.wait(id)).task;
    assert.equal(previous.status, "ready", previous.error);
    assert.ok(previous.candidateSha && previous.worktree);
    const input = { goal: "按新版目标更新首页", version: 1, updatedAt: previous.updatedAt,
      candidateSha: previous.candidateSha, revision: previous.revision };
    assert.equal((await f.send("POST", path + "/goal", { ...input, version: 2 })).statusCode, 409);
    const model = f.store.model();
    const events: string[] = [];
    const emit = f.store.emit;
    f.store.emit = event => { events.push(event.kind); emit(event); };
    f.store.setModel({ ...model, modelId: "" });
    const blocked = await f.send("POST", path + "/goal", input);
    assert.equal(blocked.json().code, "MODEL_REQUIRED");
    assert.deepEqual(f.store.task(id), previous);
    assert.equal(f.store.events(id).some(event => event.kind === "goal.changed"), false);
    assert.deepEqual(events, []);
    f.store.setModel(model);
    assert.equal((await f.send("POST", path + "/goal", input)).statusCode, 200);
    assert.equal(events.filter(kind => kind === "goal.changed").length, 1);
    assert.equal((await f.send("POST", path + "/goal", input)).statusCode, 409);
    const next = await f.wait(id);
    assert.equal(next.task.status, "review", next.task.error);
    assert.equal(next.task.goalVersion, 2);
    assert.equal((await f.send("POST", path + "/messages", { goalVersion: 1, text: "过期的补充" })).statusCode, 409);
    assert.equal((await f.send("PUT", path + "/config", { goalVersion: 1, testCommand: "old" })).statusCode, 409);
    assert.equal((await f.send("POST", path + "/messages", { goalVersion: 2, text: "进度" })).statusCode, 200);
    assert.equal(next.task.goalHistory?.[0].candidateSha, previous.candidateSha);
    assert.equal(next.task.goalHistory?.[0].worktree, previous.worktree);
    assert.notEqual(next.task.worktree, previous.worktree);
    assert.equal(await git(previous.worktree, ["rev-parse", "HEAD"]), previous.candidateSha);
    assert.equal(next.task.verificationId, undefined);
    assert.equal(next.task.candidateSha, undefined);
    assert.equal(next.proposal?.approvedAt, undefined);
    assert.equal(next.proposal?.revision, previous.revision + 1);
    for (const [endpoint, payload] of [
      ["/actions", { action: "plan" }], ["/actions", { action: "cancel", goalVersion: 1 }],
      ["/workers/cancel", { workerId: "page", round: 1, goalVersion: 1 }], ["/questions/cancel", { goalVersion: 1 }],
    ] as const) {
      const stale = await f.send("POST", path + endpoint, payload);
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().code, "GOAL_CHANGED");
    }
    assert.equal((await f.send("POST", path + "/actions", { action: "approve", goalVersion: 2, revision: previous.revision })).statusCode, 409);
    assert.equal((await f.send("POST", path + "/actions", { action: "merge", goalVersion: 2, candidateSha: previous.candidateSha })).statusCode, 409);
    assert.equal((await f.send("POST", path + "/actions", { action: "approve", goalVersion: 2, revision: next.task.revision })).statusCode, 200);
    const rebuilt = (await f.wait(id)).task;
    assert.equal(rebuilt.status, "ready", rebuilt.error);
    assert.notEqual(rebuilt.verificationId, previous.verificationId);
    assert.equal(await git(f.project, ["rev-parse", "HEAD"]), f.base);
  } finally { await f.close(); }
});

test("Main streams, drains queued attachments in order, and leaves unsent work paused on cancellation", async () => {
  const f = await fixture();
  try {
    const project = (await f.send("POST", "/api/projects", { path: f.project })).json();
    const id = f.store.ensureMain(project.id).id;
    const replies: string[] = [];
    let release = Promise.withResolvers<void>();
    const { Discussions } = await import("../src/workflow/discussions.js");
    const discussions = new Discussions(f.store, f.project, async (input, signal, emit) => {
      const trace = { id: "local", kind: "tool", name: "grep", pattern: "queue", path: "." } as const;
      emit("agent.tool_started", "搜索", { tool: "grep", args: "private" }, { ...trace, status: "running" });
      emit("agent.output_delta", "已读取");
      if (input.prompt.includes("当前用户消息\n等一下")) {
        await Promise.race([release.promise, new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
      }
      emit("agent.tool_completed", "private", { tool: "grep" }, { ...trace, status: "completed", count: 1 });
      replies.push(input.prompt);
      return "完整回复";
    }, () => assert.fail(), text => text);
    const live: string[] = [];
    discussions.emit = item => { if (item.delta) live.push(item.delta); };
    const idle = async () => {
      for (let n = 0; n < 200 && discussions.detail(id).busy; n++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(discussions.detail(id).busy, undefined);
    };
    discussions.message(id, "等一下");
    await Promise.resolve();
    assert.equal(discussions.detail(id).activity?.stream, "已读取");
    assert.equal(discussions.detail(id).activity?.trace?.[0]?.status, "running");
    const { prepareAttachments } = await import("../src/domain/attachments.js");
    const files = await prepareAttachments([{ name: "notes.txt", data: Buffer.from("queue-test").toString("base64") }]);
    discussions.queue(id, "第二条", files);
    discussions.queue(id, "第三条", []);
    release.resolve();
    await idle();
    assert.equal(replies.length, 3);
    const saved = discussions.detail(id).messages.at(-1)?.activity;
    assert.deepEqual(saved?.trace, [{ id: "local", kind: "tool", name: "grep", pattern: "queue", path: ".", status: "completed", count: 1 }]);
    assert.doesNotMatch(JSON.stringify(saved), /private/);
    assert.match(replies[1], /queue-test/);
    assert.match(replies[2], /当前用户消息\n第三条/);
    assert.deepEqual(live, ["已读取", "已读取", "已读取"]);
    assert.equal(f.store.queued(id).length, 0);
    release = Promise.withResolvers<void>();
    discussions.message(id, "等一下");
    await Promise.resolve();
    discussions.queue(id, "保留", []);
    discussions.cancel(id);
    await idle();
    assert.equal(discussions.detail(id).messages.at(-1)?.text, "已读取");
    const [pending] = f.store.queued(id);
    assert.equal(pending.text, "保留");
    discussions.queuedAction(id, pending.id, "resume");
    await idle();
    assert.equal(replies.length, 4);
    assert.throws(() => discussions.queuedAction(id, pending.id, "resume"));
    await discussions.close();
  } finally { await f.close(); }
});

test("resuming an approved task restores persisted checklist marks without passing delivery", async () => {
  const f = await fixture(false, false, "skip");
  try {
    const id = await f.prepare();
    const { task } = await f.wait(id);
    assert.equal(task.resumeAt, "implement");
    assert.equal(task.progress?.complete, 0);
    // Simulate a stop after writing the approved checkbox, before recording totals.
    const file = join(task.worktree!, "openspec", "changes", task.changeId!, "tasks.md");
    const original = await readFile(file, "utf8");
    await writeFile(file, original.replace("[ ]", "[x]"));
    f.store.update(id, { status: "implementing" });
    f.store.recover();
    assert.equal(f.store.task(id).status, "interrupted");
    const response = await f.send("POST", "/api/tasks/" + id + "/actions", { action: "resume" });
    assert.equal(response.statusCode, 200, response.body);
    const resumed = await f.wait(id);
    assert.deepEqual(resumed.task.progress, { total: 1, complete: 1, remaining: 0 });
    assert.equal(resumed.task.status, "failed");
    assert.match(resumed.task.error!, /尚未提交/);
    assert.equal(resumed.task.candidateSha, undefined);
    assert.deepEqual(resumed.checks, []);
    assert.equal(await git(f.project, ["rev-parse", "HEAD"]), f.base);
  } finally { await f.close(); }
});

for (const mode of ["skip", "tamper"] as const) {
  test("a lead cannot publish by prose or modify a submitted candidate · " + mode, async () => {
    const f = await fixture(false, false, mode);
    try {
      const id = await f.prepare();
      const detail = await f.wait(id);
      assert.equal(detail.task.status, "failed");
      if (mode === "skip") assert.ok(detail.messages.some(message => message.role === "taskLead" && message.text === "文字声称检查完成"));
      assert.match(detail.task.error!, mode === "skip" ? /尚未提交/ : /发生变化/);
      assert.equal(detail.checks.some(check => check.kind === "review"), false);
      assert.equal((await f.send("POST", "/api/tasks/" + id + "/actions", { action: "merge" })).statusCode, 409);
      assert.equal(await git(f.project, ["rev-parse", "HEAD"]), f.base);
    } finally { await f.close(); }
  });
}

test("auto delivery keeps a merged non-application task locked across a failed recheck and recovery", async () => {
  const f = await fixture();
  try {
    const id = await f.prepare(async id => {
      const task = f.store.task(id);
      // Seed policy at creation for this direct-task fixture. fail only the first post-merge check.
      const marker = join(f.project, "..", "attempt");
      const command = "node -e \"const fs=require('node:fs'),file=" + JSON.stringify(marker).replaceAll('"', "'") +
        ";const n=fs.existsSync(file)?Number(fs.readFileSync(file)):0;fs.writeFileSync(file,String(n+1));process.exit(n===1?1:0)\"";
      f.store.saveTask({ ...task, deliveryPolicy: { approval: "auto", evidenceRequired: true }, verification: "non_application",
        testCommand: command, previewCommand: undefined, browserSteps: undefined });
    });
    const failed = (await f.wait(id)).task;
    assert.equal(failed.status, "failed", failed.error);
    assert.match(failed.error ?? "", /已合入，正式复验/);
    assert.ok(failed.mergeSha);
    assert.equal(failed.mergeSha, await git(f.project, ["rev-parse", "HEAD"]));
    assert.equal(failed.resumeAt, "verify");
    const act = (action: string) => f.send("POST", "/api/tasks/" + id + "/actions", { action });
    for (const action of ["repair", "plan", "merge", "refresh"]) assert.equal((await act(action)).statusCode, 409);
    await reconcileDeliveries(f.store);
    assert.equal(f.store.task(id).status, "failed");
    f.store.update(id, { mergeSha: undefined, status: "ready" });
    await reconcileDeliveries(f.store);
    assert.equal(f.store.task(id).status, "interrupted");
    assert.equal(f.store.task(id).mergeSha, failed.mergeSha);
    assert.equal((await act("resume")).statusCode, 200);
    const { task, checks } = await f.wait(id);
    assert.equal(task.status, "delivered", task.error);
    assert.equal(task.mergeSha, failed.mergeSha);
    assert.notEqual(task.verificationId, failed.verificationId);
    assert.deepEqual(checks.map(c => c.kind), ["test", "review", "test", "test", "review"]);
    assert.deepEqual(checks.map(c => c.success), [true, true, false, true, true]);
    assert.equal(task.mergeApproval?.verificationId, failed.verificationId);
  } finally { await f.close(); }
});

for (const source of ['workbench', 'task_chat']) {
  test('explicit feedback from ' + source + ' repairs only the current candidate and never merges it', async () => {
    const f = await fixture()
    try {
      const id = await f.prepare()
      const { task } = await f.wait(id)
      assert.equal(task.status, 'ready', task.error)
      const request = {
        source, revision: task.revision, goalVersion: task.goalVersion ?? 1, candidateSha: task.candidateSha,
        verificationId: task.verificationId, feedback: '请按原验收范围修改首页标题。',
      }
      const post = (override: object = {}) => f.send('POST', '/api/tasks/' + id + '/request-changes', { ...request, ...override })
      const before = f.store.messages(id)
      for (const stale of [{ revision: 0 }, { goalVersion: 2 }, { candidateSha: f.base }, { verificationId: id }]) {
        assert.equal((await post(stale)).statusCode, 409)
      }
      assert.equal((await post({ feedback: ' ' })).statusCode, 400)
      assert.equal((await post({ action: 'merge' })).statusCode, 400)
      assert.deepEqual(f.store.messages(id), before)
      assert.equal(f.store.task(id).verificationId, task.verificationId)
      const configured = f.store.model()
      f.store.setModel({ ...configured, modelId: '' })
      assert.equal((await post()).statusCode, 409)
      assert.deepEqual(f.store.messages(id), before)
      assert.equal(f.store.task(id).verificationId, task.verificationId)
      f.store.setModel(configured)
      const response = await post()
      assert.equal(response.statusCode, 200, response.body)
      assert.equal(response.json().status, 'implementing')
      assert.equal(response.json().verificationId, undefined)
      assert.equal((await post()).statusCode, 409)
      const repaired = await f.wait(id)
      assert.equal(repaired.task.status, 'ready', repaired.task.error)
      assert.equal(repaired.task.revision, task.revision)
      assert.equal(repaired.task.archivePath, task.archivePath)
      assert.notEqual(repaired.task.verificationId, task.verificationId)
      assert.notEqual(repaired.task.candidateSha, task.candidateSha)
      assert.equal(repaired.task.mergeSha, undefined)
      assert.equal(repaired.task.mergeApproval, undefined)
      assert.equal(await git(f.project, ['rev-parse', 'HEAD']), f.base)
      assert.ok(f.inputs.at(-1)?.prompt.includes(request.feedback))
      const messages = repaired.messages.filter(message => message.text === request.feedback)
      assert.equal(messages.length, 1)
      assert.deepEqual(repaired.events.find(item => item.kind === 'delivery.changes_requested')?.data, {
        source, revision: request.revision, goalVersion: request.goalVersion, candidateSha: task.candidateSha,
        verificationId: task.verificationId, messageId: messages[0].id,
      })
      assert.equal((await post()).statusCode, 409)
      const latest = { verificationId: repaired.task.verificationId, candidateSha: repaired.task.candidateSha }
      const automatic = f.store.saveTask({ ...repaired.task, id: crypto.randomUUID(), deliveryPolicy: { approval: 'auto', evidenceRequired: true } })
      assert.equal((await f.send('POST', '/api/tasks/' + automatic.id + '/request-changes', { ...request, ...latest })).statusCode, 409)
      f.store.update(id, { mergeIntent: repaired.task.candidateSha })
      assert.equal((await post(latest)).statusCode, 409)
      f.store.update(id, { mergeIntent: undefined, mergeSha: repaired.task.candidateSha })
      assert.equal((await post(latest)).statusCode, 409)
    } finally { await f.close() }
  })
}

test("a plain folder can draft and review without creating a repository or executing an unversioned task", async () => {
  const f = await fixture();
  try {
    const folder = join(f.project, "..", "novel");
    await mkdir(folder);
    await writeFile(join(folder, "chapter.md"), "第一章");
    const { id } = (await f.send("POST", "/api/projects", { path: folder })).json();
    const open = await f.send("POST", "/api/projects/" + id + "/engine", {});
    assert.equal(open.json().code, "PROJECT_FOLDER_ONLY");
    const session = (await f.send("POST", "/api/projects/" + id + "/sessions", {})).json();
    const url = "/api/sessions/" + session.id;
    const post = (action: string, body: object) => f.send("POST", url + "/" + action, body);
    const wait = async () => {
      for (let i = 0; i < 1000; i++) {
        const detail = (await f.send("GET", url)).json();
        if (!detail.busy) return detail;
        await new Promise(done => setTimeout(done, 30));
      }
      throw new Error("session timeout");
    };
    await post("messages", { text: "更新首页" });
    const scopeId = (await wait()).scope.id;
    assert.equal((await post("plan", { scopeId })).statusCode, 200);
    const { proposal, error } = await wait();
    assert.ok(proposal?.files.length, error);
    assert.equal(proposal.baseSha, undefined);
    assert.equal(proposal.targetBranch, undefined);
    assert.equal(f.inputs.at(-1)?.sourceProject, f.store.project(id).path);
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual(await readdir(folder), ["chapter.md"]);
    await assert.rejects(readdir(f.inputs.at(-1)!.cwd), { code: "ENOENT" });
    assert.equal((await post("confirm", { proposalId: proposal.id })).statusCode, 409);
    assert.equal(f.store.tasks(id).length, 0);
    assert.equal((await post("plan", { scopeId })).statusCode, 409);
    const replan = () => post("plan", { scopeId, draftId: proposal.id });
    await git(folder, ["init", "-b", "main"]);
    await replan();
    const failed = await wait();
    assert.match(failed.error, /初始提交/);
    assert.equal(failed.proposal.id, proposal.id);
    await git(folder, ["add", "chapter.md"]);
    await git(folder, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "initial"]);
    await replan();
    const next = await wait();
    assert.equal(next.proposal.baseSha, await git(folder, ["rev-parse", "HEAD"]), next.error);
    assert.notEqual(next.proposal.id, proposal.id);
    assert.equal((await replan()).statusCode, 409);
  } finally { await f.close(); }
});

for (const approval of ["auto", "human"] as const) test("conflict refresh binds a new verification to " + approval + " delivery", async () => {
  const f = await fixture(false, false, approval === "auto" ? "retry-conflict" : "normal");
  try {
    const id = await f.prepare(async id => {
      const task = f.store.task(id);
      f.store.saveTask({ ...task, deliveryPolicy: { approval, evidenceRequired: true }, verification: "non_application",
        previewCommand: undefined, browserSteps: undefined });
      await writeFile(join(f.project, "index.html"), "<header>latest header</header>");
      await git(f.project, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-am", "update header"]);
      await writeFile(join(f.project, "notes.txt"), "mine");
    });
    const initial = (await f.wait(id)).task;
    const actions = "/api/tasks/" + id + "/actions";
    if (approval === "human") {
      assert.equal(initial.status, "ready", initial.error);
      const request = { action: "merge", revision: initial.revision, candidateSha: initial.candidateSha,
        verificationId: initial.verificationId, goalVersion: initial.goalVersion ?? 1 };
      const response = await f.send("POST", actions, request);
      assert.equal(response.statusCode, 200, response.body);
      const next = (await f.wait(id)).task;
      assert.equal(next.status, "ready", next.error);
      assert.notEqual(next.candidateSha, initial.candidateSha);
      assert.notEqual(next.verificationId, initial.verificationId);
      assert.equal(next.mergeApproval, undefined);
      assert.equal((await f.send("POST", actions, request)).statusCode, 409);
      assert.equal(await readFile(join(f.project, "index.html"), "utf8"), "<header>latest header</header>");
    } else {
      assert.equal(initial.status, "delivered", initial.error);
      assert.equal(initial.mergeApproval?.candidateSha, initial.mergeSha);
      assert.equal(f.inputs.filter(input => input.writePaths?.length).length, 2);
      assert.ok(f.store.checks(id).some(check => !check.success && check.sha !== initial.mergeSha));
      assert.equal(await readFile(join(f.project, "index.html"), "utf8"), "<main>Delivered with latest header</main>");
    }
    assert.equal(await readFile(join(f.project, "notes.txt"), "utf8"), "mine");
  } finally { await f.close(); }
});

async function discussionDraft(f: Awaited<ReturnType<typeof fixture>>, isolated = false) {
  const projectId = (await f.send("POST", "/api/projects", { path: f.project })).json().id;
  const session = f.store.ensureMain(projectId);
  const url = "/api/sessions/" + session.id;
  const send = (action: string, body: object) => f.send("POST", url + "/" + action, body);
  async function wait() {
    for (let i = 0; i < 1000; i++) {
      const detail = (await f.send("GET", url)).json();
      if (!detail.busy) {
        assert.equal(detail.error, undefined, detail.error);
        return detail;
      }
      await new Promise(done => setTimeout(done, 30));
    }
    throw new Error("session timeout");
  }
  const mode = (workspaceMode: string) => send("edits", { action: "workspace", workspaceMode });
  if (isolated) assert.equal((await mode("isolated")).statusCode, 200);
  await send("messages", { text: "更新首页" });
  await send("plan", { scopeId: (await wait()).scope.id });
  const draft = (await wait()).proposal;
  assert.equal(draft.workspaceMode, isolated ? "isolated" : "shared");
  const confirm = (approval: string) => send("confirm", {
    proposalId: draft.id, approval, testCommand: "node --version", previewCommand: "node preview.mjs",
    browserSteps: [{ kind: "goto", value: "/" }, { kind: "text", selector: "main", value: "Delivered" }],
  });
  return { draft, confirm, wait, mode, projectId };
}

test("shared proposal stays in the current checkout and preserves unrelated changes", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.project, "staged.txt"), "staged");
    await git(f.project, ["add", "staged.txt"]);
    await writeFile(join(f.project, "staged.txt"), "unstaged");
    const state = () => Promise.all([["worktree", "list"], ["branch", "--list"], ["diff", "--cached"], ["status", "--short", "--", "staged.txt"]].map(args => git(f.project, args)));
    const before = await state();
    const d = await discussionDraft(f);
    assert.deepEqual(await state(), before);
    assert.doesNotMatch(await git(f.project, ["status", "--short"]), /openspec/);
    assert.equal((await d.confirm("auto")).statusCode, 409);
    assert.equal((await d.mode("isolated")).statusCode, 200);
    assert.equal((await d.confirm("human")).statusCode, 409);
    assert.equal((await d.mode("shared")).statusCode, 200);
    assert.equal((await d.confirm("human")).statusCode, 200);
    await d.wait();
    const { task } = await f.wait(d.draft.id);
    assert.equal(task.status, "delivered", task.error);
    assert.equal(task.worktree, f.store.project(d.projectId).path);
    assert.equal(task.workspaceMode, "shared");
    assert.equal(task.mergeSha, undefined);
    assert.equal(task.archivePath, undefined);
    assert.deepEqual(await state(), before);
    assert.equal(await readFile(join(f.project, "staged.txt"), "utf8"), "unstaged");
    assert.match(await readFile(join(f.project, "index.html"), "utf8"), /Delivered/);
  } finally { await f.close(); }
});

test("failed isolated proposal migrates only untouched work and requires fresh review", async () => {
  const f = await fixture(false, false, "skip");
  try {
    const d = await discussionDraft(f, true);
    assert.equal((await d.confirm("auto")).statusCode, 200);
    await d.wait();
    const { task } = await f.wait(d.draft.id);
    assert.equal(task.status, "failed");
    const migrate = (goalVersion = 1) => f.send("POST", "/api/tasks/" + task.id + "/migrate-shared", { revision: task.revision, goalVersion });
    assert.equal((await migrate(2)).statusCode, 409);
    const unrelated = join(task.worktree!, "other.txt");
    await writeFile(unrelated, "preserve");
    assert.equal((await migrate()).statusCode, 409);
    assert.equal(await readFile(unrelated, "utf8"), "preserve");
    await rm(unrelated);
    const path = join("openspec", "changes", task.changeId!, "tasks.md");
    const existing = join(f.project, "openspec", "changes", task.changeId!);
    await mkdir(existing, { recursive: true });
    await writeFile(join(f.project, path), "other proposal");
    assert.equal((await migrate()).statusCode, 409);
    assert.equal(await readFile(join(f.project, path), "utf8"), "other proposal");
    assert.equal(f.store.task(task.id).revision, task.revision);
    await rm(existing, { recursive: true });
    const response = await migrate();
    assert.equal(response.statusCode, 200, response.body);
    const moved = f.store.detail(task.id);
    assert.equal(moved.task.previousWorktree, task.worktree);
    assert.equal(moved.task.status, "review");
    assert.equal(moved.task.workspaceMode, "shared");
    assert.equal(moved.task.deliveryPolicy?.approval, "human");
    assert.equal(moved.task.revision, task.revision + 1);
    assert.equal(moved.proposal?.approvedAt, undefined);
    assert.equal(await readFile(join(f.project, path), "utf8"), await readFile(join(task.worktree!, path), "utf8"));
    assert.equal((await migrate()).statusCode, 409);
  } finally { await f.close(); }
});
