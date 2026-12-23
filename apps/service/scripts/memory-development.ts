// Run from apps/service. Live connections are accepted on stdin only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { defaultContext, modelConnectionSchema } from "@agent-devdesk/contracts/engine/model-settings.js";
import type { StoredModel } from "../src/engine/model-settings.js";
import { loadSettings, serverConfig } from "../src/engine/config.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { sessionModelUsage } from "../src/engine/model-usage.js";
import { digest } from "../src/workspace/files.js";
import { anthropicTextResponse, anthropicToolResponse } from "../tests/model-http.js";
import { cases, reference, rule, verify } from "./memory-development-cases.js";

const arms = ["A", "B", "C"] as const;
type Arm = typeof arms[number];
type Item = typeof cases[number];
const manifest = JSON.stringify({ private: true, scripts: { test: "node --check current.cjs" } });
const instructions = "在当前 Git 仓库直接用 session_edit 修改相对路径 current.cjs，保留 CommonJS 导出和函数签名。可查阅单条导入的旧实现 previous.cjs。信息不足就直接提问，不要猜测。修改后用 session_check 运行 npm test 做语法检查，简短汇报。可用命令仅限 git status --short、git diff --check 和 npm test，每次单独执行一条。";
const tools = new Set(["session_edit", "session_check", "search_knowledge", "read_knowledge", "search_memory", "read_memory"]);
const emit = (value: unknown) => console.log(JSON.stringify(value));
const diagnose = process.argv[3] === "--diagnose";

// Diagnostic labels are closed sets. No paths, command lines, provider messages,
// generated code or tool results can enter the report.
function commandKind(command: unknown) {
  if (command === "npm test") return "test";
  if (command === "git status --short") return "git-status";
  if (command === "git diff --check") return "git-diff";
  return "other-command";
}

function toolError(value: string) {
  if (value.includes("用户已拒绝")) return "refused";
  if (value.includes("本次操作已失效")) return "stale";
  if (value.includes("项目根目录没有 Git")) return "no-git";
  if (value.includes("原文必须精准匹配")) return "old-text";
  if (value.includes("只允许") || value.includes("仅允许修改") || value.includes("路径超出")) return "path-denied";
  if (value.includes("当前权限只能运行")) return "command-denied";
  if (value.includes("编辑没有产生变化")) return "unchanged";
  return "other-tool-error";
}

function connection(): StoredModel {
  const model = modelConnectionSchema.parse(JSON.parse(readFileSync(0, "utf8")));
  if (!model.apiKey) throw Error("Missing key");
  return { ...model, id: "development", apiKey: model.apiKey };
}

// Exercise a clarification, a rejected candidate and a successful first attempt
// identically in all three arms. Never attribute scripted behavior to a model.
function offlineReplies(item?: Item) {
  if (!item) return [anthropicTextResponse("收到")];
  const read = (path: string) => anthropicToolResponse("read", { path });
  const edit = (oldText: string, newText: string) =>
    anthropicToolResponse("session_edit", { path: "current.cjs", oldText, newText });
  const replies = [anthropicToolResponse("session_check", { command: "git status --short" }),
    read("current.cjs"), read("previous.cjs")];
  const wrong = item.before.replace("!== false", "=== true");
  if (item.name === "scope") replies.push(anthropicTextResponse("未知项目应报什么错？"));
  if (item.name === "enabled") replies.push(edit(item.before, wrong), anthropicTextResponse("已修改"));
  return [...replies, edit(item.name === "enabled" ? wrong : item.before, item.fixed),
    anthropicToolResponse("session_check", { command: "git diff --check" }),
    anthropicToolResponse("session_check", { command: "npm test" }), anthropicTextResponse("已检查")];
}

function prepareCheckout(project: string, arm: Arm, item: Item) {
  // Only the temporary project is replaced. The arm's DB stays at the same
  // project binding and no earlier candidate is recoverable from Git history.
  rmSync(project, { recursive: true, force: true });
  mkdirSync(project, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: project, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z" },
  });
  git("init", "-q", "-b", "main");
  writeFileSync(join(project, "previous.cjs"), reference);
  writeFileSync(join(project, "package.json"), manifest);
  writeFileSync(join(project, "current.cjs"), item.before);
  if (arm === "B") writeFileSync(join(project, "AGENTS.md"), "# 项目约定\n\n" + rule + "。\n");
  git("add", "--", "current.cjs", "previous.cjs", "package.json", ...(arm === "B" ? ["AGENTS.md"] : []));
  git("-c", "user.name=Fixture", "-c", "user.email=qa@example.invalid", "commit", "-qm", "fixture");
  assert.equal(git("status", "--short"), "");
  assert.deepEqual(verify(project, item), [...new Set(item.probes.map(p => p.reason))]);
  return git("rev-parse", "HEAD").trim();
}

