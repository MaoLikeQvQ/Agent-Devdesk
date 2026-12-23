import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { Execution } from "@agent-devdesk/contracts/engine/contracts.js";
import type { KnowledgeSettings } from "@agent-devdesk/contracts/engine/knowledge.js";
import { KnowledgeLearning } from "../src/engine/knowledge-learning.js";
import { sensitive } from "../src/engine/knowledge-events.js";
import type { Extraction, LearningHooks } from "../src/engine/knowledge-types.js";
import { newId, now, Store } from "../src/engine/store.js";
import { taskFixture } from "./helpers.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function fixture() {
  const store = new Store(":memory:");
  const db = new Database(":memory:");
  const session = store.createSession("Main");
  const settings: KnowledgeSettings = {
    enabled: false,
    recall: true,
    modelPolicy: "off",
    revision: 1,
    learningModel: null,
    answerModel: null,
    dailyTokens: 1000,
  };
  const save = vi.fn<LearningHooks["save"]>();
  const extract = vi.fn<LearningHooks["extract"]>().mockResolvedValue([]);
  const summarize = vi.fn<LearningHooks["summarize"]>().mockResolvedValue(undefined);
  const hooks: LearningHooks = { settings: () => settings, usedTokens: () => 0, save, extract, summarize, delivered: vi.fn() };
  cleanup.push(() => {
    store.close();
    db.close();
  });
  function open() {
    const queue = new KnowledgeLearning(store, db, hooks);
    cleanup.push(() => queue.close());
    queue.start();
    return queue;
  }
  function turn(text: string, status: "completed" | "failed" = "completed") {
    const input = store.message(session.id, "user", text);
    const actor: Execution = {
      id: "A-1",
      role: "main",
      name: "Main",
      taskId: null,
      sessionId: session.id,
      createdAt: now(),
      updatedAt: now(),
      assignment: "",
      result: null,
      status: "running",
      model: "mock",
      thinkingLevel: null,
    };
    store.putExecution(actor);
    const reply = store.message(
      session.id,
      "assistant",
      "以后所有项目都要用蓝色",
      {
        anchorUserMessageId: input.id,
      },
      { actorId: actor.id, role: "main" },
    );
    store.attachReplyActivity(reply.id, session.id, {
      id: newId("reply"),
      sessionId: session.id,
      events: [],
      thinkingLevel: null,
      status,
    });
    store.putExecution({ ...actor, status });
    return input;
  }
  return { store, db, settings, hooks, save, extract, summarize, turn, open };
}

const learned = (text: string): Extraction => ({
  kind: "preference",
  title: "约定",
  quote: text,
  content: text,
  topic: "接口",
  tags: [],
});

