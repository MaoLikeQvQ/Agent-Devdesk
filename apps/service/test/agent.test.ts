import { ProjectRuntimeManager } from "../src/agent/project-runtime.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "../src/storage/store.js";
import { runAgent } from "../src/agent/agent.js";
import { actorSession } from "../src/agent/actor-session.js";
import { resolveHarness } from "../src/agent/harness.js";
import { anthropicTextResponse } from "../tests/model-http.js";

test("Main cancellation during Pi startup settles without a request and allows the next turn", { timeout: 12_000 }, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "devdesk-main-stop-")));
  const runtime = new ProjectRuntimeManager();
  const store = new Store(join(cwd, "trial.sqlite"));
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    req.resume();
    res.setHeader("content-type", "text/event-stream");
    res.end(anthropicTextResponse("next turn"));
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await runtime.close();
    store.db.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const invoke = (prompt: string, stop?: AbortController) => runAgent({
    role: "main", cwd, ...actorSession(store, cwd, "one", "main"), instructions: "test", prompt,
    runtime: runtime.get("project"), tools: ["read"], skillPaths: [], extensionPaths: [],
    model: { protocol: "anthropic-messages", baseUrl: "http://127.0.0.1:" + address.port, modelId: "test-model", apiKey: "local" },
  }, stop?.signal ?? t.signal, kind => {
    if (kind === "agent.session_started") stop?.abort();
  });
  await assert.rejects(invoke("cancel", new AbortController()), { name: "AbortError" });
  assert.equal(requests, 0);
  assert.equal(await invoke("continue"), "next turn");
  assert.equal(requests, 1);
});

test("Main stops after a capped threshold summary and can compact again next turn", { timeout: 12_000 }, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "devdesk-main-cap-")));
  const runtime = new ProjectRuntimeManager();
  const store = new Store(join(cwd, "trial.sqlite"));
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    res.setHeader("content-type", "text/event-stream");
    if (requests.length === 1) res.end(anthropicTextResponse("first"));
    else if (requests.length === 2)
      res.end(anthropicTextResponse("saved").replace('"input_tokens":1', '"input_tokens":32000'));
    else if (requests.length <= 4) res.end(anthropicTextResponse("unfinished", "max_tokens"));
    else res.end(anthropicTextResponse("next turn"));
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await runtime.close();
    store.db.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const invoke = (prompt: string) => runAgent({
    role: "main", cwd, ...actorSession(store, cwd, "one", "main"), instructions: "test", prompt,
    runtime: runtime.get("project"), tools: ["read"], skillPaths: [], extensionPaths: [],
    model: { protocol: "anthropic-messages", baseUrl: "http://127.0.0.1:" + address.port, contextWindow: 32768, modelId: "test-model", apiKey: "local" },
  }, t.signal, () => {});
  assert.equal(await invoke("early ".repeat(500)), "first");
  assert.equal(await invoke("history ".repeat(6000)), "saved");
  await assert.rejects(invoke("continue"), /摘要达到输出上限/);
  assert.equal(requests.length, 4);
  assert.match(requests[3], /Keep the complete summary under/);
  assert.equal(await invoke("retry"), "next turn");
  assert.doesNotMatch(requests.at(-1)!, /unfinished|Keep the complete summary under/);
});

