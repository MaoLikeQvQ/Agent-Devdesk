import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { actorSession } from "../src/agent/actor-session.js";
import { collectMainSessionStats, collectTaskSessionStats } from "../src/agent/session-stats.js";
import { Store } from "../src/storage/store.js";

function jsonlLine(entry: Record<string, unknown>) {
  return JSON.stringify(entry);
}

function makeTranscriptLines(opts: { includeThirdStep?: boolean } = {}) {
  const lines = [
    jsonlLine({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-18T01:00:00.000Z", cwd: "/tmp" }),
    jsonlLine({
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-18T01:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1766019601000 },
    }),
    jsonlLine({
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-18T01:00:05.000Z",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }],
        api: "openai-completions",
        provider: "openai",
        model: "model-old",
        stopReason: "toolUse",
        timestamp: 1766019605000,
        usage: {
          input: 1000,
          output: 200,
          cacheRead: 2000,
          cacheWrite: 0,
          reasoning: 50,
          totalTokens: 3200,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    }),
    jsonlLine({
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-12-18T01:00:06.000Z",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "read",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 1766019606000,
      },
    }),
    jsonlLine({
      type: "message",
      id: "u2",
      parentId: "tr1",
      timestamp: "2026-12-18T01:00:10.000Z",
      message: { role: "user", content: [{ type: "text", text: "继续" }], timestamp: 1766019610000 },
    }),
    jsonlLine({
      type: "message",
      id: "a2",
      parentId: "u2",
      timestamp: "2026-12-18T01:00:15.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "完成" }],
        api: "openai-completions",
        provider: "openai",
        model: "model-current",
        stopReason: "stop",
        timestamp: Date.parse("2026-12-18T01:00:12.000Z"),
        usage: {
          input: 500,
          output: 300,
          cacheRead: 4500,
          cacheWrite: 500,
          reasoning: 100,
          totalTokens: 5800,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    }),
  ];

  if (opts.includeThirdStep) {
    lines.push(
      jsonlLine({
        type: "message",
        id: "u3",
        parentId: "a2",
        timestamp: "2026-12-18T01:00:20.000Z",
        message: { role: "user", content: [{ type: "text", text: "再查一步" }], timestamp: 1766019620000 },
      }),
      jsonlLine({
        type: "message",
        id: "a3",
        parentId: "u3",
        timestamp: "2026-12-18T01:00:26.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "已确认" }],
          api: "openai-completions",
          provider: "openai",
          model: "model-current",
          stopReason: "stop",
          timestamp: 1766019626000,
          usage: {
            input: 200,
            output: 100,
            cacheRead: 5800,
            cacheWrite: 0,
            reasoning: 20,
            totalTokens: 6100,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      }),
    );
  }

  return lines.join("\n") + "\n";
}

test("collectMainSessionStats falls back cleanly without configured model or transcript file", async t => {
  const data = await mkdtemp(join(tmpdir(), "devdesk-stats-empty-"));
  const store = new Store(":memory:");
  t.after(async () => {
    store.db.close();
    await rm(data, { recursive: true, force: true });
  });

  const session = store.createSession(null);
  store.chat(session.id, "user", "测试一条消息");
  const detail = store.mainDetail(session.id);

  const stats = collectMainSessionStats(store, data, detail);
  assert.equal(stats.turns, 1);
  assert.equal(stats.steps, 0);
  assert.equal(stats.toolCalls, 0);
  assert.equal(stats.totalDurationMs, 0);
  assert.equal(stats.tokens.total, 0);
  assert.equal(stats.tokens.cacheHitRate, null);
  assert.equal(stats.tokens.estimatedUsd, null);
  assert.equal(stats.context.contextWindow, 256_000);
  assert.equal(stats.context.currentTokens, 0);
});

test("collectMainSessionStats parses transcript metrics, costs, context, previousModels and invalidates cache on update", async t => {
  const data = await mkdtemp(join(tmpdir(), "devdesk-stats-main-"));
  const store = new Store(":memory:");
  t.after(async () => {
    store.db.close();
    await rm(data, { recursive: true, force: true });
  });

  store.setModel({
    protocol: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    modelId: "model-current",
    apiKey: "sk-test",
    contextWindow: 512_000,
    pricing: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 },
  });

  const session = store.createSession(null);
  const actor = actorSession(store, data, session.id, "main");
  await mkdir(actor.sessionDir, { recursive: true });
  const file = join(actor.sessionDir, "transcript.jsonl");
  await writeFile(file, makeTranscriptLines(), "utf8");
  actor.onSessionFile(file);

  const firstMsgTime = "2026-12-18T01:00:05.000Z";
  const secondMsgTime = "2026-12-18T01:00:15.000Z";
  const detail = store.mainDetail(session.id);
  detail.messages.push(
    {
      id: "m1",
      sessionId: session.id,
      role: "assistant",
      text: "第一步",
      createdAt: firstMsgTime,
      activity: { startedAt: "2026-12-18T01:00:01.000Z", tools: ["read"], total: 1 },
    },
    {
      id: "m2",
      sessionId: session.id,
      role: "assistant",
      text: "第二步",
      createdAt: secondMsgTime,
      activity: { startedAt: "2026-12-18T01:00:10.000Z", tools: [] },
    },
  );

  const stats = collectMainSessionStats(store, data, detail, {
    startedAt: "2026-12-18T01:00:20.000Z",
    tools: ["grep"],
    total: 1,
  });

  assert.equal(stats.turns, 2);
  assert.equal(stats.steps, 2);
  assert.equal(stats.toolCalls, 2);
  assert.equal(stats.totalDurationMs, 9_000);
  assert.equal(stats.lastTurnDurationMs, 5_000);
  assert.equal(stats.activeTurnStartedAt, "2026-12-18T01:00:20.000Z");

  assert.equal(stats.tokens.total, 9_000);
  assert.equal(stats.tokens.uncachedInput, 1_500);
  assert.equal(stats.tokens.cacheRead, 6_500);
  assert.equal(stats.tokens.cacheWrite, 500);
  assert.equal(stats.tokens.output, 500);
  assert.equal(stats.tokens.reasoning, 150);
  assert.ok(Math.abs((stats.tokens.cacheHitRate ?? 0) - 6500 / 8500) < 1e-10);

  // 第 2 步命中 currentModel 定价：(500*2 + 300*8 + 4500*0.2 + 500*2.5) / 1e6 = 0.00555
  assert.ok(Math.abs((stats.tokens.estimatedUsd ?? 0) - 0.00555) < 1e-12);
  // 缓存节省：4500 * (2 - 0.2) / 1e6 = 0.0081
  assert.ok(Math.abs((stats.tokens.cacheSavedUsd ?? 0) - 0.0081) < 1e-12);

  assert.equal(stats.context.modelId, "model-current");
  assert.equal(stats.context.contextWindow, 512_000);
  assert.equal(stats.context.currentTokens, 5_800);
  assert.equal(stats.context.peakTokens, 5_800);
  assert.deepEqual(stats.context.lastStep, {
    cacheRead: 4500,
    newInput: 1000,
    output: 300,
    outputTokensPerSecond: 100,
    cacheReuseRate: 4500 / 5500,
  });
  assert.deepEqual(stats.context.previousModels, [
    { modelId: "model-old", contextTokens: 3200, peakContextTokens: 3200, contextWindow: null },
  ]);

  // 写入新一步后，缓存应自动失效并反映最新状态
  await writeFile(file, makeTranscriptLines({ includeThirdStep: true }), "utf8");
  const updated = collectMainSessionStats(store, data, detail);
  assert.equal(updated.turns, 3);
  assert.equal(updated.steps, 3);
  assert.equal(updated.tokens.total, 15_100);
  assert.equal(updated.context.lastStep?.outputTokensPerSecond, undefined);
  assert.equal(updated.context.currentTokens, 6_100);
  assert.equal(updated.context.peakTokens, 6_100);

  const compact = jsonlLine({
    type: "compaction", id: "c1", parentId: "a3", timestamp: "2026-12-18T01:00:27.000Z",
    firstKeptEntryId: "u3", tokensBefore: 6100, summary: "完成检查，保留最后一轮。",
  });
  await writeFile(file, makeTranscriptLines({ includeThirdStep: true }) + "\n" + compact + "\n", "utf8");
  const compressed = collectMainSessionStats(store, data, detail);
  assert.equal(compressed.context.estimated, true);
  assert.ok(compressed.context.currentTokens > 0 && compressed.context.currentTokens < 6100);
  assert.equal(compressed.context.peakTokens, 6100);
  assert.equal(compressed.tokens.total, 15_100);
});

test("collectTaskSessionStats aggregates TaskLead runs and transcript metrics", async t => {
  const data = await mkdtemp(join(tmpdir(), "devdesk-stats-task-"));
  const store = new Store(":memory:");
  t.after(async () => {
    store.db.close();
    await rm(data, { recursive: true, force: true });
  });

  store.setModel({
    protocol: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    modelId: "model-current",
    apiKey: "sk-test",
    contextWindow: 256_000,
  });

  const project = store.saveProject({ id: randomUUID(), name: "demo", path: data, branch: "main" });
  const taskId = randomUUID();
  const stamp = "2026-12-18T01:00:00.000Z";
  store.saveTask({
    id: taskId,
    projectId: project.id,
    title: "任务状态统计测试",
    goal: "验证 TaskLead 状态统计",
    status: "implementing",
    revision: 1,
    goalVersion: 1,
    createdAt: stamp,
    updatedAt: stamp,
  });
  store.saveRun({
    id: randomUUID(),
    taskId,
    role: "taskLead",
    status: "completed",
    startedAt: "2026-12-18T01:00:01.000Z",
    endedAt: "2026-12-18T01:00:11.000Z",
    config: store.roles(project.id).find(r => r.id === "taskLead")!,
  });
  store.saveRun({
    id: randomUUID(),
    taskId,
    role: "taskLead",
    status: "running",
    startedAt: "2026-12-18T01:00:20.000Z",
    config: store.roles(project.id).find(r => r.id === "taskLead")!,
  });
  store.saveRun({
    id: randomUUID(),
    taskId,
    role: "worker",
    workerId: "w-1",
    status: "completed",
    startedAt: "2026-12-18T01:00:02.000Z",
    endedAt: "2026-12-18T01:00:09.000Z",
    config: store.roles(project.id).find(r => r.id === "worker")!,
  });

  const actor = actorSession(store, data, taskId, "lead-1-1");
  await mkdir(actor.sessionDir, { recursive: true });
  const file = join(actor.sessionDir, "lead.jsonl");
  await writeFile(file, makeTranscriptLines(), "utf8");
  actor.onSessionFile(file);

  const detail = store.detail(taskId);
  const stats = collectTaskSessionStats(store, data, detail);

  assert.equal(stats.turns, 2);
  assert.equal(stats.steps, 2);
  assert.equal(stats.toolCalls, 1);
  assert.equal(stats.totalDurationMs, 10_000);
  assert.equal(stats.lastTurnDurationMs, 10_000);
  assert.equal(stats.activeTurnStartedAt, "2026-12-18T01:00:20.000Z");
  assert.equal(stats.context.currentTokens, 5_800);
  assert.equal(stats.context.lastStep?.outputTokensPerSecond, 100);
});
