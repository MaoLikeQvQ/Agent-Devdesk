import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import type { KnowledgeHit, KnowledgeSettings } from "@agent-devdesk/contracts/engine/knowledge.js";
import { KnowledgeModel } from "../src/engine/knowledge-model.js";
import { ModelSettingsStore } from "../src/engine/model-settings.js";
import { createModelTransport } from "../src/engine/model-transport.js";
import { tempDir, testConfig } from "./helpers.js";
import { anthropicTextResponse, anthropicToolResponse } from "./model-http.js";

const signal = new AbortController().signal;
const hit: KnowledgeHit = {
  id: "private-hit", version: 1, kind: "fact", status: "active", title: "项目工具",
  topic: "依赖管理", content: "项目使用 pnpm", roles: ["main"], tags: [], updatedAt: new Date().toISOString(),
  source: { kind: "message", id: "private-source", version: "1", label: "private-title", sessionId: "private-session" },
};
const quote = { kind: "fact", title: hit.title, content: hit.content, topic: hit.topic, tags: [], quote: "使用 pnpm" };
const answer = { parts: [{ text: "使用 pnpm", citations: ["1"] }] };

async function fixture(protocol: "anthropic" | "openai" | "openai-responses" = "anthropic") {
  const root = await tempDir();
  const db = new Database(":memory:");
  const modelSettingsStore = new ModelSettingsStore(testConfig(root, root, 4310).globalModelSettingsFile);
  const modelTransport = createModelTransport();
  const gateway = new KnowledgeModel(db, { modelSettingsStore, modelTransport });
  const requests: { body: string; path: string }[] = [];
  const responses: string[] = [];
  const server = createServer(async (request, reply) => {
    let body = "";
    for await (const part of request) body += part;
    requests.push({ body, path: request.url! });
    const response = responses.shift();
    if (response === "redirect") {
      reply.writeHead(307, { location: "/leak" });
      reply.end();
    } else if (response !== "stop") {
      reply.writeHead(200, { "content-type": "text/event-stream" });
      reply.end(response ?? anthropicTextResponse("unexpected call"));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No server");
  const local = `http://127.0.0.1:${address.port}`;
  const save = (baseUrl: string, expectedRevision: number) => modelSettingsStore.save({
    protocol, modelId: "test-model", baseUrl, apiKey: "local-test-only", expectedRevision,
  }).models.at(-1)!.id;
  save(local + "/learn", 0);
  const answerModel = save(local + "/answer", 1);
  const remote = save("https://example.invalid/v1", 2);
  const settings: KnowledgeSettings = {
    modelPolicy: "local", answerModel, learningModel: null, enabled: true, recall: true, dailyTokens: 30000, revision: 1,
  };
  return {
    requests, responses, server, remote, gateway, settings,
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await modelTransport.close();
      modelSettingsStore.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it("sends only review facts, validates citations and keeps the source identity local", async () => {
  const { gateway, settings, requests, responses, close } = await fixture();
  try {
    const work = { title: "private-title", version: "private-version", sessionId: "private-session",
      facts: [{ title: "处理经过", content: "改用 pnpm" }], verification: "未正式验收", outcome: "unknown" as const };
    responses.push(anthropicTextResponse(JSON.stringify(answer)),
      anthropicTextResponse(JSON.stringify({ parts: [{ text: "使用 pnpm", citations: ["3"] }] })));
    expect(await gateway.review(work, settings, signal)).toEqual(answer.parts);
    expect(requests[0].body).toContain("改用 pnpm");
    expect(requests[0].body).toContain("未正式验收");
    expect(requests[0].body).not.toContain("private-");
    await expect(gateway.review(work, settings, signal)).rejects.toThrow();
  } finally { await close(); }
});

it("uses independent managed connections, maps references and accounts for each purpose without a session", async () => {
  const { gateway, settings, requests, responses, close } = await fixture();
  try {
    responses.push(anthropicTextResponse(JSON.stringify({ items: [quote] })),
      anthropicTextResponse(JSON.stringify(answer)), anthropicTextResponse(JSON.stringify(answer)));
    expect(await gateway.extract(hit.content, settings, signal)).toEqual([quote]);
    expect(await gateway.answer("使用什么工具？", [hit], settings, signal))
      .toEqual([{ text: "使用 pnpm", citations: [hit.id] }]);
    expect(await gateway.summarize([hit], settings, signal)).toEqual([{ text: "使用 pnpm", citations: [hit.id] }]);
    expect(requests.map(r => r.path.split("/")[1])).toEqual(["learn", "answer", "learn"]);
    for (const { body } of requests) {
      expect(body).not.toContain("private-");
      expect(JSON.parse(body).tools ?? []).toEqual([]);
    }
    expect(gateway.usage()).toMatchObject(["answer", "extract", "summary"].map(purpose =>
      ({ purpose, calls: 1, model: "test-model", tokens: 2 })));
    expect(gateway.learningBudgetUsed()).toBe(4);
  } finally { await close(); }
});

it("rejects invented quotes and unbound citations, tool calls and incomplete responses", async () => {
  const { gateway, settings, responses, close } = await fixture();
  try {
    responses.push(anthropicTextResponse(JSON.stringify({ items: [quote] })),
      anthropicTextResponse(JSON.stringify({ parts: [{ text: "未知", citations: ["2"] }] })),
      anthropicToolResponse("bash", { command: "invalid" }),
      anthropicTextResponse(JSON.stringify(answer), "max_tokens"));
    await expect(gateway.extract("只用 npm", settings, signal)).rejects.toMatchObject({ code: "KNOWLEDGE_MODEL_FORMAT" });
    await expect(gateway.answer("?", [hit], settings, signal)).rejects.toMatchObject({ code: "KNOWLEDGE_MODEL_FORMAT" });
    for (let index = 0; index < 2; index++) {
      await expect(gateway.answer("?", [hit], settings, signal)).rejects.toMatchObject({ code: "KNOWLEDGE_MODEL_FAILED" });
    }
    expect(gateway.usage().find(item => item.purpose === "answer")?.calls).toBe(3);
  } finally { await close(); }
});

it("blocks remote, disabled, sensitive and inactive inputs before transmission, and disallows HTTP redirects", async () => {
  const { gateway, settings, requests, responses, remote, close } = await fixture();
  try {
    await expect(gateway.extract(hit.content, { ...settings, learningModel: remote }, signal))
      .rejects.toMatchObject({ code: "KNOWLEDGE_MODEL_LOCAL" });
    await expect(gateway.extract(hit.content, { ...settings, modelPolicy: "off" }, signal))
      .rejects.toMatchObject({ code: "KNOWLEDGE_MODEL_OFF" });
    await expect(gateway.extract("password=fixture", settings, signal))
      .rejects.toMatchObject({ code: "KNOWLEDGE_SENSITIVE" });
    expect(await gateway.answer("?", [{ ...hit, status: "disabled" }], settings, signal)).toEqual([]);
    expect(gateway.usage()).toEqual([]);
    responses.push("redirect");
    await expect(gateway.answer("?", [hit], settings, signal)).rejects.toMatchObject({ code: "KNOWLEDGE_MODEL_FAILED" });
    expect(requests).toHaveLength(1);
    expect(gateway.usage()).toMatchObject([{ purpose: "answer", calls: 1, tokens: null }]);
  } finally { await close(); }
});

it("keeps missing usage unknown and reserves learning budget for unmetered completions", async () => {
  const { gateway, settings, responses, requests, close } = await fixture("openai");
  try {
    const completion = {
      id: "chat", object: "chat.completion.chunk", model: "test-model",
      choices: [{ index: 0, delta: { role: "assistant", content: '{"items":[]}' }, finish_reason: "stop" }],
    };
    responses.push(`data: ${JSON.stringify(completion)}\n\ndata: [DONE]\n\n`);
    expect(await gateway.extract(hit.content, settings, signal)).toEqual([]);
    expect(gateway.usage()).toMatchObject([{ purpose: "extract", calls: 1, tokens: null }]);
    expect(gateway.learningBudgetUsed()).toBeGreaterThan(0);
    await expect(gateway.extract(hit.content, { ...settings, dailyTokens: 1 }, signal))
      .rejects.toMatchObject({ code: "KNOWLEDGE_MODEL_BUDGET" });
    expect(requests).toHaveLength(1);
  } finally { await close(); }
  expect(gateway.learningBudgetUsed()).toBe(0);
  await expect(gateway.extract(hit.content, settings, signal)).rejects.toMatchObject({ code: "KNOWLEDGE_MODEL_CANCELLED" });
});

it("accepts grounded Responses API answers independently of the background budget", async () => {
  const { gateway, settings, responses, close } = await fixture("openai-responses");
  try {
    const text = JSON.stringify(answer);
    const item = { id: "msg", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text, annotations: [] }] };
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    responses.push(event("response.output_item.added", { output_index: 0, item: { ...item, content: [] } }) +
      event("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }) +
      event("response.output_item.done", { output_index: 0, item }) +
      event("response.completed", { response: { id: "resp", status: "completed", model: "test-model",
        output: [item], usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } } }));
    expect(await gateway.answer("?", [hit], { ...settings, dailyTokens: 0 }, signal))
      .toEqual([{ text: "使用 pnpm", citations: [hit.id] }]);
    expect(gateway.usage()).toMatchObject([{ purpose: "answer", calls: 1, tokens: 5 }]);
    expect(gateway.learningBudgetUsed()).toBe(0);
  } finally { await close(); }
});

it.each(["cancel", "timeout"] as const)("interrupts an in-flight knowledge request on %s without retry", async mode => {
  const { gateway, settings, server, requests, responses, close } = await fixture();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  try {
    responses.push("stop");
    const controller = new AbortController();
    const started = once(server, "request");
    const output = gateway.answer("?", [hit], settings, controller.signal);
    const code = mode === "cancel" ? "KNOWLEDGE_MODEL_CANCELLED" : "KNOWLEDGE_MODEL_TIMEOUT";
    const rejected = expect(output).rejects.toMatchObject({ code });
    await Promise.race([started, rejected]);
    if (mode === "cancel") controller.abort();
    else deadline.abort();
    await rejected;
    expect(requests).toHaveLength(1);
  } finally {
    timeout.mockRestore();
    await close();
  }
});
