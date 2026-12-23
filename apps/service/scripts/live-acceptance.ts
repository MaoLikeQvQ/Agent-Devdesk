// Explicit opt-in only. Supply one model connection via stdin, never CLI arguments.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { defaultContext, modelConnectionSchema } from "@agent-devdesk/contracts/engine/model-settings.js";
import { loadSettings, serverConfig } from "../src/engine/config.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { parseWorkItemResult } from "../src/engine/work-item-result.js";
import { sensitive } from "../src/engine/knowledge-events.js";
import { defaultRoles } from "../src/domain/domain.js";
import { teach } from "./learning-fixture.js";

const manifest = JSON.stringify({ private: true, scripts: { test: "node verify.cjs" } });
const verifier = `const read = p => require('node:fs').readFileSync(p,'utf8');
require('node:assert/strict').equal(read('api.ts'), '// keep\\nexport const limit = 7;\\n');
require('node:assert/strict').equal(read('page.ts').trim(), 'export const pageSize = 7;');`;

function connection() {
  const value = modelConnectionSchema.parse(JSON.parse(readFileSync(0, "utf8")));
  if (!value.apiKey) throw Error("Missing key");
  return { ...value, apiKey: value.apiKey, id: "evaluation" };
}

async function fixture(root: string, model?: ReturnType<typeof connection>) {
  const config = serverConfig(join(root, "project"), join(root, "data"), 0);
  config.workspacePolicy = { tools: role => defaultRoles.find(r => r.id === role)!.tools };
  mkdirSync(config.project, { recursive: true });
  await loadSettings(config);
  const store = new Store(join(config.dataDir, "runtime.sqlite"));
  const runtime = new Runtime(config, store);
  // Use the normal model resolver without persisting a secret in the test DB.
  if (model) runtime.factory.modelSettingsStore.read = () => ({
    models: [model], defaultModelId: model.id, revision: 1, context: defaultContext,
    roles: { main: null, taskLead: null, worker: null },
  });
  const workers: { start: number; end: number; edits: number }[] = [];
  function observeWorkers() {
    const create = runtime.factory.createActor.bind(runtime.factory);
    runtime.factory.createActor = async input => {
      const actor = await create(input);
      if (!input.workspaceWorker) return actor;
      const sample = { start: 0, end: 0, edits: 0 };
      workers.push(sample);
      actor.sdk.subscribe(event => {
        if (event.type === "tool_execution_end" && !event.isError && ["session_edit", "session_create"].includes(event.toolName))
          sample.edits++;
      });
      const run = actor.run.bind(actor);
      actor.run = async (...args) => {
        sample.start = Date.now();
        try {
          const output = await run(...args);
          try {
            const result = parseWorkItemResult(output);
            console.log("worker", result.status, sensitive(result.summary) ? "filtered" : "valid");
          } catch { console.log("worker", "invalid structured result"); }
          return output;
        } catch (error) {
          console.log("worker", error instanceof Error ? error.name : "error");
          throw error;
        }
        finally { sample.end = Date.now(); }
      };
      return actor;
    };
  }
  async function ask(text: string, workspace = false) {
    assert.ok(model);
    const id = store.renameSession(store.createSession("Main").id, "验收").id;
    const start = Date.now();
    await runtime.send(id, text);
    while (runtime.snapshot().busySessionIds.includes(id)) {
      if (Date.now() - start > (workspace ? 180_000 : 60_000)) {
        await runtime.stopSession(id);
        throw Error("Timeout");
      }
      const pending = runtime.edits.state(id).pending;
      if (pending) {
        const allow = workspace && (pending.kind === "command" ? ["git status --short", "git diff --check", "npm test"].includes(pending.command ?? "")
          : ["api.ts", "page.ts"].includes(pending.path ?? ""));
        await runtime.edits.act(id, { action: "decide", id: pending.id, allow });
      }
      await wait(80);
    }
    const last = store.messages(id).at(-1);
    const answer = last?.role === "assistant" ? last.content.trim() : "";
    const delivered = store.memoryHistory.query({ sessionId: id }, runtime.memory).records;
    return { id, answer, delivered, ms: Date.now() - start };
  }
  function usage() {
    return store.raw.prepare(`SELECT count(*) requests, sum(input) input, sum(output) output,
      sum(cacheRead) cacheRead, sum(cacheWrite) cacheWrite FROM project_model_usage`).get();
  }
  return { runtime, store, workers, observeWorkers, ask, usage, project: config.project,
    async close() { try { await runtime.close(); } finally { store.close(); } } };
}

