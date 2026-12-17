import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ModelPrices } from "../src/agent/model-prices.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

const source = "https://models.dev/api.json";
const catalog = {
  gateway: { api: "https://gateway.example/v1", models: {
    "gpt-test": { cost: { input: 4, output: 9 } },
    shared: { cost: { input: 0, output: 0 } },
    invalid: { cost: { input: -1, output: 2 } },
  } },
  openai: { models: {
    "gpt-test": { cost: { input: 2, output: 8, cache_read: 0.1, cache_write: 3 } },
    shared: { cost: { input: 1, output: 1 } },
  } },
};

test("Models.dev lookup prefers endpoint, then provider and original model, never arbitrary ambiguous rates", async t => {
  const fetchPrice = t.mock.method(globalThis, "fetch", async () => Response.json(catalog));
  const store = new Store(":memory:");
  const data = await mkdtemp(join(tmpdir(), "devdesk-prices-"));
  const workflow = new Workflow(store, data);
  const app = createApi(workflow);
  t.after(async () => { await app.close(); await workflow.close(); store.db.close(); await rm(data, { recursive: true, force: true }); });
  const [first, second] = await Promise.all([
    store.prices.lookup("GPT-test", "gateway.example"), store.prices.lookup("proxy/gpt-test", "localhost"),
  ]);
  assert.equal(first.match?.pricing.input, 4);
  assert.deepEqual(second.match?.pricing, { input: 2, output: 8, cacheRead: 0.1, cacheWrite: 3 });
  assert.equal((await store.prices.lookup("gateway/gpt-test", "localhost")).match?.provider, "gateway");
  for (const id of ["shared", "invalid", "unlisted"]) assert.equal((await store.prices.lookup(id, "localhost")).match, undefined);
  const preview = await app.inject({ method: "POST", url: "/api/settings/model-price", payload: { modelId: "shared", hostname: "gateway.example" } });
  assert.equal(preview.json().match.pricing.input, 0);
  assert.equal(fetchPrice.mock.callCount(), 1);
  const [url, options] = fetchPrice.mock.calls[0].arguments;
  assert.equal(url, source);
  assert.ok(options);
  assert.equal(options.headers, undefined);
  assert.equal(options.body, undefined);
  assert.ok(options.signal);
});

test("price cache survives restart, refreshes after 24 hours, and preserves the last good prices on failure", async t => {
  const root = await mkdtemp(join(tmpdir(), "devdesk-prices-"));
  const file = join(root, "cache.sqlite");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let data: object = catalog;
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(data));
  let store = new Store(file);
  t.after(async () => { store.db.close(); await rm(root, { recursive: true, force: true }); });
  const first = await store.prices.lookup("gpt-test", "localhost");
  assert.ok(first.match);
  store.db.close();
  store = new Store(file);
  assert.deepEqual(await store.prices.lookup("gpt-test", "localhost"), first);
  assert.equal(request.mock.callCount(), 1);
  t.mock.timers.tick(86_400_000);
  data = {};
  assert.deepEqual(await store.prices.lookup("gpt-test", "localhost"), { ...first, stale: true });
  await store.prices.lookup("another", "localhost");
  assert.equal(request.mock.callCount(), 2);
  t.mock.timers.tick(60_000);
  data = catalog;
  assert.equal((await store.prices.lookup("gpt-test", "localhost")).stale, false);
  assert.equal(request.mock.callCount(), 3);
  request.mock.mockImplementation(async () => { throw new Error("offline"); });
  const cold = new ModelPrices(undefined, () => assert.fail());
  assert.deepEqual(await cold.lookup("gpt-test", "localhost"), { stale: true });
});

test("discussion uses manual pricing only for the default model and meters a role override once even on a slow download", async t => {
  const root = await mkdtemp(join(tmpdir(), "devdesk-meter-"));
  const store = new Store(":memory:");
  const workflow = new Workflow(store, root);
  const api = createApi(workflow);
  const ready = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let downloads = 0;
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url !== source) return fetch(url, options);
    downloads++;
    await ready.promise;
    return Response.json(catalog);
  });
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { model } = JSON.parse(body);
    const packet = { id: "fixture", object: "chat.completion.chunk", model };
    response.setHeader("Content-Type", "text/event-stream");
    response.write("data: " + JSON.stringify({ ...packet, choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }) + "\n\n");
    response.write("data: " + JSON.stringify({ ...packet, choices: [], usage: { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 } }) + "\n\n");
    response.end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    ready.resolve();
    await workflow.close(); await api.close(); store.db.close();
    server.closeAllConnections(); server.close();
    await rm(root, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  store.setModel({ baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "default", apiKey: "", protocol: "openai-completions", pricing: { input: 1, output: 1 } });
  const project = store.saveProject({ id: randomUUID(), name: "test", path: root, branch: "main" });
  const id = store.ensureMain(project.id).id;
  const chat = () => api.inject({ method: "POST", url: "/api/sessions/" + id + "/messages", payload: { text: "OK" } });
  async function waitFor(predicate: () => boolean) {
    const signal = AbortSignal.timeout(8000);
    while (!predicate()) {
      assert.equal(workflow.discussions.detail(id).error, undefined);
      await delay(10, undefined, { signal });
    }
  }
  assert.equal((await chat()).statusCode, 200);
  await waitFor(() => !workflow.discussions.detail(id).busy);
  assert.equal(downloads, 0);
  assert.equal(store.usage.summary().estimatedUsd, 0.001);
  store.setRoles(store.roles().map(role => ({ ...role, modelId: "gpt-test" })));
  assert.equal((await chat()).statusCode, 200);
  await waitFor(() => !workflow.discussions.detail(id).busy);
  assert.equal(store.usage.summary().unpricedTokens, 1000);
  ready.resolve();
  await waitFor(() => store.usage.summary().unpricedTokens === 0);
  const { usage } = (await api.inject({ url: "/api/snapshot" })).json();
  assert.equal(downloads, 1);
  assert.equal(usage.totalTokens, 2000);
  assert.equal(usage.unpricedTokens, 0);
  assert.ok(Math.abs(usage.estimatedUsd - 0.0042) < 1e-10);
  assert.ok(Math.abs((usage.todayEstimatedUsd ?? 0) - 0.0042) < 1e-10);
});
