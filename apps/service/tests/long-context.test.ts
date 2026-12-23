import { expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import * as settings from "@agent-devdesk/contracts/engine/model-settings.js";
import { runAgent } from "../src/agent/agent.js";
import { join } from "node:path";
import { contextPolicy, defaultContext, longContextLimit } from "@agent-devdesk/contracts/engine/model-settings.js";
import { normalizeContext } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { SettingsManager, shouldCompact } from "@earendil-works/pi-coding-agent";
import { meteredUsage, quoteRequest } from "../src/agent/model-usage.js";
import { configureCompaction, requestBudget } from "../src/engine/context-budget.js";
import { createManagedModelRuntime, managedProviderId } from "../src/engine/model-runtime.js";
import { ModelSettingsStore } from "../src/engine/model-settings.js";
import { projectModelUsage, recordModelUsage } from "../src/engine/model-usage.js";
import { Store } from "../src/engine/store.js";
import { tempDir } from "./helpers.js";

const model = { modelId: "gpt-5.4", baseUrl: "https://api.openai.com/v1" };
const atLimit = { input: 200_000, cacheRead: 72_000, cacheWrite: 0, output: 10_000 };
const beyond = { ...atLimit, cacheRead: 72_001 };

it("only protects eligible OpenAI API models and snapshots, respecting earlier thresholds and opt-outs", () => {
  const policy = (window: number, extra = {}) => contextPolicy(model.modelId, model.baseUrl, window, { ...defaultContext, ...extra });
  expect(policy(1_000_000)).toEqual({ threshold: 240_000, longContextLimit: 272_000 });
  expect(policy(256_000).threshold).toBe(204_800);
  expect(policy(1_000_000, { costProtection: false }).threshold).toBe(800_000);
  expect(policy(1_000_000, { autoCompact: false })).toEqual({ threshold: null, longContextLimit: 272_000 });
  expect(longContextLimit("gpt-5.4-2026-03-05", model.baseUrl)).toBe(272_000);
  for (const id of ["gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.3-codex", "gpt-5.4-preview", "gpt-5", "toString"])
    expect(longContextLimit(id, model.baseUrl)).toBeNull();
  for (const url of ["https://api.openai.com.example", "https://chatgpt.com/backend-api/codex", "https://example.test", ""])
    expect(longContextLimit(model.modelId, url)).toBeNull();
});

it("applies the same inclusive trigger to Pi and the last request budget check", async () => {
  const record = { ...model, id: "test", protocol: "openai-responses" as const, apiKey: "test", contextWindow: 1_000_000 };
  const runtime = await createManagedModelRuntime([record]);
  const sdkModel = runtime.getModel(managedProviderId(record), record.modelId)!;
  const settings = SettingsManager.inMemory({}, { projectTrusted: false });
  configureCompaction(settings, sdkModel, defaultContext);
  for (const count of [239_999, 240_000]) {
    const content = "x".repeat(Math.floor(count * 3.5));
    const input = normalizeContext({ messages: [{ role: "user", timestamp: 1, content }] });
    expect(estimateContextTokens(input).tokens).toBe(count);
    expect(requestBudget(sdkModel, input, 80).reached).toBe(count === 240_000);
    expect(shouldCompact(count, sdkModel.contextWindow, settings.getCompactionSettings(sdkModel))).toBe(count === 240_000);
    expect(requestBudget(sdkModel, input, 80, false).reached).toBe(false);
  }
});

it("persists disabled cost protection independently of automatic compaction", async () => {
  const path = join(await tempDir(), "context.sqlite");
  const store = new ModelSettingsStore(path);
  store.assign({ expectedRevision: 0, context: { costProtection: false } });
  store.close();
  const restored = new ModelSettingsStore(path);
  try { expect(restored.public().context).toEqual({ ...defaultContext, costProtection: false }); }
  finally { restored.close(); }
});

it("counts cached input but excludes output, then applies the multiplier to the whole request", () => {
  expect(quoteRequest(atLimit, model).usd).toBeCloseTo(0.668, 9);
  expect(quoteRequest(beyond, model).usd).toBeCloseTo(1.2610005, 9);
  expect(quoteRequest(beyond, model).cacheSavedUsd).toBeCloseTo(72_001 * 4.5 / 1e6, 9);
  expect(quoteRequest(beyond, model, { input: 1, output: 5 }).usd).toBeNull();
  const custom = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
  expect(quoteRequest({ ...atLimit, cacheWrite: 1 }, model, custom).usd).toBeCloseTo(0.4894025, 9);
  expect(quoteRequest(beyond, { ...model, baseUrl: "https://gateway.example" }, custom).usd).toBeCloseTo(0.2572001, 9);
});

it("sums per-request prices once without applying a multiplier to accumulated project tokens", () => {
  const store = new Store(":memory:");
  try {
    const record = { ...model, provider: "pidone-test", api: "openai-responses", sessionId: "s", executionId: "e", taskId: null };
    for (const entryId of ["one", "two", "three", "three"])
      recordModelUsage(store, { ...record, entryId, ...(entryId === "three" ? beyond : atLimit) });
    const row = projectModelUsage(store, null).models[0]!;
    expect(row.main).toEqual(row.usage);
    expect(row.usage.estimatedUsd).toBeCloseTo(0.668 * 2 + 1.2610005, 9);
    expect(row.usage.longContextRequests).toBe(1);
    expect(row.usage.unpricedTokens).toBe(0);
  } finally { store.close(); }
});

it("does not infer a surcharge from the combined usage of two split-turn summaries", () => {
  const usage = meteredUsage("sdk", {
    id: "compact", parentId: null, type: "compaction", timestamp: "2026-12-18T00:00:00.000Z",
    firstKeptEntryId: "tail", tokensBefore: 300000, summary: "History\n\n---\n\n**Turn Context (split turn):**\n\nPrefix",
    usage: { ...beyond, totalTokens: 282001, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }, undefined, model);
  expect(usage).toMatchObject({ tokens: 282001, usd: null });
});

it("checks the original workspace after adding a large input and keeps it for the retried turn", async () => {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.stringify(JSON.parse(body).messages));
    const text = "reply-" + requests.length;
    const packet = { id: "budget", object: "chat.completion.chunk", model: model.modelId };
    const input = requests.length === 1 ? 225_000 : 500;
    response.setHeader("Content-Type", "text/event-stream");
    response.write("data: " + JSON.stringify({ ...packet, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }] }) + "\n\n");
    response.write("data: " + JSON.stringify({ ...packet, choices: [], usage: { prompt_tokens: input, completion_tokens: 10, total_tokens: input + 10 } }) + "\n\n");
    response.end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  const policy = settings.contextPolicy;
  const mock = vi.spyOn(settings, "contextPolicy").mockImplementation((id, _url, window, config) => policy(id, model.baseUrl, window, config));
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing local port");
    const cwd = await tempDir();
    let file: string | undefined;
    const run = (prompt: string) => runAgent({
      role: "main", cwd, instructions: "test", prompt, sessionDir: join(cwd, "sessions"),
      resumeSessionFile: file, onSessionFile: path => { file = path; },
      model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1",
        modelId: model.modelId, contextWindow: 1_000_000, apiKey: "" },
      tools: [], skillPaths: [], extensionPaths: [],
    }, AbortSignal.timeout(15_000), () => {});
    await run("previous-history " + "x".repeat(120_000));
    await run("pending-request " + "y".repeat(120_000));
    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain("previous-history");
    expect(requests[1]).not.toContain("pending-request");
    expect(requests[2]).toContain("pending-request");
    expect(requests[2]).not.toContain("previous-history");
  } finally {
    mock.mockRestore();
    server.closeAllConnections();
    server.close();
  }
});
