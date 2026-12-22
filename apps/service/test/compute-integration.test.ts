import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { ComputeSettings, ModelProtocol } from "@agent-devdesk/contracts";
import { RequestLogs } from "../src/privacy/request-logs.js";
import { runAgent } from "../src/agent/agent.js";
import type { LocalResource } from "../src/compute/catalog.js";
import { ComputeService } from "../src/compute/service.js";
import { anthropicTextResponse, anthropicToolResponse } from "../tests/model-http.js";

const paths = {
  "openai-completions": "/v1/chat/completions",
  "openai-responses": "/v1/responses",
  "anthropic-messages": "/v1/messages",
} as const;
const protocols = Object.keys(paths) as ModelProtocol[];

function responsesEvent(type: string, data: object) {
  return "event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n";
}

function responseStream(protocol: ModelProtocol, proof?: string) {
  const read = { path: "ticket.txt" };
  if (protocol === "anthropic-messages") return proof ? anthropicTextResponse(proof) : anthropicToolResponse("read", read);
  const args = JSON.stringify(read);
  if (protocol === "openai-completions") {
    const delta = proof ? { content: proof } : {
      tool_calls: [{ index: 0, id: "local_read", type: "function", function: { name: "read", arguments: args } }],
    };
    const packet = (value: object, reason: string | null) => "data: " + JSON.stringify({
      id: "fixture-chat", object: "chat.completion.chunk", model: "fixture",
      choices: [{ index: 0, delta: value, finish_reason: reason }],
    }) + "\n\n";
    return packet({ role: "assistant", ...delta }, null) + packet({}, proof ? "stop" : "tool_calls") + "data: [DONE]\n\n";
  }
  const item = proof
    ? { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: proof, annotations: [] }], status: "completed" }
    : { type: "function_call", id: "fc_1", call_id: "local_read", name: "read", arguments: args, status: "completed" };
  const first = proof ? { ...item, content: [] } : { ...item, arguments: "" };
  return responsesEvent("response.output_item.added", { output_index: 0, item: first }) +
    (proof ? responsesEvent("response.output_text.delta", { output_index: 0, content_index: 0, delta: proof })
      : responsesEvent("response.function_call_arguments.delta", { output_index: 0, delta: args })) +
    responsesEvent("response.output_item.done", { output_index: 0, item }) +
    responsesEvent("response.completed", { response: {
      id: "resp_1", model: "fixture", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
    } });
}

async function modelServer(t: TestContext, side: "caller" | "provider") {
  const requests: { raw: string; protocol: ModelProtocol; proof?: string }[] = [];
  const apiKey = side + "-only-key";
  let interrupt: (() => void) | undefined;
  let closed = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const protocol = protocols.find(name => paths[name] === req.url?.split("?")[0]);
    if (!protocol || (req.headers.authorization !== "Bearer " + apiKey && req.headers["x-api-key"] !== apiKey)) {
      res.writeHead(401).end();
      return;
    }
    const body = JSON.parse(raw);
    const messages: Record<string, unknown>[] = body.input ?? body.messages;
    const result = messages.find(message => message.role === "tool" || message.type === "function_call_output" ||
      (Array.isArray(message.content) && message.content.some(part => part.type === "tool_result")));
    const proof = JSON.stringify(result ?? "").match(/local-[0-9a-f]{16}/)?.[0];
    requests.push({ raw, protocol, proof });
    if (side === "caller" && !raw.includes("resume-local")) {
      // End local SDK retries quickly after actually exercising a private 503.
      const repeated = raw.includes("must-stay-local") && requests.slice(0, -1).some(row => row.raw.includes("must-stay-local"));
      res.writeHead(repeated ? 400 : 503, { "content-type": "application/json" }).end('{"error":{"message":"test provider unavailable"}}');
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (raw.includes("partial-stream")) {
      res.once("close", () => { closed++; });
      interrupt = () => res.destroy();
      res.write("data: partial\n\n");
      return;
    }
    res.end(responseStream(protocol, proof));
  }).listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const models: LocalResource[] = protocols.map(protocol => ({
    id: side + "-" + protocol, name: "private name", protocol, source: "workspace", modelId: "fixture", apiKey,
    pricing: { input: side === "provider" ? 1 : 2, output: 3 },
    baseUrl: "http://127.0.0.1:" + address.port + (protocol === "anthropic-messages" ? "" : "/v1"),
  }));
  return { requests, models, interrupt: () => interrupt?.(), closed: () => closed };
}