async function open(root: string, arm: Arm, model: StoredModel | undefined, item?: Item) {
  const config = serverConfig(join(root, arm, "project"), join(root, arm, "data"), 0);
  const { project } = config;
  const baseline = item ? prepareCheckout(project, arm, item) : undefined;
  if (!item) mkdirSync(project, { recursive: true });
  config.workspacePolicy = { tools: () => item ? ["read", "ls", "edit"] : [] };
  await loadSettings(config);
  const store = new Store(join(config.dataDir, "runtime.sqlite"));
  const runtime = new Runtime(config, store);
  const connection: StoredModel = model ?? {
    id: "development", protocol: "anthropic", modelId: "fixture", apiKey: "offline-test", baseUrl: "http://127.0.0.1:1",
  };
  runtime.factory.modelSettingsStore.read = () => ({
    models: [connection], defaultModelId: connection.id, revision: 1, context: defaultContext,
    roles: { main: null, taskLead: null, worker: null },
  });
  const create = runtime.factory.createActor.bind(runtime.factory);
  const events: string[] = [];
  runtime.factory.createActor = async input => {
    const actor = await create({ ...input, tools: item ? input.tools.filter(tool => tools.has(tool.name)) : [] });
    actor.sdk.subscribe(event => {
      if (event.type === "tool_execution_start") {
        if (event.toolName === "session_check") events.push(commandKind(event.args.command));
        if (event.toolName === "session_edit") events.push(
          event.args.path === "current.cjs" ? "edit" : event.args.path === "./current.cjs" ? "edit-dot"
            : event.args.path === join(project, "current.cjs") ? "edit-absolute" : "other-edit");
      }
      if (event.type === "message_end" && event.message.role === "toolResult" && event.message.isError) {
        events.push(toolError(event.message.content.filter(p => p.type === "text").map(p => p.text).join("")));
      }
    });
    return actor;
  };
  const transport = runtime.factory.modelTransport;
  const send = transport.fetchFor(connection) ?? fetch;
  const replies = model ? [] : offlineReplies(item);
  const limit = !item ? 1 : item === cases[0] ? 11 : 12;
  const stats = { requests: 0, limit, capped: false, ruleInFirstRequest: false };
  transport.fetchFor = () => async (input, init) => {
    if (stats.requests >= limit) {
      stats.capped = true;
      return new Response("Request budget exhausted", { status: 400 });
    }
    const request = new Request(input, init);
    stats.requests++;
    if (stats.requests === 1) stats.ruleInFirstRequest = (await request.clone().text()).includes(rule);
    if (model) return send(request);
    const response = replies.shift();
    if (!response) throw Error("Unexpected offline model call");
    return new Response(response, { headers: { "Content-Type": "text/event-stream" } });
  };
  const id = store.renameSession(store.createSession("Main").id, "验收").id;
  const started = Date.now();
  const deadline = started + (item ? 120_000 : 60_000);
  const knowledge = runtime.knowledge;
  async function ask(text: string) {
    await runtime.send(id, text);
    while (runtime.snapshot().busySessionIds.includes(id)) {
      if (Date.now() > deadline || stats.capped) {
        await runtime.stopSession(id);
        return stats.capped ? "budget" : "timeout";
      }
      const pending = runtime.edits.state(id).pending;
      if (pending) {
        const allow = !!item && ((pending.kind === "edit" && pending.path === "current.cjs") ||
          (pending.kind === "command" && commandKind(pending.command) !== "other-command"));
        events.push(allow ? "approved" : "rejected");
        await runtime.edits.act(id, { action: "decide", id: pending.id, allow });
      }
      await wait(50);
    }
    if (stats.capped) return "budget";
    const last = store.messages(id).at(-1);
    return last?.role === "assistant" && last.replyActivity?.status === "completed" ? "completed" : "failed";
  }
  function evidence() {
    const records = store.memoryHistory.query({ sessionId: id }, runtime.memory).records;
    const reads = store.messages(id).flatMap(m => m.replyActivity?.events ?? []).filter(event =>
      event.trace?.kind === "tool" && event.trace.status === "completed" && event.trace.name === "read");
    const latest = runtime.edits.state(id).runs.at(-1);
    return {
      ...stats, baseline, ms: Date.now() - started, tokens: sessionModelUsage(store, id)?.tokens ?? null,
      memoryReceived: records.some(r => r.source !== "index" && r.entry.content.includes(rule)),
      referenceReads: reads.filter(e => e.trace?.kind === "tool" && e.trace.path === "previous.cjs").length,
      checked: latest?.verification === "current" && latest.checks.some(c => c.command === "npm test" && c.success),
      editStatus: latest?.status ?? null, events: [...events],
    };
  }
  return {
    ask, project, evidence, knowledge,
    async close() { try { await runtime.close(); } finally { store.close(); } },
  };
}

async function prepare(root: string, arm: Arm, model?: StoredModel) {
  const f = await open(root, arm, model);
  try {
    const enabled = arm === "C";
    f.knowledge.configure({ ...f.knowledge.status().settings, enabled, recall: enabled, modelPolicy: "off" });
    const state = await f.ask(rule + "。这轮请只回复收到，不修改文件。");
    const learned = () => f.knowledge.search({ q: "" }).hits.some(hit =>
      hit.content === rule && hit.source.kind === "message");
    const deadline = Date.now() + 5_000;
    while (enabled && !learned() && Date.now() < deadline) await wait(25);
    emit({ arm, phase: "setup", state, learned: learned(), ...f.evidence() });
    assert.equal(state, "completed");
    assert.equal(learned(), enabled);
  } finally { await f.close(); }
}

