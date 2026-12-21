import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Type } from "typebox";
import { runAgent, type AgentInput } from "../src/agent/agent.js";

const disconnect = "stream error: stream disconnected before completion: stream closed before response.completed";
const event = (type: string, data: object) =>
  "event: " + type + "\ndata: " + JSON.stringify({ type, output_index: 0, ...data }) + "\n\n";
const failed = (message = disconnect) => event("response.failed", {
  response: { status: "failed", error: { code: "stream_error", message } },
});
const tool = { type: "function_call", id: "fc_1", call_id: "call_1", name: "count_once", arguments: "{}" };
const text = { type: "message", id: "msg_1", role: "assistant", content: [] };
const draft = event("response.output_item.added", { item: text }) +
  event("response.output_text.delta", { content_index: 0, delta: "unfinished draft" });

function complete(item: object) {
  return event("response.output_item.done", { item }) + event("response.completed", {
    response: { id: "resp_1", model: "fixture", status: "completed", output: [item] },
  });
}

async function fixture(t: TestContext, replies: string[]) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "devdesk-responses-")));
  const requests: { role?: string; type?: string; output?: string }[][] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body).input);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(replies.shift() ?? failed("unexpected request"));
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  let edits = 0;
  const input: AgentInput = {
    cwd, role: "taskLead", instructions: "Test", sessionDir: join(cwd, "sessions"), prompt: "do the work",
    model: { protocol: "openai-responses", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "" },
    skillPaths: [], extensionPaths: [], tools: [],
    extraTools: [{
      name: "count_once", label: "Edit", description: "Edit once", parameters: Type.Object({}),
      async execute() {
        edits++;
        return { content: [{ type: "text", text: "edit receipt" }], details: {} };
      },
    }],
  };
  const events: { kind: string; text: string; data: unknown }[] = [];
  const controller = new AbortController();
  const run = (onRetry?: () => void) => runAgent(input, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    (kind, text, data) => {
      events.push({ kind, text, data });
      if (kind === "agent.retry_scheduled") onRetry?.();
    });
  return { run, controller, events, requests, input, get edits() { return edits; } };
}

test("TaskLead retries only the interrupted Responses request and drops its draft after a tool receipt", async t => {
  const f = await fixture(t, [
    complete(tool), draft + failed(),
    complete({ ...text, content: [{ type: "output_text", text: "final answer", annotations: [] }] }),
  ]);
  assert.equal(await f.run(), "final answer");
  assert.equal(f.edits, 1);
  assert.equal(f.requests.length, 3);
  const retry = f.requests[2];
  assert.equal(retry.filter(m => m.role === "user").length, 1);
  assert.deepEqual(retry.filter(m => m.type === "function_call_output").map(m => m.output), ["edit receipt"]);
  assert.doesNotMatch(JSON.stringify(retry), /unfinished draft|stream disconnected/);
  assert.deepEqual(f.events.filter(e => e.kind === "agent.message_completed").map(e => e.text), ["final answer"]);
  assert.deepEqual(f.events.filter(e => e.kind === "agent.retry_scheduled").map(e => e.data),
    [{ attempt: 1, maxAttempts: 3, delayMs: 2000, discardDraft: true }]);
});

test("cancelling during the Responses backoff does not send a second request", async t => {
  const f = await fixture(t, [event("error", { code: "stream_error", message: disconnect })]);
  f.input.role = "worker";
  f.input.writePaths = [];
  await assert.rejects(f.run(() => setImmediate(() => f.controller.abort())), { name: "AbortError" });
  assert.equal(f.requests.length, 1);
  assert.equal(f.events.filter(e => e.kind === "agent.retry_scheduled").length, 1);
});

test("a Responses disconnect with a pending tool call never dispatches or retries the call", async t => {
  const f = await fixture(t, [event("response.output_item.added", { item: { ...tool, arguments: "" } }) + failed()]);
  await assert.rejects(f.run(), /生成工具调用时连接中断/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.edits, 0);
});

test("provider policy errors and compute routes stay outside Responses recovery", async t => {
  const denied = await fixture(t, [failed("insufficient_quota")]);
  await assert.rejects(denied.run(), /insufficient_quota/);
  assert.equal(denied.requests.length, 1);
  const routed = await fixture(t, [failed()]);
  routed.input.compute = { canUse: () => true, fetchFor: () => fetch } as unknown as AgentInput["compute"];
  routed.input.projectId = "allowed";
  await assert.rejects(routed.run(), /stream disconnected/);
  assert.equal(routed.requests.length, 1);
  assert.equal(routed.events.some(event => event.kind === "agent.retry_scheduled"), false);
});