function save(service: ComputeService, patch: Partial<ComputeSettings>) {
  const { revision, settings } = service.state();
  return service.action({ action: "save", revision, settings: { ...settings, ...patch } });
}

async function pair(provider: ComputeService, caller: ComputeService) {
  await Promise.all([provider.start(), caller.start()]);
  assert.deepEqual(provider.state().transport.addresses, []);
  const offering = await save(provider, { name: "provider", share: true, sharedIds: provider.state().local.map(m => m.id) });
  const accepting = await save(caller, { name: "caller", consume: true, projects: [{ projectId: "allowed", peers: [offering.transport.id] }] });
  const paired = await caller.action({ action: "pair", address: offering.transport.addresses[0] });
  assert.equal(paired.transport.pending[0].code, provider.state().transport.pending[0].code);
  await caller.action({ action: "confirm", peerId: offering.transport.id });
  assert.deepEqual(caller.state().remote, []);
  await provider.action({ action: "confirm", peerId: accepting.transport.id });
  for (let i = 0; i < 100; i++) {
    const state = await caller.action({ action: "refresh" });
    if (state.remote.length === protocols.length && state.remote.every(row => row.status === "available")) {
      assert.doesNotMatch(JSON.stringify(state.remote), /private name|only-key|127\.0\.0\.1/);
      return;
    }
    await wait(40);
  }
  assert.fail("Timed out waiting for paired model inventory");
}

