// Run with pnpm --dir apps/service exec node --import tsx scripts/knowledge-replay.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { Role } from "@agent-devdesk/contracts/engine/contracts.js";
import type { KnowledgeHit } from "@agent-devdesk/contracts/engine/knowledge.js";
import { loadSettings, serverConfig } from "../src/engine/config.js";
import { renderMemory } from "../src/engine/memory.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";

const oldRule = "以后发布前必须跑单元测试";
const newRule = "以后发布前改为只跑集成测试";
const log = "以后请求日志统一使用 NebulaTrace";
const style = "以后回复请简洁";
const releaseQuery = "发布前要跑什么测试？";
const unrelatedQuery = "帮我调整侧栏颜色";
type Evidence = Pick<KnowledgeHit, "id" | "version" | "content">;
type Probe = [role: Role, query: string, ...expected: Evidence[]];

function matches(a: Evidence, b: Evidence) {
  return a.id === b.id && a.version === b.version && a.content === b.content;
}

function labels(entries: Evidence[]) {
  return entries.map(e => `v${e.version} ${e.content}`);
}

async function teach(runtime: Runtime, store: Store, messages: string[]) {
  for (const text of messages) {
    const session = store.createSession("Main");
    const user = store.message(session.id, "user", text);
    store.message(session.id, "assistant", "收到", { anchorUserMessageId: user.id });
  }
  // The queue can be empty before the collector has observed the new events.
  const target = store.lastSeq;
  const knowledge = runtime.knowledge;
  const cursor = knowledge.index.db.prepare("SELECT afterSeq FROM learning_cursor").pluck();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = knowledge.status();
    if (state.failed || state.error) throw new Error(state.error ?? "学习作业失败");
    if (Number(cursor.get()) >= target && !state.running && !state.pending) return;
    await wait(25);
  }
  throw new Error("学习队列未完成，无法评估自动选取");
}

function compare(runtime: Runtime, stage: string, probes: Probe[]) {
  const knowledge = runtime.knowledge;
  return [false, true].map(recall => {
    knowledge.configure({ ...knowledge.status().settings, recall });
    const cases = probes.map(([role, q, ...expected]) => {
      const top5 = knowledge.search({ q }).hits.slice(0, 5);
      const candidates = knowledge.contextForAgent({ role }, q);
      const selection = runtime.memory.selectForRequest(role, q);
      const actual = [...selection.preferences, ...(selection.knowledge ?? [])];
      // Keep the same positive denominator for both arms. The off arm
      // must deliver nothing, even on questions with a known answer.
      const missing = expected.filter(e => !actual.some(a => matches(e, a)));
      const target = recall ? expected : [];
      const extra = actual.filter(a => !target.some(e => matches(e, a)));
      const unexpectedCandidate = candidates.some(a => !target.some(e => matches(e, a)));
      return {
        role, q, expected: labels(expected), top5: labels(top5), candidates: labels(candidates),
        actual: labels(actual), missing: labels(missing), extra: labels(extra),
        characters: [...renderMemory(selection)].length, omitted: selection.omitted, indexSize: selection.index.length,
        ok: !selection.omitted && !selection.index.length && (!recall || !missing.length) && !extra.length &&
          actual.length === target.length && !unexpectedCandidate,
      };
    });
    const positives = cases.filter(c => c.expected.length);
    const negatives = cases.filter(c => !c.expected.length);
    return {
      stage, recall, samples: cases.length, positives: positives.length,
      allExpectedSelected: positives.filter(c => !c.missing.length).length,
      negatives: negatives.length, falseSelections: negatives.filter(c => c.actual.length).length,
      restrictedSamples: cases.filter(c => c.role !== "main").length,
      unauthorized: cases.filter(c => c.role !== "main" && (c.candidates.length || c.actual.length || c.indexSize)).length,
      exact: cases.filter(c => c.ok).length,
      contextCharacters: cases.reduce((n, c) => n + c.characters, 0),
      failures: cases.filter(c => !c.ok),
    };
  });
}

async function replay(root: string) {
  const config = serverConfig(root, join(root, "data"), 0);
  await loadSettings(config);
  const store = new Store(join(config.dataDir, "runtime.sqlite"));
  let runtime: Runtime | undefined;
  try {
    runtime = new Runtime(config, store);
    const knowledge = runtime.knowledge;
    knowledge.configure({ ...knowledge.status().settings, enabled: true, recall: true, modelPolicy: "off" });
    await teach(runtime, store, [oldRule, "这次先试试 yarn", log, newRule]);
    const records = knowledge.search({ q: "" }).hits;
    assert.deepEqual(records.map(e => e.content).sort(), [newRule, log].sort(), "未正确区分临时要求和长期约定");
    const release = records.find(e => e.content === newRule)!;
    const logging = records.find(e => e.content === log)!;
    assert.equal(release.version, 2);
    assert.deepEqual(knowledge.detail(release.id, 2).history.map(e => e.content), [oldRule]);

    const results = compare(runtime, "项目约定", [
      ["main", releaseQuery, release],
      ["main", "上线之前需要执行哪类检查？", release],
      ["main", "请求日志怎么写？", logging],
      ["main", "接口调用记录该用哪个工具？", logging],
      ["main", unrelatedQuery],
      ["worker", releaseQuery],
      ["worker", "请求日志怎么写？"],
    ]);

    await teach(runtime, store, [style]);
    const preference = knowledge.search({ q: "" }).hits.find(e => e.content === style);
    assert.ok(preference, "未提取明确的沟通偏好");
    results.push(...compare(runtime, "沟通偏好", [
      ["main", unrelatedQuery, preference],
      ["main", releaseQuery, release, preference],
      ["worker", "回复请简洁"],
      ["taskLead", "回复请简洁"],
    ]));

    const id = preference.id;
    knowledge.manage({ action: "disable", id, expectedVersion: preference.version });
    results.push(...compare(runtime, "停用", [["main", unrelatedQuery], ["main", "回复请简洁"]]));
    knowledge.manage({ action: "restore", id, expectedVersion: preference.version + 1 });
    const restored = { ...preference, version: preference.version + 2 };
    results.push(...compare(runtime, "恢复", [["main", unrelatedQuery, restored]]));
    knowledge.manage({ action: "forget", id, expectedVersion: restored.version });
    assert.deepEqual(knowledge.status().usage, []);
    await runtime.close();

    runtime = new Runtime(config, store);
    assert.ok(!runtime.knowledge.search({ q: "", history: true }).hits.some(e => e.id === id));
    results.push(...compare(runtime, "遗忘后重开", [
      ["main", "回复请简洁"],
      ["main", releaseQuery, release],
    ]));
    assert.deepEqual(runtime.knowledge.status().usage, []);
    console.log(JSON.stringify({ scope: "离线自动选取，未调用模型，未评估最终采用", results }, null, 2));
    if (results.some(group => group.failures.length)) process.exitCode = 1;
  } finally {
    await runtime?.close();
    store.close();
  }
}

const root = mkdtempSync(join(tmpdir(), "devdesk-replay-"));
try {
  await replay(root);
} finally {
  rmSync(root, { recursive: true, force: true });
}