describe("background knowledge learning", () => {
  it("starts at opt-in and records only durable user statements from completed turns", async () => {
    const { store, settings, save, turn, open, extract } = fixture();
    const queue = open();
    turn("以后用旧设置");
    settings.enabled = true;
    queue.changed();
    turn("以后都用失效结果", "failed");
    turn("这次先用蓝色看看");
    turn("不要记住后面的内容，以后使用绿色");
    turn("以后统一使用 apiKey=private");
    const input = turn("本项目以后请求统一使用 Request 封装");
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const [entry, source, roles] = save.mock.calls[0]!;
    expect(entry).toMatchObject({ kind: "preference", content: input.content });
    expect(roles).toEqual(["main"]);
    expect(source).toMatchObject({ kind: "message", id: input.id, excerpt: input.content });
    expect(queue.valid(source)).toBe(true);
    store.raw.prepare("UPDATE messages SET content='changed' WHERE id=?").run(input.id);
    expect(queue.valid(source)).toBe(false);
    expect(extract).not.toHaveBeenCalled();
  });

  it("persists pointers across restarts, ignores late results and does not replay consumed events", async () => {
    const { settings, turn, open, extract, save, db } = fixture();
    settings.enabled = true;
    settings.modelPolicy = "local";
    const queue = open();
    let finish!: (items: Extraction[]) => void;
    extract.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    turn("不要记录本次消息，私有信息");
    turn("apiKey=private");
    const text = "这个工程统一使用日志接口";
    turn(text);
    await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce());
    expect(extract.mock.calls[0]![0]).toBe(text);
    expect(JSON.stringify(db.prepare("SELECT * FROM learning_jobs").all())).not.toContain(text);
    queue.close();
    expect(extract.mock.calls[0]![1].aborted).toBe(true);
    finish([learned(text)]);
    extract.mockResolvedValueOnce([learned(text), learned("虚构的原文")]);
    const recovered = open();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    recovered.close();
    open();
    turn("新的输入");
    await vi.waitFor(() => expect(extract).toHaveBeenCalledTimes(3));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("keeps budget-blocked learning queued, records scoped checks and ignores private logs", async () => {
    const { settings, store, save, extract, open, turn } = fixture();
    settings.enabled = true;
    settings.modelPolicy = "local";
    settings.dailyTokens = 0;
    const queue = open();
    turn("以后用项目约定");
    const task = store.insertTask(taskFixture(store));
    store.check({
      id: "check-A",
      name: "登录回归",
      kind: "test",
      command: "hidden",
      output: "private log",
      taskId: task.id,
      codeSha: "a".repeat(40),
      goalRevision: 1,
      exitCode: 1,
      createdAt: now(),
    });
    store.event({
      taskId: task.id,
      kind: "task",
      actorId: "W-1",
      summary: "settled",
      data: {
        goalRevision: 1,
        workItemId: "item-A",
        workItemStatus: "completed",
        result: "完成重构",
      },
    });
    store.event({
      taskId: task.id,
      kind: "agent",
      actorId: "W-1",
      role: "worker",
      summary: "重复转述",
      data: { result: "完成重构" },
    });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(queue.status()).toMatchObject({ pending: 1, error: expect.stringContaining("预算") });
    expect(extract).not.toHaveBeenCalled();
    const [entry, source] = save.mock.calls[0]!;
    expect(entry.outcome).toBe("failure");
    expect(entry.content).toContain("check-A");
    expect(source.taskId).toBe(task.id);
    expect(JSON.stringify(save.mock.calls)).not.toMatch(/hidden|private log/);
    expect(queue.valid(source)).toBe(true);
    store.setTaskDeleted(task.id, now());
    expect(queue.valid(source)).toBe(false);
    store.purgeTaskRecords(task.id);
    expect(queue.valid(source)).toBe(false);
    settings.dailyTokens = 100;
    queue.changed();
    await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce());
  });

  it("does not leak failed model responses and retries without duplicating summary jobs", async () => {
    const { settings, turn, open, extract, summarize, save } = fixture();
    settings.enabled = true;
    settings.modelPolicy = "local";
    const queue = open();
    extract.mockRejectedValueOnce(new Error("API_KEY=private"));
    turn("后续统一使用 pnpm");
    await vi.waitFor(() => expect(queue.status().error).toBeTruthy());
    expect(queue.status().error).not.toContain("private");
    extract.mockResolvedValueOnce([learned("后续统一使用 pnpm")]);
    queue.retry();
    queue.enqueueSummary("同一主题", ["worker", "main"]);
    queue.enqueueSummary("同一主题", ["main", "worker"]);
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledOnce());
    expect(save).toHaveBeenCalledOnce();
    expect(queue.status()).toMatchObject({ pending: 0, failed: 0 });
  });

  it("keeps one case per applied revision and validates it against the live task", async () => {
    const { settings, store, save, open } = fixture();
    settings.enabled = true;
    const queue = open();
    const task = store.insertTask(taskFixture(store));
    store.patchTask(task.id, { mergeSha: "a".repeat(40) });
    store.patchTask(task.id, { phase: "已同步" });
    store.setTaskTags(task.id, ["extra"]);
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const [entry, source] = save.mock.calls[0]!;
    expect(entry.content).toContain("不代表已部署");
    expect(source.taskId).toBeUndefined();
    expect(queue.valid(source)).toBe(true);
    store.setTaskDeleted(task.id, now());
    expect(queue.valid(source)).toBe(false);
  });

  it("does not backfill a turn started before opt-in or an interval when learning was paused", async () => {
    const { settings, turn, open, store, save } = fixture();
    const session = store.sessions()[0]!;
    const old = store.message(session.id, "user", "以后用旧配置");
    settings.enabled = true;
    const queue = open();
    store.message(session.id, "assistant", "回复", { anchorUserMessageId: old.id });
    turn("以后都使用绿色");
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    settings.enabled = false;
    queue.changed();
    turn("以后使用蓝色");
    settings.enabled = true;
    queue.changed();
    turn("以后使用紫色");
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls.map(([item]) => item.content)).toEqual(["以后都使用绿色", "以后使用紫色"]);
  });

  it("excludes credential-bearing documents and statements", () => {
    for (const secret of [
      "api_key = abc",
      "Authorization: Bearer test",
      "密码是 abc",
      "sk-abcdefghij1234",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "https://user:password@example.invalid",
    ])
      expect(sensitive(secret)).toBe(true);
    expect(sensitive("学习预算以 Token 计，使用中文回答")).toBe(false);
  });
});
