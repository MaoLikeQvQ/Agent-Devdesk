import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { loadSettings } from "../src/engine/config.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { waitFor } from "./fakes.js";
import { taskFixture, tempDir, testConfig } from "./helpers.js";
import { anthropicTextResponse } from "./model-http.js";

it("learns a completed Main turn, recalls it in a fresh SDK session and keeps it private from Worker", async () => {
  const bodies: string[] = [];
  const provider = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(Buffer.concat(chunks).toString());
    reply.writeHead(200, { "Content-Type": "text/event-stream" });
    reply.end(anthropicTextResponse("收到。"));
  });
  const root = await tempDir();
  const config = testConfig(root, root, 4310);
  await loadSettings(config);
  const store = new Store(":memory:");
  const runtime = new Runtime(config, store);
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") throw Error("No HTTP provider");
    runtime.factory.modelSettingsStore.save({
      expectedRevision: 0,
      protocol: "anthropic",
      baseUrl: "http://127.0.0.1:" + address.port,
      modelId: "fixture",
      apiKey: "offline-test",
    });
    const knowledge = runtime.knowledge;
    knowledge.configure({ ...knowledge.status().settings, enabled: true, recall: true, modelPolicy: "off" });
    // Manual titles keep background naming requests out of the model trace.
    const first = store.renameSession(store.sessions()[0]!.id, "建立约定");
    const preference = "以后请求日志统一使用 NebulaTrace";
    await runtime.send(first.id, preference);
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(first.id));
    expect(store.messages(first.id).at(-1)?.content).toBe("收到。");
    const input = store.messages(first.id).find((m) => m.role === "user")!;
    const query = "请求日志怎么写？";
    const hits = () => knowledge.search({ q: query }).hits;
    await expect.poll(hits, { timeout: 3000 }).toMatchObject([
      {
        kind: "preference",
        content: preference,
        roles: ["main"],
        source: { kind: "message", id: input.id, sessionId: first.id },
      },
    ]);
    const learned = hits()[0]!;

    // A new session excludes conversation history as a source of the preference.
    const fresh = store.renameSession(store.createSession("Main").id, "查询约定");
    await runtime.send(fresh.id, query);
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(fresh.id));
    expect(bodies).toHaveLength(2);
    expect(bodies.at(-1)).toContain(query);
    expect(bodies.at(-1)).toContain("<available_memory>");
    expect(bodies.at(-1)).toContain(learned.id);
    expect(bodies.at(-1)).toContain(preference);
    expect(store.memoryHistory.query({ sessionId: fresh.id }, runtime.memory).records).toMatchObject([
      { source: "automatic", available: true, entry: { id: learned.id, content: preference } },
    ]);
    expect(JSON.stringify(store.messages(fresh.id))).not.toContain(preference);

    const task = store.insertTask(taskFixture(store));
    const session = store.createSession(task.title, task.id);
    const worker = await runtime.factory.createActor({
      role: "worker",
      taskId: task.id,
      sessionId: session.id,
      name: "Worker",
      cwd: root,
      tools: [],
      publicAssignment: query,
    });
    try {
      expect(await worker.run(query)).toBe("收到。");
      expect(bodies).toHaveLength(3);
      expect(bodies.at(-1)).toContain(query);
      expect(bodies.at(-1)).not.toContain(learned.id);
      expect(bodies.at(-1)).not.toContain("NebulaTrace");
      expect(store.memoryHistory.query({ taskId: task.id }, runtime.memory).collections).toMatchObject([
        { role: "worker", status: "empty" },
      ]);
      expect(() =>
        knowledge.readForAgent({ role: "worker", taskId: task.id }, learned.id, learned.version),
      ).toThrowError("资料不存在或已不可见");
    } finally {
      worker.dispose();
    }
    await runtime.send(fresh.id, "本项目使用 npm");
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(fresh.id));
    const manager = () => knowledge.search({q:"项目包管理器"}).hits.filter(h=>h.title==="项目包管理器");
    await expect.poll(manager).toHaveLength(1);
    const previous = manager()[0]!;
    await runtime.send(fresh.id, "之前说的 npm 已经改成 pnpm");
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(fresh.id));
    await expect.poll(manager).toMatchObject([{id:previous.id,version:2, content:"之前说的 npm 已经改成 pnpm"}]);
    expect(knowledge.detail(previous.id,2).history[0]?.content).toBe("本项目使用 npm");
    expect(()=>knowledge.readForAgent({role:"main"},previous.id,1)).toThrow();

    const style = "以后回复请简洁";
    await runtime.send(fresh.id, style);
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(fresh.id));
    const personal = () => knowledge.search({ q: "", view: "user" }).hits;
    await expect.poll(personal).toHaveLength(1);
    const checkTurn = async (q: string) => {
      const session = store.renameSession(store.createSession("Main").id, "上下文核对");
      await runtime.send(session.id, q);
      await waitFor(() => !runtime.snapshot().busySessionIds.includes(session.id));
      expect(bodies.at(-1)).toContain(q);
      return bodies.at(-1);
    };
    expect(await checkTurn("介绍当前项目")).toContain(style);
    expect(bodies.at(-1)).toContain("之前说的 npm 已经改成 pnpm");
    expect(await checkTurn("这次详细解释侧栏布局")).not.toContain(style);
    const [saved] = personal();
    knowledge.manage({ action: "forget", id: saved.id, expectedVersion: saved.version });
    expect(await checkTurn("继续讨论侧栏")).not.toContain(style);

    knowledge.configure({ ...knowledge.status().settings, shareChecks: true });
    store.check({
      id: "source-check", taskId: task.id, name: "登录回归", kind: "test", command: "private-command",
      output: "private-output", codeSha: "b".repeat(40), goalRevision: 1, exitCode: 1, createdAt: new Date().toISOString(),
    });
    const shared = () => knowledge.search({ q: "", view: "experience" }).hits;
    await expect.poll(shared).toHaveLength(1);
    const goal = store.insertTask(taskFixture(store, { confirmedGoal: "修复登录页" }));
    const leadSession = store.createSession(goal.title, goal.id);
    const lead = await runtime.factory.createActor({
      role: "taskLead", taskId: goal.id, sessionId: leadSession.id, name: "Lead", cwd: root, tools: [],
    });
    try {
      await lead.run(JSON.stringify({ event: "task_start" }));
      const sent = bodies.at(-1);
      expect(sent).toContain(shared()[0].id);
      expect(sent).toContain("历史检查「登录回归」失败");
      expect(sent).not.toContain(task.id);
      expect(sent).not.toMatch(/private-command|private-output|source-check/);
      expect(store.memoryHistory.query({ taskId: goal.id }, runtime.memory).records).toMatchObject([
        { source: "automatic", available: true, entry: { id: shared()[0].id } },
      ]);
    } finally {
      lead.dispose();
    }
  } finally {
    await runtime.close();
    store.close();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