test("default Main reads only its active stage independently of optional skills", async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "devdesk-main-stage-")));
  const extensionPaths = resolveHarness({ id: "main", extensions: [] });
  const file = (stage: string) => join(extensionPaths[0], "skills", "openspec-" + stage, "SKILL.md");
  const explore = file("explore"), propose = file("propose");
  const optional = join(cwd, "openspec-propose");
  const proposalDir = join(cwd, "draft");
  await mkdir(proposalDir);
  await mkdir(optional);
  await writeFile(join(optional, "SKILL.md"), "---\nname: openspec-propose\ndescription: Optional version.\n---\nOptional body.\n");
  const requests: string[] = [];
  const reads: string[] = [];
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.stringify(JSON.parse(body).messages));
    const path = reads.shift();
    const delta = path ? { role: "assistant", tool_calls: [{ index: 0, id: "read" + requests.length, type: "function",
      function: { name: "read", arguments: JSON.stringify({ path }) } }] } : { role: "assistant", content: "ok" };
    const packet = (content: unknown, reason: string | null) => JSON.stringify({
      id: "stage", object: "chat.completion.chunk", model: "fixture",
      choices: [{ index: 0, delta: content, finish_reason: reason }],
    });
    response.setHeader("Content-Type", "text/event-stream");
    response.write("data: " + packet(delta, null) + "\n\n");
    response.end("data: " + packet({}, path ? "tool_calls" : "stop") + "\n\ndata: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    provider.closeAllConnections();
    provider.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const invoke = async (planning: boolean, skillPaths: string[]) => {
    requests.length = 0;
    let selected: string[] | undefined;
    await runAgent({
      role: "main", instructions: "test", prompt: "start", cwd, sessionDir: join(cwd, "sessions"),
      model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "" },
      tools: ["read", "write"], skillPaths, extensionPaths,
      ...(planning ? { proposalDir } : { reviewScope: () => {} }),
    }, AbortSignal.timeout(12000), (kind, _, data) => {
      if (kind === "agent.session_started") selected = (data as { skills: string[] }).skills;
    });
    return selected;
  };
  reads.push(explore, propose);
  assert.deepEqual(await invoke(false, []), []);
  assert.ok(requests[0].includes(explore));
  assert.ok(!requests[0].includes(propose));
  assert.doesNotMatch(requests[0], /# Explore ·|# Propose ·/);
  assert.match(requests[1], /# Explore ·/);
  assert.match(requests[2], /路径超出当前角色允许的目录/);
  assert.doesNotMatch(requests[2], /# Propose ·/);
  reads.push(propose);
  assert.deepEqual(await invoke(true, [optional]), ["openspec-propose"]);
  assert.ok(requests[0].includes(propose));
  assert.ok(!requests[0].includes(explore));
  assert.doesNotMatch(requests[0], /# Propose ·/);
  assert.match(requests[1], /# Propose ·/);
  assert.doesNotMatch(requests[1], /Optional body/);
});

test("Pi exposes the question tool and returns the user's answer to the active role", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "agent-devdesk-question-")));
  const db = new Store(join(cwd, "meter.sqlite"));
  let toolAdvertised = false;
  let sawAnswer = false;
  const image = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
  const imageCounts: number[] = [];
  const server = createServer(async (request, response) => {
    let input = "";
    for await (const chunk of request) input += chunk;
    const payload = JSON.parse(input);
    imageCounts.push(JSON.stringify(payload.messages).split("data:image/png;base64," + image.data).length - 1);
    toolAdvertised ||= payload.tools.some((tool: { function: { name: string } }) => tool.function.name === "ask_user");
    const answered = payload.messages.some((message: { role: string; content: unknown }) =>
      message.role === "tool" && JSON.stringify(message.content).includes("首页"),
    );
    sawAnswer ||= answered;
    const delta = answered
      ? { role: "assistant", content: "已收到答复。" }
      : { role: "assistant", tool_calls: [{ index: 0, id: "clarify", type: "function", function: { name: "ask_user", arguments: '{"question":"修改哪个页面？"}' } }] };
    const packet = (value: unknown, reason: string | null) => JSON.stringify({
      id: "local-fixture", object: "chat.completion.chunk", created: 0, model: "fixture",
      choices: [{ index: 0, delta: value, finish_reason: reason }],
    });
    response.setHeader("Content-Type", "text/event-stream");
    response.write("data: " + packet(delta, null) + "\n\n");
    response.write("data: " + packet({}, answered ? "stop" : "tool_calls") + "\n\n");
    response.write("data: " + JSON.stringify({
      id: "local-fixture", object: "chat.completion.chunk", model: "fixture", choices: [],
      usage: { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 },
    }) + "\n\n");
    response.end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const sessionDir = join(cwd, "sessions", "task", "run");
    const skillPath = join(cwd, "review-plan");
    await mkdir(skillPath);
    await writeFile(join(skillPath, "SKILL.md"), "---\nname: review-plan\ndescription: Review a proposed change.\n---\nCheck the plan.\n");
    let session: { skills?: string[]; tools?: string[]; thinkingLevel?: string } = {};
    const actual = await runAgent({
      role: "main", instructions: "需要时提问", prompt: "规划这项工作", images: [image], cwd, sessionDir, recordUsage: db.usage.record,
      model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "", pricing: { input: 2, output: 8 } },
      skillPaths: [skillPath], extensionPaths: [], tools: ["read", "bash"], thinkingLevel: "xhigh",
      askUser: async question => {
        assert.equal(question, "修改哪个页面？");
        return { text: "首页", images: [image] };
      },
    }, AbortSignal.timeout(12_000), (kind, _text, data) => {
      if (kind === "agent.session_started") session = data as typeof session;
    });
    assert.deepEqual(session.skills, ["review-plan"]);
    assert.equal(session.thinkingLevel, "xhigh");
    assert.ok(!session.tools?.includes("bash"));
    assert.equal(actual, "已收到答复。");
    assert.equal(toolAdvertised, true);
    assert.equal(sawAnswer, true);
    assert.deepEqual(imageCounts, [1, 2]);
    const usage = db.usage.summary();
    assert.equal(usage.totalTokens, 2000);
    assert.equal(usage.todayTokens, 2000);
    assert.equal(usage.unpricedTokens, 0);
    assert.ok(Math.abs((usage.estimatedUsd ?? 0) - 0.0064) < 1e-12);
    assert.ok(Math.abs((usage.todayEstimatedUsd ?? 0) - 0.0064) < 1e-12);

    // Re-importing the same transcript must not duplicate the live records.
    await db.importModelUsage(cwd, AbortSignal.timeout(2000));
    assert.deepEqual(db.usage.summary(), usage);

    const restored = new Store(join(cwd, "legacy.sqlite"));
    try {
      await restored.importModelUsage(cwd, AbortSignal.timeout(2000));
      assert.deepEqual(restored.usage.summary(), { totalTokens: 2000, todayTokens: 2000, unpricedTokens: 2000, estimatedUsd: null, todayEstimatedUsd: null });
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      assert.equal(restored.usage.summary(tomorrow).todayTokens, 0);
      assert.equal(restored.usage.summary(tomorrow).todayEstimatedUsd, null);
    } finally {
      restored.db.close();
    }
  } finally {
    db.db.close();
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("testing a model sends one request without saving settings, and the first saved connection becomes the default", async () => {
  const { createApi } = await import("../src/http/api.js");
  const { Workflow } = await import("../src/workflow/workflow.js");
  const cwd = await mkdtemp(join(tmpdir(), "agent-devdesk-model-test-"));
  const store = new Store(join(cwd, "test.sqlite"));
  const workflow = new Workflow(store, cwd);
  const api = createApi(workflow);
  let requests = 0;
  const provider = createServer(async (request, response) => {
    requests++;
    for await (const _chunk of request) { /* Drain the request body. */ }
    const packet = (delta: unknown, reason: string | null) => JSON.stringify({
      id: "test-response", object: "chat.completion.chunk", model: "fixture",
      choices: [{ index: 0, delta, finish_reason: reason }],
    });
    response.setHeader("Content-Type", "text/event-stream");
    response.write("data: " + packet({ content: "OK" }, null) + "\n\n");
    response.write("data: " + packet({}, "stop") + "\n\n");
    response.end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const address = provider.address();
    assert.ok(address && typeof address === "object");
    const model = { baseUrl: "http://127.0.0.1:" + address.port + "/v1", protocol: "openai-completions", modelId: "fixture" };
    const test = await api.inject({ method: "POST", url: "/api/settings/test-connection", payload: model });
    assert.equal(test.statusCode, 200, test.body);
    assert.equal(requests, 1);
    assert.equal(store.connections().length, 0);
    assert.equal(store.defaultConnectionId(), null);
    assert.equal(store.tasks().length, 0);

    const first = await api.inject({ method: "POST", url: "/api/settings/connections", payload: { ...model, name: "First" } });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(store.defaultConnectionId(), first.json().id);
    assert.equal(store.effectiveModel().modelId, "fixture");

    const second = await api.inject({ method: "POST", url: "/api/settings/connections", payload: { ...model, modelId: "second", name: "Second" } });
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(store.defaultConnectionId(), first.json().id);
    const assignment = await api.inject({ method: "PUT", url: "/api/settings/default-connection", payload: { connectionId: second.json().id } });
    assert.equal(assignment.statusCode, 200, assignment.body);
    assert.equal(store.effectiveModel().modelId, "second");
    assert.equal(store.model().modelId, "");
  } finally {
    await api.close();
    await workflow.close();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    store.db.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Pi reopens only the matching actor transcript and scopes project and delivery tools by role", async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "devdesk-actors-")));
  const file = join(cwd, "trial.sqlite");
  let store = new Store(file);
  const requests: { messages: string; tools: string[] }[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push({ messages: JSON.stringify(payload.messages), tools: (payload.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name) });
    const preview = requests.length === 1 || requests.length === 8;
    const delta = preview ? { role: "assistant", tool_calls: [{ index: 0, id: "preview", type: "function",
      function: { name: "request_project_preview", arguments: JSON.stringify({ action: "start" }) } }] }
      : { role: "assistant", content: "reply-" + requests.length };
    const packet = (value: unknown, reason: string | null) => JSON.stringify({
      id: "local-actor", object: "chat.completion.chunk", model: "fixture",
      choices: [{ index: 0, delta: value, finish_reason: reason }],
    });
    response.setHeader("Content-Type", "text/event-stream");
    response.write("data: " + packet(delta, null) + "\n\n");
    response.write("data: " + packet({}, preview ? "tool_calls" : "stop") + "\n\n");
    response.end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    store.db.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const actions: string[] = [];
  const runtime = new ProjectRuntimeManager();
  const sessions: { actorId: string; sessionId: string; reused: boolean }[] = [];
  t.after(() => runtime.close());
  const invoke = (role: "main" | "taskLead" | "worker", owner: string, actor: string, prompt: string, instructions = "test",
    signal = AbortSignal.timeout(12000)) => runAgent({
    role, cwd, ...actorSession(store, cwd, owner, actor), instructions, prompt, runtime: runtime.get("project"),
    model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "" },
    tools: ["read", "bash", "write"], skillPaths: [], extensionPaths: [],
    writePaths: role === "worker" ? [] : undefined, workerScope: () => ({ title: "scope" }),
    reviewScope: role === "taskLead" ? undefined : () => {}, askUser: async () => "ok",
    requestProjectPreview: action => actions.push(prompt + "-" + action), delegateWorkers: async () => [],
    leadTools: { readScope: async () => ({}), runDelivery: async () => ({}), submitDelivery: async () => ({}) },
  }, signal, (kind, _, data) => {
    if (kind === "agent.session_started") sessions.push(data as typeof sessions[number]);
  });
  await invoke("main", "one", "main", "first-marker");
  assert.deepEqual(actions, ["first-marker-start"]);
  await runtime.unload("project");
  store.db.close();
  store = new Store(file);
  const previous = new AbortController();
  await invoke("main", "one", "main", "second-marker", "test", previous.signal);
  previous.abort();
  assert.equal(sessions[1].sessionId, sessions[0].sessionId);
  assert.notEqual(sessions[1].actorId, sessions[0].actorId);
  assert.equal(requests[2].messages.split("first-marker").length, 2);
  assert.match(requests[2].messages, /reply-2/);
  assert.deepEqual(actions, ["first-marker-start"]);
  await invoke("main", "two", "main", "unrelated");
  assert.doesNotMatch(requests[3].messages, /first-marker|second-marker/);
  assert.ok(!requests[3].tools.includes("run_delivery"));
  await invoke("taskLead", "task", "lead-1-1", "old-goal-marker");
  for (const name of ["read_scope", "delegate_worker", "run_delivery", "submit_delivery"]) assert.ok(requests[4].tools.includes(name));
  await invoke("taskLead", "task", "lead-2-1", "new-goal");
  assert.doesNotMatch(requests[5].messages, /old-goal-marker/);
  await invoke("worker", "task", "run", "review");
  assert.deepEqual(requests[6].tools.sort(), ["read", "read_scope", "submit_work_item_result"]);
  await invoke("main", "one", "main", "third-marker");
  assert.equal(sessions[6].reused, true);
  assert.equal(sessions[6].actorId, sessions[1].actorId);
  assert.deepEqual(actions, ["first-marker-start", "third-marker-start"]);
  await invoke("main", "one", "main", "fourth-marker", "changed");
  assert.equal(sessions[7].reused, false);
  assert.notEqual(sessions[7].actorId, sessions[6].actorId);
  assert.equal(sessions[7].sessionId, sessions[6].sessionId);
  assert.match(requests.at(-1)!.messages, /third-marker/);
  await invoke("taskLead", "task", "lead-2-1", "continue");
  assert.equal(sessions[8].actorId, sessions[4].actorId);
  assert.equal(sessions[8].reused, true);
  assert.doesNotMatch(requests.at(-1)!.messages, /old-goal-marker/);
});

test("Pi runs writable Worker commands in the task checkout by default", { skip: process.platform === "win32" }, async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "devdesk-shell-pi-")));
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push(JSON.stringify(payload.messages));
    const command = requests.length === 1;
    const delta = command ? { role: "assistant", tool_calls: [{ index: 0, id: "test", type: "function",
      function: { name: "bash", arguments: JSON.stringify({ command: "printf persisted > result.txt && pwd" }) } }] }
      : { role: "assistant", content: "checked" };
    const packet = (value: unknown, reason: string | null) => JSON.stringify({
      id: "worker", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: value, finish_reason: reason }],
    });
    response.setHeader("Content-Type", "text/event-stream");
    response.write("data: " + packet(delta, null) + "\n\n");
    response.write("data: " + packet({}, command ? "tool_calls" : "stop") + "\n\n");
    response.end("data: [DONE]\n\n");
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await runAgent({
    role: "worker", cwd, instructions: "check", prompt: "start", sessionDir: join(cwd, "sessions"),
    model: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + address.port + "/v1", modelId: "fixture", apiKey: "" },
    tools: ["bash"], skillPaths: [], extensionPaths: [], writePaths: ["result.txt"],
  }, AbortSignal.timeout(15000), () => {});
  const messages = JSON.parse(requests[1]) as { role: string; content: string }[];
  const tool = messages.find(message => message.role === "tool");
  assert.ok(tool);
  assert.deepEqual(JSON.parse(tool.content), { code: 0, output: cwd + "\n" });
  assert.equal(await readFile(join(cwd, "result.txt"), "utf8"), "persisted");
});
