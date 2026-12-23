import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import type { ComputeSettings } from "@agent-devdesk/contracts";
import type { LocalResource } from "../src/compute/catalog.js";
import { ComputeService } from "../src/compute/service.js";
import { AgentFactory, tool } from "../src/engine/agents.js";
import { loadSettings } from "../src/engine/config.js";
import { Store } from "../src/engine/store.js";
import { RequestLogs } from "../src/privacy/request-logs.js";
import { tempDir, testConfig } from "./helpers.js";
import { anthropicTextResponse, anthropicToolResponse } from "./model-http.js";

function save(service: ComputeService, patch: Partial<ComputeSettings>) {
  const { revision, settings } = service.state();
  return service.action({ action: "save", revision, settings: { ...settings, ...patch } });
}

it.each([429, 503])("routes managed Pi requests through a paired provider after HTTP %i, retaining local tools and history", async status => {
  const root = await tempDir();
  const local: string[] = [], remote: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url?.split("?")[0] !== "/v1/messages") return res.writeHead(404).end();
    if (req.headers["x-api-key"] === "caller-fixture") {
      local.push(raw);
      // Bound retries if routing regresses. 429 puts the local connection into cooldown.
      res.writeHead(local.length <= 3 ? status : 400, status === 429 ? { "retry-after": "120" } : {});
      return res.end('{"error":{"message":"local unavailable"}}');
    }
    if (req.headers["x-api-key"] !== "provider-fixture") return res.writeHead(403).end();
    remote.push(raw);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(remote.length === 1 ? anthropicToolResponse("local_proof", {})
      : anthropicTextResponse(remote.length === 2 ? "proof accepted" : "history resumed"));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No address");
  const baseUrl = "http://127.0.0.1:" + address.port;
  const projectId = "managed-project";
  const model: LocalResource = {
    source: "engine", protocol: "anthropic-messages", modelId: "fixture",
    baseUrl, apiKey: "provider-fixture", id: "offer", name: "test",
  };
  const provider = new ComputeService(join(root, "provider"), { models: () => [model], projects: () => [] }, true);
  const caller = new ComputeService(join(root, "caller"), {
    models: () => [], projects: () => [{ id: projectId, name: "test" }],
  }, true);
  const logs = new RequestLogs(true);
  caller.requestLogs = logs;
  const config = { ...testConfig(root, join(root, "caller"), 4310), compute: { service: caller, projectId } };
  const store = new Store(":memory:");
  const factory = new AgentFactory(config, store);
  const session = store.createSession("Main");
  let executions = 0;
  const invoke = async (prompt: string) => {
    const actor = await factory.createActor({
      role: "main", name: "main", cwd: config.project, taskId: null, sessionId: session.id, persistConversation: true,
      tools: [tool("local_proof", "Return local proof", z.object({}), () => {
        executions++;
        return "caller-result-" + executions;
      })],
    });
    const timer = setTimeout(() => { void actor.abort(); }, 15_000);
    try {
      const text = await actor.run(prompt);
      return { text, file: actor.sdk.sessionManager.getSessionFile(), id: actor.sdk.sessionManager.getSessionId() };
    } finally {
      clearTimeout(timer);
      await actor.dispose();
    }
  };

  try {
    await loadSettings(config);
    factory.modelSettingsStore.save({
      expectedRevision: 0, protocol: "anthropic", baseUrl, modelId: model.modelId, apiKey: "caller-fixture",
    });
    await Promise.all([caller.start(), provider.start()]);
    const offering = await save(provider, { share: true, sharedIds: [model.id] });
    const accepting = await save(caller, { consume: true, projects: [{ projectId, peers: [offering.transport.id] }] });
    await caller.action({ action: "pair", address: offering.transport.addresses[0] });
    await caller.action({ action: "confirm", peerId: offering.transport.id });
    await provider.action({ action: "confirm", peerId: accepting.transport.id });
    await expect.poll(() => caller.state().remote[0]?.status, { timeout: 10_000 }).toBe("available");

    const first = await invoke("request-proof-once");
    expect(first.text).toBe("proof accepted");
    expect(remote).toHaveLength(2);
    expect(JSON.parse(remote[0]).messages).toEqual(JSON.parse(local[0]).messages);
    expect(remote[0]).not.toContain("caller-result-1");
    expect(remote[1]).toContain("caller-result-1");
    // HTTP 503 retries the identical request on the peer. HTTP 429 puts the
    // local model on cooldown, so the next tool receipt goes straight to the peer.
    function firstAttempt() {
      const [latest, previous] = logs.snapshot().entries;
      const completed = logs.detail(latest.id)!;
      if (status === 429) return completed;
      expect(previous.httpStatus).toBe(503);
      expect(completed.comparison).toMatchObject({ previousId: previous.id, request: "{}" });
      return logs.detail(previous.id)!;
    }
    const receipt = firstAttempt();
    expect(receipt.comparison?.request).toContain("caller-result-1");
    expect(receipt.comparison?.request).not.toContain("request-proof-once");
    expect(receipt.request).toContain("request-proof-once");
    expect(store.session(session.id).sdkSessionFile).toBe(first.file);
    expect(first.file).toContain(join(root, "caller") + "/");

    // A new actor for the saved session must reuse the original, not replay its tool.
    const second = await invoke("resume-proof");
    expect(second).toEqual({ ...first, text: "history resumed" });
    expect(executions).toBe(1);
    expect(remote).toHaveLength(3);
    expect(remote[2]).toContain("proof accepted");
    expect(remote[2]).toContain("resume-proof");
    const resumed = firstAttempt();
    expect(resumed.comparison?.request).toContain("resume-proof");
    expect(resumed.comparison?.request).not.toContain("caller-result-1");
    expect(remote[2].match(/request-proof-once/g)).toHaveLength(1);
    expect(remote.join("")).not.toContain("caller-fixture");
    const history = await readFile(first.file!, "utf8");
    expect(history).toContain("history resumed");
    expect(history).not.toMatch(/(caller|provider)-fixture/);
    expect(history.match(/"role":"toolResult"/g)).toHaveLength(1);
    expect(local).toHaveLength(status === 429 ? 1 : 3);
    expect(provider.state().usedToday).toBe(3);
  } finally {
    factory.modelSettingsStore.close();
    store.close();
    await Promise.all([caller.close(), provider.close()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
