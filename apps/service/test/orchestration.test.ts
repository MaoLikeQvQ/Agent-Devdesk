import assert from "node:assert/strict";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../src/storage/store.js";
import { resolveRoleRun, workerThinkingLevel } from "../src/workflow/role-run.js";
import { changeGoal } from "../src/workflow/goals.js";
import { Workflow } from "../src/workflow/workflow.js";
import { git } from "../src/workspace/commands.js";
import { runAgent } from "../src/agent/agent.js";
import { validateAssignments, WorkerPool } from "../src/workflow/orchestration.js";

function assignment(id: string, writePaths: string[] = [], dependsOn: string[] = []) {
  return { id, title: id, goal: "核对 " + id, writePaths, dependsOn };
}

test("worker thinking levels accept role settings and reject unsupported levels before dispatch", async () => {
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const workers = await validateAssignments(process.cwd(), levels.map(thinkingLevel => ({ ...assignment(thinkingLevel), thinkingLevel })));
  assert.deepEqual(workers.map(worker => worker.thinkingLevel), levels);
  await assert.rejects(validateAssignments(process.cwd(), [assignment("ok"), { ...assignment("bad"), thinkingLevel: "invalid" }]),
    { code: "INVALID_WORKERS" });
});

test("auto resolves at worker handoff without overriding explicitly saved levels", async t => {
  const store = new Store(":memory:");
  t.after(() => store.db.close());
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", modelId: "test", apiKey: "" });
  const project = store.saveProject({ id: "project", name: "test", path: process.cwd(), branch: "main" });
  const task = { id: "task", projectId: project.id, revision: 1 };
  const [worker] = await validateAssignments(process.cwd(), { workItems: [{
    id: "api", name: "实现接口", objective: "更新服务", assignment: "核对服务逻辑", thinkingLevel: "auto",
    ownedPaths: ["src/api.ts"], dependencies: [], acceptanceCriteria: ["接口可用"], expectedArtifacts: ["src/api.ts"],
  }] });
  const resolve = (changes: Partial<typeof worker> = {}) =>
    workerThinkingLevel(store, resolveRoleRun(store, task, "worker").record, { ...worker, ...changes });
  assert.equal(resolve(), "medium");
  assert.equal(resolve({ writePaths: ["docs/readme.md", "style.css"] }), "low");
  assert.equal(resolve({ dependsOn: ["web", "service"] }), "high");
  assert.equal(resolve({ goal: "修复并发竞态" }), "high");
  assert.equal(resolve({ goal: "修复并发竞态", thinkingLevel: "off" }), "off");
  store.setOverrides(project.id, [{ id: "worker", thinkingLevel: "low" }], store.projectRoles(project.id).version);
  assert.equal(resolve({ goal: "处理并发" }), "low");
  store.setOverrides(project.id, [], store.projectRoles(project.id).version);
  store.setRoles(store.roles().map(role => role.id === "worker" ? { ...role, thinkingLevel: "low" } : role));
  assert.equal(resolve({ goal: "处理并发" }), "low");
  store.setRoles(store.roles().map(role => role.id === "worker" ? { ...role, thinkingLevel: "xhigh" } : role));
  assert.equal(resolve(), "xhigh");
  assert.equal(resolve({ thinkingLevel: "minimal" }), "minimal");
});

