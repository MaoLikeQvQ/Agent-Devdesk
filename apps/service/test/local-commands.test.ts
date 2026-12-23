import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { LocalCommandDetail } from "@agent-devdesk/contracts/engine/trace.js";
import type { MainLive } from "@agent-devdesk/contracts";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

test("Main can inspect a private command locally without sending it back to the model or public history", {
  skip: process.platform === "win32",
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "local-command-")));
  const repo = join(root, "project"), data = join(root, "data");
  mkdirSync(repo);
  mkdirSync(data);
  writeFileSync(join(repo, "fixture.txt"), "API_TOKEN=only-in-local-output\n");
  const command = "printf 'before failure\\n'; cat fixture.txt >&2; echo API_KEY=only-in-local-args; exit 7";
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const first = bodies.length === 0;
    bodies.push(raw);
    const packet = (delta: object, finish_reason: string | null = null) => "data: " + JSON.stringify({
      id: "check", model: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    response.setHeader("content-type", "text/event-stream");
    response.write(packet({ role: "assistant", content: first ? "我会先运行检查。" : "退出码为 7。" }));
    if (first) response.write(packet({ tool_calls: [{ index: 0, id: "call_check", type: "function",
      function: { name: "session_check", arguments: JSON.stringify({ command }) } }] }));
    response.end(packet({}, first ? "tool_calls" : "stop") + "data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  const db = join(data, "test.sqlite");
  const store = new Store(db);
  const flow = new Workflow(store, data);
  const app = createApi(flow, "desktop-test");
  const events: MainLive[] = [];
  flow.discussions.emit = event => events.push(event);
  t.after(async () => {
    await app.close();
    await flow.close();
    store.db.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  store.setModel({ protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1",
    modelId: "fixture", apiKey: "dummy-transport-key" });
  const project = store.saveProject({ id: randomUUID(), path: repo, name: "Demo", branch: "main" });
  const id = store.ensureMain(project.id).id;
  const url = "/api/sessions/" + id;
  const headers = { authorization: "Bearer desktop-test" };
  const post = (path: string, payload: object) => app.inject({ method: "POST", url: url + path, headers, payload });
  assert.equal((await post("/edits", { action: "mode", mode: "full" })).statusCode, 200);
  assert.equal((await post("/messages", { text: "运行检查" })).statusCode, 200);
  const timeout = AbortSignal.timeout(30_000);
  while (flow.discussions.busySessionIds().includes(id)) await sleep(20, undefined, { signal: timeout });
  const detail = flow.discussions.detail(id);
  assert.equal(detail.error, undefined);
  const message = detail.messages.at(-1)!;
  assert.equal(message.text, "退出码为 7。");
  const trace = message.activity?.trace?.[0];
  assert.ok(trace?.kind === "tool" && trace.hasLocalCommand);
  assert.equal(trace.status, "failed");
  assert.equal(trace.exitCode, 7);
  assert.equal(message.activity?.progressText, "我会先运行检查。");
  assert.equal(trace.textOffset, message.activity.progressText.length);
  assert.deepEqual(events.filter(event => event.trace).map(event => [
    event.trace?.id, event.trace?.status, event.offset, event.trace?.textOffset,
  ]), [
    [trace.id, "running", trace.textOffset, trace.textOffset],
    [trace.id, "failed", trace.textOffset, trace.textOffset],
  ]);
  assert.ok(events.findIndex(event => event.trace?.status === "failed") < events.findIndex(event => event.delta?.includes("退出码")));
  assert.equal(flow.discussions.edits.state(id).runs[0].checks[0].traceId, trace.id);
  assert.doesNotMatch(flow.discussions.edits.prompt(id), /only-in-local-|traceId/);
  const path = url + "/commands/" + trace.id;
  const local = await app.inject({ url: path, headers });
  assert.equal(local.statusCode, 200);
  assert.match(String(local.headers["cache-control"]), /no-store/);
  const record = local.json<LocalCommandDetail>();
  assert.equal(record.command, command);
  assert.match(record.output, /before failure/);
  assert.match(record.output, /only-in-local-output/);
  assert.match(record.output, /only-in-local-args/);
  assert.equal(record.exitCode, 7);
  const other = store.createSession(project.id);
  assert.equal((await app.inject({ url: path.replace(id, other.id), headers })).statusCode, 404);
  assert.equal((await app.inject(path)).statusCode, 401);
  assert.equal((await app.inject({ url: path, headers, remoteAddress: "192.0.2.1" })).statusCode, 403);
  assert.equal((await app.inject({ url: path, headers: { ...headers, origin: "https://foreign.example" } })).statusCode, 403);
  const reopened = new Store(db);
  try { assert.deepEqual(reopened.localCommands.read(id, trace.id), record); }
  finally { reopened.db.close(); }
  assert.equal(bodies.length, 2);
  assert.doesNotMatch(JSON.stringify([detail, flow.discussions.edits.state(id), bodies, events]), /only-in-local-|dummy-transport-key/);
  const sent = JSON.parse(bodies[1]).messages;
  assert.match(JSON.stringify(sent), /已隐藏/);
  assert.doesNotThrow(() => JSON.parse(sent.find((row: { tool_calls?: unknown }) => row.tool_calls).tool_calls[0].function.arguments));
});