test("paired loopback inference keeps Pi, tool execution and session storage on the caller", { timeout: 60_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "devdesk-compute-")));
  const local = await modelServer(t, "caller");
  const remote = await modelServer(t, "provider");
  const caller = new ComputeService(join(root, "caller"), {
    models: () => local.models, projects: () => ["allowed", "private"].map(id => ({ id, name: id })),
  }, true);
  const provider = new ComputeService(join(root, "provider"), { models: () => remote.models, projects: () => [] }, true);
  t.after(async () => {
    await Promise.all([caller.close(), provider.close()]);
    await rm(root, { recursive: true, force: true });
  });
  await pair(provider, caller);
  const logs = new RequestLogs(true);
  caller.requestLogs = logs;
  provider.requestLogs = new RequestLogs(true);

  for (const model of local.models) await t.test(model.protocol, async () => {
    const cwd = join(root, "caller", model.protocol);
    const sessionDir = join(cwd, "history");
    await mkdir(cwd, { recursive: true });
    const ticket = "local-" + randomBytes(8).toString("hex");
    await writeFile(join(cwd, "ticket.txt"), ticket);
    const sessions: string[] = [];
    let file = "";
    const invoke = (prompt: string) => runAgent({
      role: "main", instructions: "Test local file reading", prompt, cwd, sessionDir, model,
      tools: ["read"], skillPaths: [], extensionPaths: [], compute: caller, projectId: "allowed",
      resumeSessionFile: file || undefined, onSessionFile: value => { file = value; },
    }, AbortSignal.timeout(12_000), (kind, _, data) => {
      if (kind === "agent.session_started") sessions.push((data as {sessionId:string}).sessionId);
    });
    const start = remote.requests.length;
    assert.equal(await invoke("read-ticket"), ticket);
    const calls = remote.requests.slice(start);
    const latest = logs.detail(logs.snapshot().entries[0].id)!;
    assert.equal(latest.response, ticket);
    assert.ok(latest.request.includes(ticket));
    assert.equal(latest.status, "completed");
    assert.doesNotMatch(JSON.stringify(latest), /only-key/);
    assert.deepEqual(provider.requestLogs!.snapshot().entries, []);
    assert.deepEqual(calls.map(row => [row.protocol, row.proof]), [[model.protocol, undefined], [model.protocol, ticket]]);
    assert.ok(!calls[0].raw.includes(ticket));
    assert.doesNotMatch(JSON.stringify(calls), /caller-only-key/);
    assert.equal(await invoke("resume-local"), ticket);
    assert.ok(sessions[0] && sessions[0] === sessions[1]);
    assert.ok(file.startsWith(sessionDir + "/"));
    const history = await readFile(file, "utf8");
    assert.ok(history.includes(ticket));
    assert.doesNotMatch(history, /only-key/);
    assert.equal(history.split("\n").filter(line => line.includes('"role":"toolResult"')).length, 1);
    assert.equal(local.requests.filter(row => row.protocol === model.protocol).length, 3);
  });

  await t.test("both devices count successful streamed responses without storing messages", () => {
    assert.equal(provider.state().usedToday, 6);
    for (const [service, direction] of [[caller, "consume"], [provider, "provide"]] as const) {
      const usage = service.state().usage;
      assert.equal(usage.length, 6);
      assert.ok(usage.every(row => row.direction === direction && row.modelId === "fixture"));
      assert.deepEqual(usage.map(row => row.status), [200, 200, 200, 200, 200, 200]);
      assert.doesNotMatch(JSON.stringify(usage), /only-key|ticket|local-[0-9a-f]{16}/);
    }
  });

  await t.test("an unapproved project cannot fail over even when the local model fails", async () => {
    const before = remote.requests.length;
    const cwd = join(root, "caller", "private");
    await mkdir(cwd, {recursive:true});
    await assert.rejects(runAgent({
      role: "main", instructions: "Private project", prompt: "must-stay-local", cwd, sessionDir: join(cwd, "history"),
      model: local.models[0], tools: ["read"], skillPaths: [], extensionPaths: [], compute: caller, projectId: "private",
    }, AbortSignal.timeout(12_000), () => {}));
    assert.ok(local.requests.some(row => row.raw.includes("must-stay-local")));
    assert.equal(remote.requests.length, before);
    assert.doesNotMatch(JSON.stringify(remote.requests), /must-stay-local/);
  });

  // Prefer the lower-priced peer, leaving the healthy local model as a
  // potential fallback. After seeing bytes, replay would duplicate work.
  await save(caller, { strategy: "cost" });
  for (const mode of ["disconnect", "abort"] as const) await t.test("stream " + mode + " releases the slot without replay", async () => {
    const model = local.models[0];
    const beforeLocal = local.requests.length;
    const beforeRemote = remote.requests.length;
    const beforeClosed = remote.closed();
    const controller = new AbortController();
    const route = caller.fetchFor("allowed", model);
    assert.ok(route);
    const response = await route(model.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + model.apiKey },
      body: JSON.stringify({ model: model.modelId, stream: true, messages: [{ role: "user", content: "partial-stream" }] }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "data: partial\n\n");
    assert.equal(provider.state().local[0].active, 1);
    const failure = assert.rejects(reader.read());
    if (mode === "disconnect") remote.interrupt();
    else controller.abort();
    await failure;
    for (let i = 0; i < 100 && (remote.closed() === beforeClosed || provider.state().local[0].active); i++) await wait(20);
    assert.equal(remote.closed(), beforeClosed + 1);
    assert.equal(provider.state().local[0].active, 0);
    assert.equal(remote.requests.length, beforeRemote + 1);
    assert.equal(local.requests.length, beforeLocal);
    assert.equal(caller.state().usage[0].status, mode === "disconnect" ? 502 : 499);
  });
});
