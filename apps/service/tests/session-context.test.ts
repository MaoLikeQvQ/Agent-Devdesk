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

it.each(["main", "taskLead"])("protects live %s turns, cancels and compacts idle history without appending chat messages", async role => {
  const bodies: string[] = [];
  let hold = false;
  const provider = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(Buffer.concat(chunks).toString());
    if (hold) return;
    reply.writeHead(200, { "Content-Type": "text/event-stream" });
    reply.end(anthropicTextResponse(bodies.length > 2 ? "private summary" : "accepted"));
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
    const task = role === "taskLead" ? store.insertTask(taskFixture(store, {
      status: "paused", phase: "已暂停", worktree: config.project,
    })) : null;
    const { id } = task ? store.createSession(task.title, task.id) : store.renameSession(store.sessions()[0]!.id, "手动压缩");
    const signal = new AbortController().signal;
    expect(runtime.context(id).blocked).toBe("short");
    await expect(runtime.compact(id, signal)).rejects.toMatchObject({ code: "COMPACT_SHORT" });
    expect(store.executions()).toHaveLength(0);
    await runtime.send(id, "Historical item ".repeat(200));
    await expect(runtime.compact(id, signal)).rejects.toMatchObject({ code: "COMPACT_BUSY" });
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(id));
    expect(store.messages(id).at(-1)?.content).toEqual("accepted");
    expect(runtime.context(id)).toMatchObject({ blocked: "short", tokens: { input: 1, output: 1 } });
    const actor = task ? runtime.taskLayer.scopes.get(task.id)!.lead! : runtime.mainLayer.agents.get(id)!.actor!;
    actor.sdk.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 32 } });
    await runtime.send(id, "Current item ".repeat(80));
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(id));
    const detail = runtime.context(id);
    const isolated = store.createSession("Main");
    expect(runtime.context(isolated.id).tokens).toBeUndefined();
    expect(runtime.context(isolated.id).breakdown).toBeUndefined();
    store.setSessionArchived(id, true);
    await expect(runtime.compact(id, signal)).rejects.toMatchObject({ code: "COMPACT_ARCHIVED" });
    store.setSessionArchived(id, false);
    expect(detail.blocked).toBeUndefined();
    expect(detail.breakdown!.user).toBeGreaterThan(100);
    expect(JSON.stringify(detail)).not.toContain("Historical");
    const history = store.messages(id);
    const taskBefore = task && store.task(task.id);
    hold = true;
    const cancel = new AbortController();
    const attempt = runtime.compact(id, cancel.signal);
    await waitFor(() => bodies.length > 2);
    await expect(runtime.send(id, "during summary")).rejects.toMatchObject({ code: "COMPACT_BUSY" });
    await expect(runtime.compact(id, signal)).rejects.toMatchObject({ code: "COMPACT_BUSY" });
    cancel.abort();
    await expect(attempt).rejects.toMatchObject({ code: "COMPACT_STOPPED" });
    hold = false;
    const receipt = await runtime.compact(id, signal);
    expect(receipt.estimatedAfter).toBeGreaterThan(0);
    expect(JSON.stringify(receipt)).not.toContain("private summary");
    expect(store.messages(id)).toEqual(history);
    if (task) expect(store.task(task.id)).toEqual(taskBefore);
    expect(runtime.context(id)).toMatchObject({ blocked: "short", currentTokens: receipt.estimatedAfter });
    expect(runtime.context(id).tokens!.total).toBeGreaterThan(detail.tokens!.total);
    await runtime.send(id, "Continue");
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(id));
    expect(bodies.at(-1)).toContain("private summary");
    expect(bodies.at(-1)).not.toContain("Historical item");
    expect(store.messages(id).at(-2)?.content).toBe("Continue");
  } finally {
    await runtime.close();
    store.close();
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

it("compacts the original Main transcript through HTTP and keeps the visible messages and pending queue", async () => {
  const { Store: WorkspaceStore } = await import("../src/storage/store.js");
  const { Workflow } = await import("../src/workflow/workflow.js");
  const { createApi } = await import("../src/http/api.js");
  const store = new WorkspaceStore(":memory:");
  const workflow = new Workflow(store, await tempDir());
  const app = createApi(workflow);
  const requests: string[] = [];
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.stringify(JSON.parse(body).messages));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(anthropicTextResponse("local-answer-" + requests.length));
  }).listen(0, "127.0.0.1");
  try {
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") throw Error("No HTTP provider");
    store.setModel({
      protocol: "anthropic-messages", baseUrl: "http://127.0.0.1:" + address.port, modelId: "fixture", apiKey: "offline",
      pricing: { input: 1, output: 1 },
    });
    const { id } = store.createSession(null);
    const post = (action: string, payload = {}) => app.inject({ method: "POST", url: "/api/sessions/" + id + "/" + action, payload });
    const chat = async (text: string) => {
      expect((await post("messages", { text })).statusCode).toBe(200);
      await waitFor(() => !workflow.discussions.busySessionIds().includes(id));
      expect(workflow.discussions.detail(id).error).toBeUndefined();
    };
    await chat("earlier-history " + "x".repeat(31_000));
    expect(workflow.discussions.detail(id).stats?.context.compactable).toBe(false);
    expect((await post("compact")).statusCode).toBe(409);
    for (let i = 0; i < 3; i++) await chat("recent-turn " + "y".repeat(31_000));
    const context = workflow.discussions.detail(id).stats!.context;
    expect(context.compactable).toBe(true);
    expect(context.breakdown!.user).toBeGreaterThan(20_000);
    const before = store.mainDetail(id).messages;
    store.enqueue(id, "do not send", []);
    expect((await post("compact")).statusCode).toBe(409);
    expect(store.queued(id)).toHaveLength(1);
    store.dequeue(id, store.queued(id)[0]!.id, true);
    const result = await post("compact");
    expect(result.statusCode, result.body).toBe(200);
    expect(result.body).not.toContain("local-answer");
    expect(store.mainDetail(id).messages).toEqual(before);
    expect(workflow.discussions.detail(id).stats?.context.currentTokens).toBe(result.json().estimatedAfter);
    await chat("continue");
    expect(requests.at(-1)).toContain("local-answer-5");
    expect(requests.at(-1)).not.toContain("earlier-history");
  } finally {
    await app.close();
    await workflow.close();
    store.db.close();
    provider.closeAllConnections();
    provider.close();
  }
});