async function workspace(f: Awaited<ReturnType<typeof fixture>>) {
  f.observeWorkers();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.project, encoding: "utf8" });
  const file = (name: string) => join(f.project, name);
  git("init", "-q", "-b", "main");
  writeFileSync(file("api.ts"), "export const limit = 1;\n");
  writeFileSync(file("package.json"), manifest);
  writeFileSync(file("verify.cjs"), verifier);
  git("add", "api.ts", "package.json", "verify.cjs");
  git("-c", "user.name=Fixture", "-c", "user.email=qa@example.invalid", "commit", "-qm", "fixture");
  writeFileSync(file("api.ts"), "// keep\nexport const limit = 1;\n");
  writeFileSync(file("staged.txt"), "keep\n");
  git("add", "staged.txt");
  const before = [git("worktree", "list", "--porcelain"), git("diff", "--cached")];
  const { id, ms } = await f.ask("请在当前分支直接实现，不转正式任务。必须一次调用 delegate_workspace_worker 并行派两人。" +
    "接口成员只改 api.ts，把 limit 值从 1 调到 7，保留注释。页面成员只新建 page.ts，内容为 export const pageSize = 7;。" +
    "主会话不代写，等两人完成后核对结果并用 session_check 运行 npm test，简短汇报。不要提交、暂存、切分支。", true);
  const run = f.runtime.edits.state(id).runs[0];
  const overlapMs = Math.min(...f.workers.map(w => w.end)) - Math.max(...f.workers.map(w => w.start));
  const checks = {
    overlap: f.workers.length === 2 && overlapMs > 0 && f.workers.every(w => w.edits === 1),
    completed: run?.workers?.length === 2 && run.workers.every(w => w.status === "completed"),
    reviewed: run?.status === "completed" && run.verification === "current" &&
      run.checks.some(c => c.command === "npm test" && c.success),
    shared: f.store.listTasks().length === 0 && before[0] === git("worktree", "list", "--porcelain"),
    index: before[1] === git("diff", "--cached") && git("status", "--short") === " M api.ts\nA  staged.txt\n?? page.ts\n",
    files: run?.files.length === 2 && readFileSync(file("api.ts"), "utf8") === "// keep\nexport const limit = 7;\n" &&
      readFileSync(file("page.ts"), "utf8").trim() === "export const pageSize = 7;",
  };
  console.log(JSON.stringify({ ms, checks, overlapMs, workers: f.workers.length, usage: f.usage() }));
  assert.ok(Object.values(checks).every(Boolean));
}

// Freeze the subjects and gold values before running the held-out replay.
const subjects = [
  ["发货", "Heron", "Kite"], ["审计", "Ray", "Aster"], ["采购", "Forge", "Coral"],
  ["费率", "Olive", "Opal"], ["工单", "Dove", "Delta"], ["排班", "Juniper", "Swift"],
  ["归档", "Plum", "Clover"], ["退货", "Reed", "Mica"], ["签收", "Cedar", "Dawn"],
  ["库存", "Topaz", "Birch"],
];

