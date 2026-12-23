import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelProtocol, PrivacyPreview } from "@agent-devdesk/contracts";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { anthropicTextResponse } from "../tests/model-http.js";

function reply(protocol: ModelProtocol, text: string) {
  if (protocol === "anthropic-messages") return anthropicTextResponse(text);
  if (protocol === "openai-completions") {
    const chunk = (delta: object, reason: string | null) => "data: " + JSON.stringify({
      id: "fixture", object: "chat.completion.chunk", model: "fixture",
      choices: [{ index: 0, delta, finish_reason: reason }],
    }) + "\n\n";
    return chunk({ role: "assistant", content: text }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
  }
  const event = (type: string, data: object) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n";
  const item = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text, annotations: [] }], status: "completed" };
  return event("response.output_item.added", { output_index: 0, item: { ...item, content: [] } }) +
    event("response.output_text.delta", { output_index: 0, content_index: 0, delta: text }) +
    event("response.output_item.done", { output_index: 0, item }) +
    event("response.completed", { response: {
      id: "resp_1", model: "fixture", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
    } });
}

test("protected text uses only the confirmed copy across three protocols and never writes chat history", async t => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-"));
  const store = new Store(join(dir, "data.sqlite"));
  const flow = new Workflow(store, dir);
  const app = createApi(flow);
  const sessionId = store.createSession(null).id;
  const scope = { projectId: null, sessionId };
  const post = (action: string, data: object) => app.inject({
    method: "POST", url: "/api/privacy/" + action, payload: { scope, ...data },
  });
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(raw);
    const alias = raw.match(/\[\[PERSON_\w+\]\]/)?.[0] ?? "unavailable";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(reply(store.model().protocol, "联系人：" + alias));
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    await flow.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const preview = () => post("preview", { text: "联系人：陈小星\nAPI_TOKEN=synthetic-secret-33992", source: "chat" });
  assert.equal((await preview()).json().action, "mask");
  assert.equal((await preview()).json().target, undefined);
  const bilingual = (await post("preview", {
    source: "chat", text: "📎张晓岚请联系 Alice Walker，再请张晓岚签字。",
  })).json<PrivacyPreview>();
  assert.equal(bilingual.action, "mask");
  assert.equal(bilingual.counts.PERSON, 3);
  assert.doesNotMatch(bilingual.safeText!, /张晓岚|Alice Walker/);
  assert.equal(requests.length, 0);
  const other = { ...scope, sessionId: store.createSession(null).id };
  for (const protocol of ["anthropic-messages", "openai-completions", "openai-responses"] as const) {
    store.setModel({ protocol, baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "local-example-auth" });
    const decision = (await preview()).json<PrivacyPreview>();
    assert.ok(decision.safeText && decision.decisionId && decision.target);
    const ticket = { decisionId: decision.decisionId };
    assert.ok((await post("analyze", { ...ticket, scope: other })).statusCode >= 400);
    assert.ok((await post("analyze", { ...ticket, text: "extra" })).statusCode >= 400);
    const result = await post("analyze", ticket);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().canRestore, true);
    assert.ok(!result.body.includes("陈小星"));
    assert.equal((await post("restore", ticket)).json().text, "联系人：陈小星");
    assert.ok((await post("restore", ticket)).statusCode >= 400);
    assert.ok((await post("analyze", ticket)).statusCode >= 400);
    const raw = requests.at(-1)!;
    assert.ok(raw.includes(JSON.stringify(decision.safeText).slice(1, -1)));
    assert.doesNotMatch(raw, /陈小星|synthetic-secret|local-example-auth|"tools":/);
  }
  assert.ok(store.usage.summary().totalTokens > 0);
  const alt = await app.inject({ method: "POST", url: "/api/settings/connections", payload: {
    name: "local", protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1",
    modelId: "session-override",
  } });
  assert.equal(alt.statusCode, 200);
  store.setSessionPreferences(sessionId, { connectionId: alt.json().id });
  assert.match((await preview()).json().target, /session-override/);
  store.setSessionPreferences(sessionId, {});
  const canceled = (await preview()).json();
  await post("cancel", { decisionId: canceled.decisionId });
  assert.ok((await post("analyze", { decisionId: canceled.decisionId })).statusCode >= 400);
  const ticket = (await preview()).json();
  store.setModel({ ...store.model(), modelId: "replaced" });
  assert.ok((await post("analyze", { decisionId: ticket.decisionId })).statusCode >= 400);
  const blocked = await post("preview", { source: "chat", text: "-----BEGIN PRIVATE KEY-----\na" });
  assert.equal(blocked.json().action, "block");
  assert.equal(blocked.json().safeText, undefined);
  assert.equal(requests.length, 3);
  assert.equal(store.mainDetail(sessionId).messages.length, 0);
});