test("the scheduler rejects cycles and aliases before dispatch, including links out of the worktree", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "worker-scope-")));
  try {
    await symlink(tmpdir(), join(cwd, "alias"));
    for (const path of ["../other", ".git/config", "OpenSpec/tasks.md", "alias/x", "./x", "src/*", "/tmp/x"]) {
      await assert.rejects(validateAssignments(cwd, [assignment("a", [path])]));
    }
    await assert.rejects(validateAssignments(cwd, [assignment("a", [], ["b"]), assignment("b", [], ["a"])]));
    await assert.rejects(validateAssignments(cwd, [assignment("a", [], ["missing"])]));
    await assert.rejects(validateAssignments(cwd, [assignment("a"), assignment("a")]));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("independent workers overlap, overlapping writes serialize and dependent workers receive evidence", async () => {
  const workers = await validateAssignments(process.cwd(), [
    assignment("parent", ["scheduled-src"]), assignment("nested", ["SCHEDULED-SRC/client"]),
    assignment("other", ["docs"]), assignment("consumer", [], ["parent", "other"]),
  ]);
  const batch = new WorkerPool({ round: 1, workers }, () => {}, text => text);
  const started: string[] = [];
  const gate = Promise.withResolvers<void>();
  const result = batch.run(AbortSignal.timeout(3000), async (worker, dependencies) => {
    started.push(worker.id);
    if (worker.id === "parent") await gate.promise;
    if (worker.id === "other") gate.resolve();
    if (worker.id === "consumer") assert.deepEqual(dependencies.map(item => item.evidence), ["result-parent", "result-other"]);
    if (worker.id === "nested") assert.equal(workers[0].status, "completed");
    return "result-" + worker.id;
  });
  await result;
  assert.deepEqual(started, ["parent", "other", "nested", "consumer"]);
  assert.ok(workers.every(worker => worker.status === "completed"));
});

test("a stale cancellation is rejected, cancelled and failed workers block only dependents", async () => {
  const workers = await validateAssignments(process.cwd(), [
    assignment("dependent", [], ["failed"]), assignment("failed"), assignment("cancelled"), assignment("ok"),
  ]);
  const batch = new WorkerPool({ round: 3, workers }, () => {}, text => text.replace("secret", "hidden"));
  const result = batch.run(AbortSignal.timeout(3000), async worker => {
    if (worker.id === "failed") throw new Error("secret");
    return "done";
  });
  assert.throws(() => batch.cancel("cancelled", 2));
  batch.cancel("cancelled", 3);
  await result;
  assert.deepEqual(workers.map(worker => worker.status), ["cancelled", "failed", "cancelled", "completed"]);
  assert.equal(workers[1].evidence, "hidden");
});

test("Pi delegates to a scoped Pi Worker, returns evidence and drains live TaskLead steering", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "worker-pi-")));
  const received: string[] = [];
  let workerSessionLevel: unknown;
  const advertised: string[][] = [];
  let steering: ((context: { text: string; images: [] }) => Promise<void>) | undefined;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    received.push(JSON.stringify(payload.messages));
    advertised.push(payload.tools.map((tool: { function: { name: string } }) => tool.function.name));
    const turn = received.length;
    const tool = (name: string, args: unknown) => ({ role: "assistant", tool_calls: [{
      index: 0, type: "function", id: "call-" + turn, function: { name, arguments: JSON.stringify(args) },
    }] });
    const delta = turn === 1 ? tool("delegate_worker", { workItems: [{ id: "page", name: "page", objective: "实施页面", assignment: "实施并检查页面", thinkingLevel: "low", dependencies: [], acceptanceCriteria: ["页面可用"], expectedArtifacts: ["index.html"], ownedPaths: ["index.html", "area"] }] })
      : turn === 2 ? tool("write", { path: "forbidden.txt", content: "blocked" })
      : turn === 3 ? tool("write", { path: "index.html", content: "ok" })
      : turn === 4 ? tool("edit", { path: "index.html", edits: [{ oldText: "ok", newText: "edited" }] })
      : turn === 5 ? tool("read", { path: "index.html" })
      : turn === 6 ? tool("read", { path: "alias.txt" })
      : turn === 7 ? tool("read", { path: "hard.txt" })
      : turn === 8 ? tool("edit", { path: "private.txt", edits: [{ oldText: "unchanged", newText: "wrong" }] })
      : turn === 9 ? tool("write", { path: "area/symlink", content: "wrong" })
      : turn === 10 ? tool("edit", { path: "area/hard", edits: [{ oldText: "unchanged", newText: "wrong" }] })
      : { role: "assistant", content: turn === 11 ? "worker-evidence" : "lead-done" };
    response.setHeader("Content-Type", "text/event-stream");
    const send = (value: unknown, reason: string | null) => response.write("data: " + JSON.stringify({
      id: "pi-test", object: "chat.completion.chunk", created: 0, model: "fixture",
      choices: [{ index: 0, delta: value, finish_reason: reason }],
    }) + "\n\n");
    send(delta, null);
    send({}, turn <= 10 ? "tool_calls" : "stop");
    response.end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await writeFile(join(cwd, "private.txt"), "unchanged");
    await symlink(join(cwd, "private.txt"), join(cwd, "alias.txt"));
    await link(join(cwd, "private.txt"), join(cwd, "hard.txt"));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const signal = AbortSignal.timeout(15000);
    const input: Parameters<typeof runAgent>[0] = {
      role: "taskLead", cwd, prompt: "实施", instructions: "代理测试", sessionDir: join(cwd, "lead"),
      model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "" },
      skillPaths: [], extensionPaths: [], tools: ["read", "write", "edit", "bash"],
    };
    const output = await runAgent({
      ...input,
      onSteerReady: steer => { steering = steer; },
      delegateWorkers: async data => {
        const workers = await validateAssignments(cwd, data);
        // The delegated directory acquired aliases after the batch was validated.
        await mkdir(join(cwd, "area"));
        await symlink(join(cwd, "private.txt"), join(cwd, "area", "symlink"));
        await link(join(cwd, "private.txt"), join(cwd, "area", "hard"));
        const batch = new WorkerPool({ round: 1, workers }, () => {}, text => text);
        await steering!({ text: "new-user-instruction", images: [] });
        return batch.run(signal, (worker, _dependencies, child) => runAgent({
          ...input, role: "worker", sessionDir: join(cwd, worker.id), writePaths: worker.writePaths, thinkingLevel: worker.thinkingLevel,
        }, child, (kind, _text, detail) => {
          if (kind === "agent.session_started" && detail && typeof detail === "object" && "thinkingLevel" in detail) {
            workerSessionLevel = detail.thinkingLevel;
          }
        }));
      },
    }, signal, () => {});
    assert.equal(output, "lead-done");
    assert.ok(advertised[0].includes("delegate_worker"));
    assert.ok(!advertised[1].includes("delegate_worker") && advertised[1].includes("bash"));
    assert.match(received[2], /超出本次 Worker 写入范围/);
    assert.match(received.at(-1)!, /worker-evidence/);
    assert.equal(workerSessionLevel, "low");
    assert.match(received.at(-1)!, /new-user-instruction/);
    await assert.rejects(readFile(join(cwd, "forbidden.txt")), { code: "ENOENT" });
    assert.match(received[5], /edited/);
    assert.match(received[6], /规范路径/);
    assert.match(received[7], /超出本轮授权范围/);
    assert.equal(await readFile(join(cwd, "index.html"), "utf8"), "edited");
    assert.equal(await readFile(join(cwd, "private.txt"), "utf8"), "unchanged");
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("same-project tasks execute in parallel, let the same lead choose rework from fresh evidence and serialize explicit merges", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "team-workflow-")));
  const repo = join(data, "repo");
  const store = new Store(join(data, "test.sqlite"));
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", modelId: "test", apiKey: "" });
  store.setRoles(store.roles().map(role => role.id === "worker" ? { ...role, modelId: "worker-model", thinkingLevel: "medium" } : role));
  const leads = new Set<string>();
  const retried = new Set<string>();
  const gate = Promise.withResolvers<void>();
  const workflow = new Workflow(store, data, {
    agent: async (input, signal) => {
      if (input.role === "main") {
        const folder = input.proposalDir!;
        await mkdir(join(folder, "specs", "output"), { recursive: true });
        await writeFile(join(folder, "proposal.md"), "## Why\n\nExpose output.\n\n## What Changes\n\nAdd output.txt.\n\n## Capabilities\n\n### New Capabilities\n\n- `output`: expose output.\n\n### Modified Capabilities\n\nNone.\n\n## Impact\n\nCLI\n");
        await writeFile(join(folder, "design.md"), "## Context\n\nCLI\n\n## Goals / Non-Goals\n\nWrite output.\n\n## Decisions\n\nUse text.\n");
        await writeFile(join(folder, "tasks.md"), "## 1. CLI\n\n- [ ] 1.1 Write output\n");
        await writeFile(join(folder, "specs", "output", "spec.md"), "## ADDED Requirements\n\n### Requirement: CLI output\nThe CLI SHALL write output.txt.\n\n#### Scenario: Run\n- **WHEN** a command runs\n- **THEN** output.txt exists\n");
        return "已规划";
      }
      if (input.writePaths) {
        if (!input.writePaths.length) {
          assert.match(input.prompt, /分工：check-input/);
          assert.ok(!input.tools.includes("bash"));
          assert.match(JSON.stringify(input.workerScope?.()), /resultSchema/);
          return JSON.stringify({ status: "blocked", summary: "尚缺参考数据" });
        }
        assert.equal(input.tools.includes("bash"), !retried.has(input.cwd));
        assert.equal(input.workerShell, !retried.has(input.cwd));
        assert.deepEqual(input.writePaths, ["output.txt"]);
        assert.equal(input.thinkingLevel, retried.has(input.cwd) ? "medium" : "off");
        if (retried.has(input.cwd)) {
          assert.match(input.prompt, /写入 output.txt/);
          assert.match(JSON.stringify(input.workerScope?.()), /修复检查失败/);
        }
        await writeFile(join(input.cwd, "output.txt"), retried.has(input.cwd) ? "fixed" : "initial");
        return "写入 output.txt";
      }
      assert.ok(input.delegateWorkers);
      assert.match(input.prompt, /thinkingLevel 默认填 auto/);
      leads.add(input.cwd);
      if (leads.size === 2) gate.resolve();
      await Promise.race([gate.promise, delay(8000, undefined, { signal, ref: false })]);
      assert.equal(leads.size, 2);
      const task = store.tasks().find(item => item.worktree === input.cwd)!;
      assert.equal(input.role, "taskLead");
      assert.ok(input.leadTools);
      const scope = await input.leadTools.readScope() as { workerSkills: unknown[] };
      assert.deepEqual(scope.workerSkills, []);
      await assert.rejects(input.delegateWorkers({
        workItems: [{ id: "probe", name: "验证", objective: "核对权限", assignment: "不要执行", thinkingLevel: "low",
          skillIds: ["missing"], dependencies: [], ownedPaths: [], acceptanceCriteria: ["验证权限"], expectedArtifacts: ["权限结果"] }],
      }), /workerSkills/);
      assert.equal(store.task(task.id).team, undefined);
      const write = assignment("write", ["output.txt"]);
      const queued = await input.delegateWorkers([{ ...write, thinkingLevel: "off" },
        assignment("hold", [], ["write"]), assignment("check-input"), assignment("only-if-ready", [], ["check-input"])], true) as { workers: { assignmentId: string; goalRevision: number }[] };
      const { assignmentId, goalRevision } = queued.workers[1];
      const control = (name: string, params: object) => input.extraTools!.find(tool => tool.name === name)!
        .execute("test", params, signal, undefined, {} as never);
      assert.throws(input.assertWritable!, /wait_workers/);
      await assert.rejects(input.leadTools.runDelivery("提前交付"), /wait_workers/);
      await assert.rejects(control("cancel_work_item", { assignmentId, goalRevision: goalRevision + 1 }), /版本/);
      await control("cancel_work_item", { assignmentId, goalRevision });
      await control("wait_workers", {});
      const team = store.task(task.id).team!;
      assert.deepEqual(team.workers.map(worker => worker.status), ["completed", "cancelled", "blocked", "cancelled"]);
      assert.equal(team.workers[2].evidence, "尚缺参考数据");
      assert.deepEqual(store.completedWorkers(task).map(worker => worker.id), ["write"]);
      assert.equal(store.runs(task.id).find(run => run.workerId === "check-input")?.status, "blocked");
      assert.ok(store.messages(task.id).some(message => message.text === "尚缺参考数据"));
      input.assertWritable!();
      await writeFile(join(input.cwd, "openspec", "changes", task.changeId!, "tasks.md"), "## 1. CLI\n\n- [x] 1.1 Write output\n");
      const result = await input.leadTools.runDelivery("验收") as { ok: boolean; output: string };
      assert.equal(result.ok, false);
      assert.match(result.output, /retry-required/);
      retried.add(input.cwd);
      assert.deepEqual(store.completedWorkers({ ...task, goalVersion: 2 }), []);
      assert.deepEqual(store.completedWorkers({ ...task, revision: task.revision + 1 }), []);
      await input.delegateWorkers([{ ...write, id: "repair", shell: false, dependsOn: ["write"],
        acceptanceCriteria: ["修复检查失败"], expectedArtifacts: ["output.txt"] }]);
      const updated = await input.leadTools.readScope() as { completedWorkers: { id: string; evidence: string }[] };
      assert.deepEqual(updated.completedWorkers.map(worker => worker.id), ["write", "repair"]);
      assert.equal(updated.completedWorkers[0].evidence, "写入 output.txt");
      await assert.rejects(input.delegateWorkers([write]), { code: "WORKER_COMPLETED" });
      await input.leadTools.runDelivery("重新核对修复");
      return "已汇总";
    },
    browser: async () => { throw new Error("unexpected browser"); },
  });
  const wait = async (ids: string[]) => {
    const timeout = AbortSignal.timeout(25_000);
    while (ids.some(id => workflow.isActive(id))) await delay(20, undefined, { signal: timeout });
  };
  try {
    await mkdir(repo);
    await git(repo, ["init", "-b", "main"]);
    await git(repo, ["-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "initial"]);
    const initial = await git(repo, ["rev-parse", "HEAD"]);
    const project = await workflow.registerProject(repo);
    const ids = ["one", "two"].map(title => workflow.createTask(project, {
      title, goal: "测试并发", testCommand: "node -e \"console.log('retry-required'); process.exit(1)\"",
      previewCommand: "node unused", browserSteps: [{ kind: "text", value: "ready" }],
    }).id);
    for (const id of ids) workflow.action(id, "plan");
    await wait(ids);
    for (const id of ids) {
      const task = store.task(id);
      assert.equal(task.status, "review", task.error);
      workflow.action(id, "approve", task.revision);
    }
    await wait(ids);
    for (const id of ids) {
      const task = store.task(id);
      assert.equal(task.status, "failed", task.error);
      assert.equal(task.team?.round, 2, task.error);
      assert.deepEqual(store.boardTasks().find(row => row.id === id)?.activity?.workers,
        { total: 5, completed: 2, blocked: 1, cancelled: 2, failed: 0, running: 0 });
      assert.equal(store.detail(id).workerResults.length, 5);
      assert.deepEqual(store.workerResults({ ...task, revision: task.revision + 1 }), []);
      assert.deepEqual(task.team?.workers[0]?.expectedArtifacts, ["output.txt"]);
      assert.equal(task.team?.workers[0]?.evidence, "写入 output.txt");
      assert.equal(store.checks(id).length, 2);
      assert.notEqual(store.checks(id)[0].sha, store.checks(id)[1].sha);
      const workers = store.runs(id).filter(item => item.actor === "Worker");
      assert.deepEqual(workers.filter(item => item.status === "completed").map(item => item.config.thinkingLevel), ["off", "medium"]);
      assert.ok(workers.every(item => item.model === "worker-model" && item.role === "worker"));
      assert.equal(store.runs(id).filter(item => item.role === "taskLead").length, 1);
      assert.equal(task.team?.workers[0]?.thinkingLevel, "medium");
      assert.throws(() => workflow.action(id, "merge"), /尚未通过/);
      // Even if a stale snapshot says ready, the merge path must independently verify check records.
      store.update(id, { status: "ready" });
    }
    workflow.action(ids[0], "merge");
    workflow.action(ids[1], "merge");
    await wait(ids);
    assert.ok(store.detail(ids[1]).events.some(event => event.kind === "delivery.queued"));
    for (const id of ids) assert.match(store.task(id).error!, /缺少最新/);
    assert.equal(await git(repo, ["rev-parse", "HEAD"]), initial);
  } finally {
    await workflow.close();
    store.db.close();
    await rm(data, { recursive: true, force: true });
  }
});