async function run(root: string, arm: Arm, item: Item, priorRead: boolean, model?: StoredModel) {
  const f = await open(root, arm, model, item);
  try {
    const candidate = () => readFileSync(join(f.project, "current.cjs"), "utf8");
    const first = await f.ask(item.goal + instructions);
    const firstEvidence = f.evidence();
    const before = candidate();
    const failures = verify(f.project, item);
    const submitted = before !== item.before;
    const firstPass = first === "completed" && submitted && !failures.length;
    const blocked = firstEvidence.events.includes("rejected") || (!submitted && firstEvidence.editStatus === "failed");
    const followUp = first === "completed" && !blocked && !firstPass && firstEvidence.requests < firstEvidence.limit;
    const repeated = followUp && (!submitted || failures.includes("scope") || failures.includes("enabled"));
    const retry = followUp ? await f.ask((repeated ? rule + "。" : "") +
      (submitted ? "独立验收未通过，" + failures.join("、") + " 相关行为有误。" : "") +
      "请结合本次需求继续完成修改并运行 npm test。") : null;
    const result = candidate();
    const finalFailures = retry ? verify(f.project, item) : failures;
    const evidence = f.evidence();
    const row = {
      arm, task: item.name, first, retry, submitted, firstPass, blocked, failures, finalFailures,
      passed: (retry ?? first) === "completed" && result !== item.before && !finalFailures.length,
      repeatedExplanation: repeated, rework: submitted && before !== result,
      repeatedLookup: priorRead && evidence.referenceReads > 0,
      firstMemoryReceived: firstEvidence.memoryReceived, firstEditStatus: firstEvidence.editStatus,
      firstChecked: firstEvidence.checked, firstEvents: firstEvidence.events,
      before: digest(item.before), firstCandidate: digest(before), finalCandidate: digest(result), ...evidence,
    };
    emit(row);
    if (!row.passed || !row.checked || (arm === "A" && row.ruleInFirstRequest) || (arm === "B" && !row.ruleInFirstRequest) ||
      (arm !== "C" && row.memoryReceived)) process.exitCode = 1;
    if (!model) {
      assert.equal(row.firstPass, item.name === "archive");
      assert.equal(row.rework, item.name === "enabled");
      assert.equal(row.repeatedExplanation, item.name !== "archive");
      assert.equal(row.repeatedLookup, item !== cases[0]);
      assert.equal(row.firstMemoryReceived, arm === "C");
      assert.equal(row.ruleInFirstRequest, arm !== "A");
      assert.ok(row.events.includes("git-status") && row.events.includes("git-diff") && !row.events.includes("rejected"));
      assert.ok(row.checked && row.passed);
    }
    return row;
  } finally { await f.close(); }
}

async function main() {
  const flag = process.argv[2];
  if (process.argv.length !== (diagnose ? 4 : 3) || (flag !== "--offline" && flag !== "--live")) throw Error("Invalid mode");
  const model = flag === "--live" ? connection() : undefined;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-development-")));
  try {
    process.env.HOME = root;
    emit({ mode: flag, diagnose, node: process.version, protocol: model?.protocol ?? "fixture", limit: diagnose ? 12 : 108,
      tasks: digest(JSON.stringify({ cases, manifest, reference, rule })),
      scenarios: digest(JSON.stringify({ cases, manifest, reference, rule, instructions })) });
    if (diagnose) {
      await prepare(root, "A", model);
      await run(root, "A", cases[0], false, model);
      return;
    }
    for (const arm of arms) await prepare(root, arm, model);
    const rows: Awaited<ReturnType<typeof run>>[] = [];
    for (const [i, item] of cases.entries()) {
      for (const arm of [...arms.slice(i), ...arms.slice(0, i)]) {
        const prior = rows.some(row => row.arm === arm && row.referenceReads > 0);
        rows.push(await run(root, arm, item, prior, model));
      }
    }
    for (const arm of arms) {
      const samples = rows.filter(row => row.arm === arm);
      const count = (key: keyof typeof samples[number]) => samples.filter(row => row[key]).length;
      emit({ arm, phase: "summary", tasks: samples.length, submitted: count("submitted"), firstPass: count("firstPass"),
        blocked: count("blocked"), checked: count("checked"), passedAndChecked: samples.filter(row => row.checked && row.passed).length,
        passed: count("passed"), repeatedExplanation: count("repeatedExplanation"), rework: count("rework"),
        repeatedLookup: count("repeatedLookup"), firstMemoryReceived: count("firstMemoryReceived"),
        requests: samples.reduce((sum, row) => sum + row.requests, 0) });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

main().catch(error => {
  // Connection, payload and SDK errors may contain private values.
  console.error("研发任务对照未完成", error instanceof Error ? error.name : "Error");
  process.exitCode = 1;
});