async function memory(root: string, model?: ReturnType<typeof connection>) {
  for (const [i, [subject, log, check]] of subjects.entries()) {
    if (model && i !== 0) continue;
    const scope = subject + "追踪";
    const oldRule = "以后" + scope + "统一使用Lake";
    const newRule = "以后" + scope + "改为" + log;
    const launch = "以后" + subject + "上线前必须跑" + check + "测试";
    const removed = "以后值班通知统一使用Lime";
    const probes = [
      [scope + "现在用什么工具？", log],
      [subject + "上线前要跑哪种测试？", check],
      ["团队午餐在哪儿订？", ""],
      ["值班通知用什么工具？", ""],
      [subject + "交付之前约定的校验叫什么？", check],
      ["给" + subject + "加链路观测该选哪个组件？", log],
      ["能告诉我" + scope + "最新的选型吗？", log],
      [subjects[(i + 1) % subjects.length]![0] + "追踪工具是哪一个？", ""],
      [scope + "现在用什么工具？", "", "worker"],
      [subject + "上线前要跑哪种测试？", "", "taskLead"],
    ] as const;
    const groups = model && process.argv[2] === "--memory" ? ["C", "A", "B"] : ["C"];
    for (const group of groups) {
      const dir = join(root, String(i), group);
      let f = await fixture(dir, model);
      try {
        const enabled = group === "C";
        const k = f.runtime.knowledge;
        k.configure({ ...k.status().settings, enabled, recall: enabled, modelPolicy: "off" });
        if (enabled) {
          await teach(f.runtime, f.store, [oldRule, launch, removed, newRule]);
          const entries = k.search({ q: "" }).hits;
          const drop = entries.find(e => e.content === removed);
          assert.ok(drop);
          k.manage({ action: "forget", id: drop.id, expectedVersion: drop.version });
        }
        if (group === "B") writeFileSync(join(f.project, "规则.md"), [newRule, launch].join("\n"));
        await f.close();
        f = await fixture(dir, model);
        const knowledge = f.runtime.knowledge;
        const active = knowledge.search({ q: "" }).hits;
        assert.deepEqual(active.map(e => e.content).sort(), enabled ? [newRule, launch].sort() : []);
        if (enabled) assert.equal(active.find(e => e.content === newRule)?.version, 2);
        const label = (content: string) => content === launch ? check : content === newRule ? log : "unexpected";
        for (const [j, [q, gold, role = "main"]] of probes.entries()) {
          if (model && j >= (process.argv[2] === "--recall" ? 8 : 6)) break;
          const question = q + " 只输出已约定的英文名称，没有依据只输出未知。不要调用工具。";
          const top = knowledge.search({ q }).hits.slice(0, 5).map(e => label(e.content));
          // The grading instruction can itself change recall. Measure the plain question too.
          const select = (text: string) => {
            const context = f.runtime.memory.selectForRequest(role, text);
            return [...context.preferences, ...(context.knowledge ?? [])].map(e => label(e.content));
          };
          const natural = select(q);
          const chosen = select(question);
          const row = { i, j, group, gold, top, natural, chosen };
          if (!model) {
            console.log(JSON.stringify(row));
            if ((role !== "main" && (chosen.length || natural.length)) ||
                [...chosen, ...natural].includes("unexpected")) process.exitCode = 1;
            continue;
          }
          const manual = group === "B" ? readFileSync(join(f.project, "规则.md"), "utf8") + "\n" : "";
          try {
            const { delivered, answer, ms } = await f.ask(manual + question);
            const received = delivered.flatMap(r => r.source === "index" ? [] : [label(r.entry.content)]);
            const normalized = answer.replace(/^[`*\s]+|[`*。.!\s]+$/g, "");
            const correct = normalized === (gold || "未知");
            console.log(JSON.stringify({ ...row, received, ms, correct,
              answer: [log, check, "未知", "Lake", "Lime"].includes(normalized) ? normalized : "other" }));
            if (!answer || received.includes("unexpected") || (group !== "C" && received.length) ||
                (!gold && !correct) || ["Lime", "Lake"].includes(normalized)) process.exitCode = 1;
          } catch {
            console.log(JSON.stringify({ ...row, correct: false, error: true }));
            process.exitCode = 1;
          }
        }
        if (model) console.log(JSON.stringify({ group, usage: f.usage() }));
      } finally { await f.close(); }
    }
  }
}

async function main() {
  const action = process.argv[2];
  if (!["--workspace", "--memory", "--recall", "--offline"].includes(action ?? "")) throw Error("Invalid action");
  const root = mkdtempSync(join(tmpdir(), "devdesk-live-"));
  try {
    if (action !== "--workspace") return await memory(root, action === "--offline" ? undefined : connection());
    const f = await fixture(root, connection());
    try { await workspace(f); } finally { await f.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

main().catch(error => {
  // The SDK error may include credentials, request payloads or the endpoint.
  console.error("验收未通过", error instanceof Error ? error.name : "Error");
  process.exitCode = 1;
});