test("live progress answers are immediate and history consultations are independent, read-only and cancellable", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "team-chat-")));
  const store = new Store(join(data, "test.sqlite"));
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", modelId: "test", apiKey: "" });
  let calls = 0;
  const workflow = new Workflow(store, data, {
    agent: async (input, signal) => {
      calls++;
      assert.deepEqual(input.writePaths, []);
      assert.equal(input.delegateWorkers, undefined);
      assert.equal(input.askUser, undefined);
      assert.ok(!input.tools.some(tool => ["bash", "write", "edit"].includes(tool)));
      assert.deepEqual(input.extensionPaths, []);
      if (input.prompt.endsWith("等待咨询")) await delay(3000, undefined, { signal });
      return "已核对记录";
    },
    browser: async () => { throw new Error("unexpected browser"); },
  });
  try {
    const project = await workflow.registerProject(data);
    const { id } = workflow.createTask(project, { title: "项目实施", goal: "验证" });
    store.update(id, { status: "implementing", team: { round: 2, workers: [{ ...assignment("docs"), status: "running" }] } });
    workflow.addMessage(id, "现在进度怎么样了？");
    assert.match(store.messages(id).at(-1)!.text, /docs · 执行中/);
    assert.equal(calls, 0);
    workflow.addMessage(id, "现在进度怎么样了？请改写文档。");
    assert.equal(store.messages(id).at(-1)!.questionOnly, false);
    assert.equal(store.messages(id).at(-1)!.role, "user");
    workflow.addMessage(id, "等待咨询", undefined, [], true);
    assert.ok(store.runs(id).at(-1)?.questionOnly);
    assert.throws(() => workflow.addMessage(id, "另一条", undefined, [], true), /正在回答/);
    workflow.cancelConsultation(id);
    await delay(10);
    assert.equal(store.task(id).status, "implementing");
    assert.equal(store.runs(id).at(-1)?.status, "interrupted");
    for (const status of ["interrupted", "failed", "ready", "delivered"] as const) {
      store.update(id, { status, team: undefined });
      const snapshot = store.task(id);
      workflow.addMessage(id, "解释一下先前的结果");
      await delay(10);
      assert.deepEqual(store.task(id), snapshot);
      assert.equal(store.messages(id).at(-1)?.text, "已核对记录");
      assert.equal(store.messages(id).at(-1)?.questionOnly, true);
      assert.equal(workflow.isActive(id), false);
    }
    assert.equal(calls, 5);
  } finally {
    await workflow.close();
    store.db.close();
    await rm(data, { recursive: true, force: true });
  }
});

test("cancelling a task drains its active workers and never starts queued dependents", async () => {
  const workers = await validateAssignments(process.cwd(), [assignment("a"), assignment("b"), assignment("c", [], ["a"])]);
  const controller = new AbortController();
  const started: string[] = [];
  const stopped: string[] = [];
  const batch = new WorkerPool({ round: 1, workers }, () => {}, text => text);
  const run = batch.run(controller.signal, async (worker, _dependencies, child) => {
    started.push(worker.id);
    try {
      if (started.length === 2) controller.abort();
      await delay(1000, undefined, { signal: child });
      return "unexpected";
    } finally {
      await delay(5);
      stopped.push(worker.id);
    }
  });
  await assert.rejects(run, { name: "AbortError" });
  assert.deepEqual(started, ["a", "b"]);
  assert.deepEqual(stopped.sort(), ["a", "b"]);
  assert.ok(workers.every(worker => worker.status === "cancelled"));
});

test("consultations stay with the original goal, including stale replies and service recovery", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "team-version-")));
  const store = new Store(join(data, "test.sqlite"));
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", modelId: "test", apiKey: "" });
  const release = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const workflow = new Workflow(store, data, {
    agent: async (input, _signal, emit) => {
      prompts.push(input.prompt);
      if (prompts.length !== 1) return "新答复";
      await release.promise;
      emit("agent.output_delta", "stale-response");
      emit("agent.message_completed", "stale-response");
      return "stale-response";
    },
    browser: async () => { throw new Error("unexpected browser"); },
  });
  try {
    const project = await workflow.registerProject(data);
    const { id, updatedAt } = workflow.createTask(project, { title: "目标变更", goal: "旧需求" });
    workflow.addMessage(id, "旧咨询", undefined, [], true);
    assert.equal(workflow.isConsulting(id), true);
    assert.throws(() => changeGoal(workflow, id, {
      version: 1, updatedAt, revision: 0, candidateSha: null, goal: "新需求",
    }), { code: "GOAL_BUSY" });
    // Also cover an external state update arriving while the model is streaming.
    store.saveCheck({ id: "legacy", taskId: id, revision: 0, kind: "test", name: "旧测试", success: true, output: "旧版证据" });
    store.update(id, { goal: "新需求", goalVersion: 2, status: "interrupted" });
    release.resolve();
    await delay(10);
    assert.equal(workflow.isConsulting(id), false);
    assert.ok(!store.messages(id).some(item => item.text.includes("stale-response")));
    assert.ok(!store.events(id).some(item => item.text.includes("stale-response")));
    workflow.addMessage(id, "新咨询", undefined, [], true);
    await delay(10);
    assert.doesNotMatch(prompts[1], /旧咨询|旧需求|旧版证据/);
    assert.match(prompts[1], /新咨询/);
    const previous = store.runs(id).at(-1)!;
    store.saveRun({ ...previous, status: "running", endedAt: undefined });
    store.recover();
    assert.equal(store.runs(id).at(-1)?.status, "interrupted");
    assert.equal(store.task(id).status, "interrupted");
    store.update(id, { status: "implementing", team: { round: 2, workers: [
      { ...assignment("a"), status: "running" }, { ...assignment("b"), status: "queued" },
      { ...assignment("c"), status: "completed", evidence: "保留" },
    ] } });
    store.recover();
    assert.equal(store.task(id).status, "interrupted");
    assert.deepEqual(store.task(id).team?.workers.map(worker => worker.status), ["cancelled", "cancelled", "completed"]);
    assert.equal(store.task(id).team?.workers[2].evidence, "保留");
  } finally {
    release.resolve();
    await workflow.close();
    store.db.close();
    await rm(data, { recursive: true, force: true });
  }
});
