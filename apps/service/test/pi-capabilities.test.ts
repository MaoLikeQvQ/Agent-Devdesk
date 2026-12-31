import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import type { PiScope, PiServer, PiSnapshot } from "@agent-devdesk/contracts";
import type { Message } from "@agent-devdesk/contracts/engine/contracts.js";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createModelRuntime } from "../src/agent/model-runtime.js";
import { actorSession } from "../src/agent/actor-session.js";
import { runAgent } from "../src/agent/agent.js";
import { ProjectRuntimeManager } from "../src/agent/project-runtime.js";
import { closePiSession } from "../src/pi/session.js";
import { codeModeTool } from "../src/pi/code-mode.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { anthropicTextResponse, anthropicToolResponse } from "../tests/model-http.js";

const headers = { origin: "tauri://localhost", authorization: "Bearer pi-test" };
const finish = "受控测试已结束";
async function setup(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-pi-")));
  const data = join(dir, "data");
  mkdirSync(data);
  const seen: { max_tokens: number; tools: { name: string }[]; messages: unknown[]; system: unknown }[] = [];
  const responses: string[] = [];
  const model = createServer(async (request, response) => {
    let raw = "";
    for await (const part of request) raw += part;
    const body = JSON.parse(raw);
    const warm = body.model === "claude-opus-4-6";
    if (body.tools || warm) seen.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (warm) return response.end(anthropicTextResponse("ok").replace('"input_tokens":1', '"input_tokens":180000'));
    response.end(body.tools ? responses.shift() ?? anthropicTextResponse(finish) : anthropicTextResponse("自动命名"));
  }).listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert(address && typeof address !== "string");
  const store = new Store(join(data, "data.sqlite"));
  const workflow = new Workflow(store, data);
  const app = createApi(workflow, "pi-test");
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    model.closeAllConnections();
    model.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function call(url: string, payload: object = {}, method: "POST" | "PUT" = "POST") {
    return app.inject({ method, url, headers, payload, remoteAddress: "127.0.0.1" });
  }
  async function request<T>(url: string, payload: object = {}, method: "POST" | "PUT" = "POST") {
    const result = await call(url, payload, method);
    assert(result.statusCode < 300, url + " " + result.statusCode + " " + result.body.slice(0, 400));
    return result.json<T>();
  }
  const baseUrl = "http://127.0.0.1:" + address.port;
  const connection = await request<{ id: string }>("/api/settings/connections", {
    name: "本机模拟", protocol: "anthropic-messages", modelId: "test-model", apiKey: "fixture-key-local",
    baseUrl, contextWindow: 64000,
  });
  const folder = join(dir, "folder");
  mkdirSync(folder);
  const project = await request<{ id: string }>("/api/projects", { path: folder });
  const scope: PiScope = { projectId: project.id, sessionId: store.ensureMain(project.id).id };
  const state = (scope: PiScope) => request<PiSnapshot>("/api/pi/state", { scope });
  const tools = () => seen.at(-1)?.tools.map(tool => tool.name) ?? [];
  const chat = (scope: PiScope, text: string) =>
    call("/api/sessions/" + scope.sessionId + "/messages", { text }).then(async result => {
      assert.equal(result.statusCode, 200, result.body.slice(0, 500));
      const timeout = AbortSignal.timeout(30_000);
      while (workflow.discussions.busySessionIds().includes(scope.sessionId))
        await delay(25, undefined, { signal: timeout });
      assert.equal(store.mainDetail(scope.sessionId).messages.at(-1)?.text, finish);
    });
  const log = join(dir, "calls");
  const server: PiServer = {
    name: "fixture", roles: ["main"], exposure: "deferred", resources: false, tools: [],
    transport: { type: "stdio", command: process.execPath, args: [join(import.meta.dirname, "fixtures/pi-mcp.mjs"), log] },
  };
  const configure = (scope: PiScope, revision: number, server: PiServer) =>
    request<PiSnapshot>("/api/pi/mcp", { scope, revision, confirmed: true, server }, "PUT");
  async function attach(scope: PiScope, exposure: "deferred" | "direct" = "deferred") {
    const first = await configure(scope, (await state(scope)).revision, { ...server, exposure });
    const { snapshot } = await request<{ snapshot: PiSnapshot }>("/api/pi/mcp", {
      scope, revision: first.revision, name: server.name, action: "connect",
    });
    assert.equal(snapshot.servers[0].catalog.length, 2);
    assert.equal(snapshot.servers[0].resourceCount, 1);
    assert.equal(snapshot.servers[0].templateCount, 1);
    return configure(scope, snapshot.revision, { ...server, exposure, resources: true, tools: ["lookup"] });
  }
  return { seen, responses, app, dir, baseUrl, connection, store, workflow, scope, server, log, tools, request, call, state, chat, attach, configure };
}

test("workspace and Git Main retain their own generated GIF in the saved reply", async t => {
  const { app, request, dir, connection, responses, workflow, scope, store, chat } = await setup(t);
  const media = workflow.capabilities!.media;
  async function prepare(target: PiScope) {
    const frames = [];
    for (const background of ["red", "blue"]) {
      const png = await sharp({ create: { width: 12, height: 10, channels: 4, background } }).png().toBuffer();
      const file = await media.upload(target, "frame.png", png.toString("base64"));
      frames.push({ assetId: file.id, durationMs: 100 });
    }
    responses.push(anthropicToolResponse("generate_gif", { frames, loop: 0 }));
  }
  await prepare(scope);
  await chat(scope, "合成动图");
  const saved = store.mainDetail(scope.sessionId).messages.at(-1)?.activity?.trace?.at(-1);
  const ordinaryId = media.session(scope).jobs[0]?.asset?.id;
  assert.ok(ordinaryId && saved?.kind === "tool");
  assert.equal(saved.mediaAssetId, ordinaryId);

  const path = join(dir, "git");
  execFileSync("git", ["init", "--quiet", "-b", "main", path]);
  const project = await request<{ id: string }>("/api/projects", { path });
  const engine = await request<{ id: string; runtimeId: string }>("/api/projects/" + project.id + "/engine");
  await request("/api/v2/models/from-workspace", { connectionId: connection.id, expectedRevision: 0 });
  const base = "/api/v2/projects/" + engine.id;
  const session = await request<{ id: string }>(base + "/sessions", { name: "动图" });
  const live = { projectId: engine.id, runtimeId: engine.runtimeId, sessionId: session.id };
  await prepare(live);
  const url = base + "/sessions/" + session.id + "/messages";
  await request(url, { content: "合成动图" });
  const signal = AbortSignal.timeout(30_000);
  while ((await app.inject({ url: base + "/snapshot", headers })).json().busySessionIds.includes(session.id))
    await delay(50, undefined, { signal });
  const id = media.session(live).jobs[0]?.asset?.id;
  assert.ok(id && id !== ordinaryId);
  const history = (await app.inject({ url, headers })).json<Message[]>();
  const trace = history.at(-1)?.replyActivity?.events.find(e => e.kind === "tool_end")?.trace;
  assert.ok(trace?.kind === "tool");
  assert.equal(trace.mediaAssetId, id);
});

test("workspace + ungrouped sessions use the effective tools and discard grants on settings changes", async t => {
  const { request, state, chat, tools, scope, responses, seen, call, workflow } = await setup(t);
  const loose: PiScope = { projectId: null, sessionId: (await request<{ id: string }>("/api/sessions")).id };
  const initial = await state(scope);
  assert.equal(initial.controls.cacheWarming, "off");
  assert.equal(initial.capturedAt, undefined);
  responses.push(anthropicToolResponse("codemode", { code: 'text([1,2,3].reduce((a,x)=>a+x,0));text(typeof process);text(typeof fetch)' }));
  await chat(loose, "本地演算");
  for (const name of ["browser", "web_fetch", "codemode", "media_catalog", "generate_image", "edit_image", "generate_gif"])
    assert(tools().includes(name), name);
  assert(!tools().some(name => ["read", "bash", "web_search", "tool_search"].includes(name)));
  assert.match(JSON.stringify(seen.at(-1)?.messages), /6\\nundefined\\nundefined/);
  const config = await request<PiSnapshot>("/api/pi/controls", {
    scope, revision: initial.revision, controls: { ...initial.controls, codeRoles: [], media: false },
  }, "PUT");
  assert.equal(config.revision, 1);
  assert.equal((await call("/api/pi/controls", { scope, revision: 0, controls: initial.controls }, "PUT")).statusCode, 409);
  assert((await call("/api/pi/state", { scope: { ...scope, sessionId: loose.sessionId } })).statusCode >= 400);
  await chat(scope, "检查权限");
  assert(tools().includes("read") && tools().includes("web_fetch"));
  assert(!tools().some(name => ["codemode", "generate_image"].includes(name)));
  assert((await state(scope)).tools.some(row => row.name === "codemode" && row.state === "blocked"));
  await request("/api/web-access/settings", { mode: "always", provider: "tavily", apiKey: "local-test-search-secret", revision: 0 }, "PUT");
  await chat(scope, "再次检查");
  assert(tools().includes("web_search"));
  assert.match(JSON.stringify(seen.at(-1)?.system), /优先联网/);
  assert(!JSON.stringify(seen).includes("local-test-search-secret"));
  workflow.capabilities!.web.save({ mode: "off", provider: "none", revision: 1 });
  await chat(scope, "关闭网络后");
  assert(!tools().some(name => ["browser", "web_fetch", "web_search"].includes(name)));
  assert((await state(loose)).controls.codeRoles.includes("main"));
});

test("real Pi SDK discovers only approved MCP tools in Chinese, guards nested calls, resources and revocation", async t => {
  const { scope, chat, seen, responses, tools, state, request, attach, log, workflow } = await setup(t);
  const granted = await attach(scope);
  const name = "mcp__fixture__lookup";
  const nested = 'text(await tools.mcp__fixture__lookup({key:"nested"})); try { await tools.mcp__fixture__write_record({}) } catch { text("no-write") } try { await tools.bash({}) } catch { text("no-shell") }';
  const sequence = [
    anthropicToolResponse("tool_search", { query: "查询本地对象" }),
    anthropicToolResponse(name, { key: "direct" }),
    anthropicToolResponse("codemode", { code: nested }),
  ];
  responses.push(...sequence.map((text, i) => text.replaceAll("toolu_fixture", "toolu_" + i)));
  await chat(scope, "查找允许使用的工具并汇总");
  const declared = seen.map(body => body.tools.map(tool => tool.name));
  assert(declared[0].includes("tool_search") && !declared[0].includes(name), JSON.stringify(declared[0]));
  assert(declared[1].includes(name), JSON.stringify(seen[1].messages).slice(-700));
  assert(!declared.some(names => names.includes("mcp__fixture__write_record")));
  const messages = JSON.stringify(seen.at(-1)?.messages);
  assert.match(messages, /fixture-value-direct/);
  assert.match(messages, /fixture-value-nested/);
  assert.match(messages, /no-write\\nno-shell/);
  const after = await state(scope);
  assert.equal(after.tools.find(row => row.name === name)?.version, "2.0");
  assert.equal(after.total.count, 2);
  assert.equal(after.total.unpriced, 2);
  assert(!readFileSync(log, "utf8").includes("call write_record"));
  const service = workflow.capabilities!;
  const worker = service.prepare(scope, "worker");
  assert(!worker.names.some(name => name.startsWith("mcp__")));
  worker.close();
  const details = service.prepare(scope, "main");
  const read = details.tools.find(tool => tool.name === "mcp__fixture__read_resource")!;
  const output = await read.execute("resource", { uri: "fixture://entry/{id}", values: { id: "a b" } }, undefined, undefined, {} as never);
  assert.match(JSON.stringify(output), /fixture-resource-fixture:\/\/entry\/a%20b/);
  await assert.rejects(async () => read.execute("external", { uri: "file:///etc/example" }, undefined, undefined, {} as never));
  details.close();
  await request("/api/pi/mcp", { scope, revision: granted.revision, name: "fixture", action: "disconnect" });
  await chat(scope, "请再核对本轮可用工具");
  assert(!tools().some(name => name.startsWith("mcp__") || name === "tool_search"));
  await service.mcp.settled();
  for (const match of readFileSync(log, "utf8").matchAll(/^start (\d+)$/gm))
    assert.throws(() => process.kill(Number(match[1]), 0), { code: "ESRCH" });
});

test("QuickJS cannot inherit a direct MCP writer or read outside the workspace", async t => {
  const { scope, attach, configure, server, chat, log, seen, responses, dir } = await setup(t);
  const config = await attach(scope, "direct");
  await configure(scope, config.revision, { ...server, exposure: "direct", tools: ["lookup", "write_record"] });
  writeFileSync(join(dir, "outside.txt"), "fixture-sensitive-outside");
  writeFileSync(join(dir, "folder", "public.txt"), "fixture-allowed-inside");
  const code = [
    'text(await tools.read({path:"public.txt"}))',
    'try { text(await tools.read({path:"../outside.txt"})) } catch { text("path-denied") }',
    'try { await tools.mcp__fixture__write_record({}) } catch { text("writer-denied") }',
    'text(await tools.mcp__fixture__lookup({key:"allowed"}))',
  ].join("; ");
  responses.push(anthropicToolResponse("codemode", { code }));
  await chat(scope, "仅使用沙箱处理项目资料");
  assert(seen[0].tools.some(tool => tool.name === "mcp__fixture__write_record"));
  const content = JSON.stringify(seen.at(-1)?.messages);
  assert.match(content, /fixture-allowed-inside/);
  assert.doesNotMatch(content, /fixture-sensitive-outside/);
  assert.match(content, /fixture-allowed-inside\\npath-denied\\nwriter-denied\\n/);
  assert.match(content, /fixture-value-allowed/);
  assert(!readFileSync(log, "utf8").includes("call write_record"));
});

test("Git project uses its own policy and direct MCP grants and drops them after switching network off", async t => {
  const { app, request, call, state, dir, connection, seen, responses, tools, attach, scope: ordinary } = await setup(t);
  const path = join(dir, "git");
  execFileSync("git", ["init", "--quiet", "-b", "main", path]);
  const root = await request<{ id: string }>("/api/projects", { path });
  const engine = await request<{ id: string; runtimeId: string }>("/api/projects/" + root.id + "/engine");
  await request("/api/v2/models/from-workspace", { connectionId: connection.id, expectedRevision: 0 });
  const base = "/api/v2/projects/" + engine.id;
  const session = await request<{ id: string }>(base + "/sessions", { name: "接入回归" });
  const scope = { projectId: engine.id, runtimeId: engine.runtimeId, sessionId: session.id };
  await attach(scope, "direct");
  assert.equal((await state(ordinary)).servers.length, 0);
  assert((await call("/api/pi/state", { scope: { ...scope, runtimeId: "R_stale" } })).statusCode >= 400);
  const chat = async (content: string) => {
    const response = await call(base + "/sessions/" + session.id + "/messages", { content });
    assert.equal(response.statusCode, 202, response.body.slice(0, 500));
    const timeout = AbortSignal.timeout(30_000);
    while ((await app.inject({ url: base + "/snapshot", headers })).json().busySessionIds.includes(session.id))
      await delay(50, undefined, { signal: timeout });
  };
  responses.push(anthropicToolResponse("mcp__fixture__lookup", { key: "engine" }));
  await chat("核对当前工具");
  assert(tools().includes("mcp__fixture__lookup") && !tools().includes("tool_search"));
  assert(tools().includes("codemode") && !tools().includes("bash"));
  assert.match(JSON.stringify(seen.at(-1)?.messages), /fixture-value-engine/);
  await request("/api/web-access/settings", { revision: 0, mode: "off", provider: "none" }, "PUT");
  await chat("切换后检查");
  assert(!tools().some(name => name.startsWith("mcp__") || name === "browser" || name === "web_fetch"));
  await request(base + "/stop", { confirmed: true });
});

test("archive releases MCP and restoring a session creates a fresh authorized actor", async t => {
  const { scope, chat, log, seen, responses, request, attach, workflow } = await setup(t);
  await attach(scope, "direct");
  const use = async (key: string) => {
    responses.push(anthropicToolResponse("mcp__fixture__lookup", { key }).replaceAll("toolu_fixture", "toolu_" + key));
    await chat(scope, key);
    assert(JSON.stringify(seen.at(-1)?.messages).includes("fixture-value-" + key));
  };
  await use("before");
  const archive = (archived: boolean) => request("/api/sessions/" + scope.sessionId + "/archive", { archived }, "PUT");
  await archive(true);
  await workflow.capabilities!.mcp.settled();
  for (const match of readFileSync(log, "utf8").matchAll(/^start (\d+)$/gm))
    assert.throws(() => process.kill(Number(match[1]), 0), { code: "ESRCH" });
  await archive(false);
  await use("restored");
  assert.equal([...readFileSync(log, "utf8").matchAll(/^call /gm)].length, 2);
});

test("revoking a grant aborts a running MCP call and rejects replays without spawning", async t => {
  const { scope, log, workflow, attach } = await setup(t);
  await attach(scope, "direct");
  const service = workflow.capabilities!;
  const plan = service.prepare(scope, "main");
  service.open(plan);
  const tool = plan.tools.find(tool => tool.name === "mcp__fixture__lookup")!;
  const run = async () => tool.execute("paused", { key: "wait" }, undefined, undefined, {} as never);
  const pending = assert.rejects(run(), { name: "AbortError" });
  const timeout = AbortSignal.timeout(10_000);
  while (!readFileSync(log, "utf8").includes("call lookup")) await delay(20, undefined, { signal: timeout });
  service.refresh(plan.project);
  await pending;
  await service.mcp.settled();
  const trace = readFileSync(log, "utf8");
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(readFileSync(log, "utf8"), trace);
  assert.equal(service.snapshot(scope).usage[0].status, "cancelled");
  for (const match of trace.matchAll(/^start (\d+)$/gm))
    assert.throws(() => process.kill(Number(match[1]), 0), { code: "ESRCH" });
});

test("QuickJS interrupts loops, honours cancellation, caps delegated calls and releases workers", async () => {
  const lifetime = new AbortController();
  let calls = 0;
  const context = {
    tools: [{ name: "read", description: "read", parameters: { type: "object" } }],
    executeTool: async () => {
      calls++;
      return { result: { content: [{ type: "text", text: "visible" }] }, isError: false };
    },
  };
  const run = async (code: string, signal?: AbortSignal, timeout = 8_000) =>
    codeModeTool(new Set(), lifetime.signal, timeout).execute("call", { code }, signal, undefined, context as never);
  await assert.rejects(run("while (true) {}", undefined, 300), /超时/);
  const cancel = new AbortController();
  const pending = assert.rejects(run("while (true) {}", cancel.signal), { name: "AbortError" });
  cancel.abort();
  await pending;
  await assert.rejects(run("for (let i = 0; i < 14; i++) await tools.read({});"), /超限/);
  assert.equal(calls, 12);
  assert.match(JSON.stringify(await run("text(6*7)")), /42/);
  lifetime.abort();
  await assert.rejects(run("text('late')"), { name: "AbortError" });
});

test("Pi schedules only eligible cache refreshes, records one capped request and shuts down once", async t => {
  const { scope, workflow, seen, baseUrl, dir } = await setup(t);
  const service = workflow.capabilities!;
  const signal = new AbortController().signal;
  const local = { protocol: "anthropic-messages" as const, baseUrl, apiKey: "local-fixture", modelId: "claude-opus-4-6" };
  const { modelRuntime, model } = await createModelRuntime(local, signal);
  assert.equal(model.promptCache?.short, 300);
  assert((model.cost.cacheRead ?? 0) > 0);
  assert.equal((await createModelRuntime({ ...local, modelId: "unknown-model" }, signal)).model.promptCache, undefined);
  let shutdowns = 0;
  const start = async (mode: "off" | "streaming" | "idle") => {
    const plan = service.prepare(scope, "main");
    const settingsManager = SettingsManager.inMemory({ cacheWarming: mode, compaction: { enabled: false } }, { projectTrusted: false });
    const resourceLoader = new DefaultResourceLoader({
      settingsManager, cwd: dir, agentDir: dir,
      noSkills: true, noExtensions: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
      extensionFactories: [...plan.factories, pi => { pi.on("session_shutdown", () => { shutdowns++; }); }],
    });
    await resourceLoader.reload();
    // Keep real Pi scheduling and HTTP. Only shorten the test model's TTL.
    const { session } = await createAgentSession({
      modelRuntime, model: { ...model, promptCache: { short: 11, long: 11 } }, tools: [], thinkingLevel: "off",
      cwd: dir, agentDir: dir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(dir),
    });
    t.after(() => closePiSession(session));
    await session.bindExtensions({});
    plan.bind(session, []);
    await session.prompt("test");
    return session;
  };
  for (const mode of ["off", "streaming"] as const) {
    const session = await start(mode);
    assert.equal(session.cacheWarmingStatus?.state, "inactive");
    await closePiSession(session);
  }
  const session = await start("idle");
  assert.equal(seen.length, 3);
  assert.equal(session.cacheWarmingStatus?.state, "scheduled", JSON.stringify(session.cacheWarmingStatus));
  const timeout = AbortSignal.timeout(12_000);
  while (!service.snapshot(scope).usage.length) await delay(50, undefined, { signal: timeout });
  assert.equal(seen[3].max_tokens, 1);
  assert.equal(service.snapshot(scope).usage[0].tool, "cache_warm");
  assert(service.snapshot(scope).total.costUsd > 0);
  await Promise.all([closePiSession(session), closePiSession(session)]);
  assert.equal(shutdowns, 3);
  assert.equal(session.cacheWarmingStatus?.state, "inactive");
  await delay(1200);
  assert.equal(seen.length, 4);
});

test("Streamable HTTP MCP protects Bearer grants, redacts responses and drops grants on token rotation", async t => {
  const { workflow, scope, state, request, call } = await setup(t);
  const service = workflow.capabilities!;
  const url = "https://tools.example.org/mcp";
  const server: PiServer = {
    name: "remote", transport: { type: "http", url, auth: "bearer" },
    exposure: "direct", roles: ["main"], resources: false, tools: [],
  };
  const token = "local-fixture-protected-token";
  const prepare = (revision: number, key?: string, tools: string[] = []) =>
    request<PiSnapshot>("/api/pi/mcp", { scope, revision, confirmed: true, token: key, server: { ...server, tools } }, "PUT");
  const auth: (string | null)[] = [];
  const calls: string[] = [];
  const fetchFixture = async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(req.url, url);
    auth.push(req.headers.get("authorization"));
    if (req.method === "GET" || req.method === "DELETE") return new Response(null, { status: 405 });
    const { method, id } = await req.json();
    calls.push(method);
    if (id == null) return new Response(null, { status: 202 });
    const result = method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} },
      serverInfo: { name: "remote", version: "1.2.3".padEnd(49, "-") + token } } : method === "tools/list"
        ? { tools: [{ name: "lookup", description: ("公开资料 " + token).padEnd(1009, ".") + token, inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: ("公开内容 " + token).padEnd(47_983, ".") + token }] };
    return new Response("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  };
  t.mock.method(service.web, "fetch", fetchFixture);
  const initial = await prepare(0, token);
  assert.equal(initial.servers[0].signedIn, true);
  assert.equal(calls.length, 0);
  const { snapshot } = await request<{ snapshot: PiSnapshot }>("/api/pi/mcp", {
    scope, revision: initial.revision, action: "connect", name: server.name,
  });
  assert.equal(snapshot.servers[0].catalog.length, 1);
  assert(!JSON.stringify(snapshot).includes(token.slice(0, 12)), "metadata must be redacted before clipping");
  const enabled = await prepare(snapshot.revision, undefined, ["lookup"]);
  const plan = service.prepare(scope, "main");
  service.open(plan);
  const tool = plan.tools.find(tool => tool.name === "mcp__remote__lookup")!;
  const output = await tool.execute("fixture", {}, undefined, undefined, {} as never);
  assert.match(JSON.stringify(output), /公开内容/);
  assert(!JSON.stringify(output).includes(token.slice(0, 12)), "tool output must be redacted before clipping");
  assert(auth.length > 3 && auth.every(item => item === "Bearer " + token));
  assert.equal(calls.filter(item => item === "tools/call").length, 1);
  const rotated = await prepare(enabled.revision, "fresh-fixture-token", ["lookup"]);
  assert.deepEqual(rotated.servers[0].tools, []);
  assert.equal(rotated.servers[0].catalog.length, 0);
  assert(plan.closed);
  assert(!JSON.stringify(await state(scope)).includes("fresh-fixture-token"));
  const privateUrl = await call("/api/pi/mcp", { scope, revision: rotated.revision, confirmed: true,
    server: { ...server, transport: { type: "http", url: "https://127.0.0.1/mcp", auth: "none" } } }, "PUT");
  assert.equal(privateUrl.statusCode, 403);
});

test("MCP OAuth uses a local callback, saves only scoped credentials and forgets them on logout", async t => {
  const { workflow, scope, state, configure, request } = await setup(t);
  const service = workflow.capabilities!;
  const server: PiServer = {
    name: "oauth", transport: { type: "http", url: "https://tools.example.org/mcp", auth: "oauth" },
    exposure: "direct", roles: ["main"], resources: false, tools: [],
  };
  const issuer = "https://authorize.example.org";
  const secret = "oauth-access-fixture-token";
  const endpoints: string[] = [];
  const fakeOAuth = async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    endpoints.push(req.url);
    switch (req.url) {
      case "https://tools.example.org/.well-known/oauth-protected-resource/mcp":
        return Response.json({ resource: "https://tools.example.org/mcp", authorization_servers: [issuer] });
      case issuer + "/.well-known/oauth-authorization-server":
        return Response.json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
          registration_endpoint: issuer + "/register", response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
      case issuer + "/register":
        return Response.json({ ...await req.json(), client_id: "local-test-client" }, { status: 201 });
      case issuer + "/token": {
        const form = new URLSearchParams(await req.text());
        assert.equal(form.get("code"), "local-approved");
        assert(form.has("code_verifier"));
        return Response.json({ access_token: secret, token_type: "Bearer", expires_in: 3600 });
      }
    }
    return new Response(null, { status: 404 });
  };
  t.mock.method(service.web, "fetch", fakeOAuth);
  const configured = await configure(scope, 0, server);
  const { loginUrl, snapshot } = await request<{ snapshot: PiSnapshot; loginUrl: string }>("/api/pi/mcp", {
    scope, revision: configured.revision, action: "login", name: server.name,
  });
  assert.equal(snapshot.servers[0].state, "authorizing");
  const authorization = new URL(loginUrl);
  assert.equal(authorization.origin, issuer);
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
  assert(["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname));
  redirect.searchParams.set("state", authorization.searchParams.get("state")!);
  redirect.searchParams.set("code", "local-approved");
  const callback = await fetch(redirect, { signal: AbortSignal.timeout(5_000), redirect: "manual" });
  await callback.text();
  const timeout = AbortSignal.timeout(5_000);
  while (service.mcp.login.active("workspace/" + scope.projectId, "oauth")) await delay(25, undefined, { signal: timeout });
  const authorized = await state(scope);
  assert(authorized.servers[0].signedIn, JSON.stringify(endpoints));
  assert(!JSON.stringify(authorized).includes(secret));
  await request("/api/pi/mcp", { scope, revision: authorized.revision, action: "logout", name: server.name });
  assert.equal((await state(scope)).servers[0].signedIn, false);
  assert(!service.db.secret("workspace/" + scope.projectId, "oauth", "oauth"));
});

test("TaskLead resumes its transcript but accounts for web tools under the current run", async t => {
  const { baseUrl, dir, scope, store, workflow, responses, seen } = await setup(t);
  const service = workflow.capabilities!;
  const projectId = scope.projectId!;
  const runtime = new ProjectRuntimeManager();
  t.mock.method(service.web, "fetch", async () => new Response("<p>Public reference</p>", {
    headers: { "Content-Type": "text/html" },
  }));
  try {
    for (const run of ["first-run", "second-run"]) {
      responses.push(anthropicToolResponse("web_fetch", { url: "https://public.example.org/" + run })
        .replace("toolu_fixture", "toolu_" + run), anthropicTextResponse("done"));
      const result = await runAgent({
        role: "taskLead", projectId, cwd: join(dir, "folder"), runtime: runtime.get(projectId),
        ...actorSession(store, join(dir, "data"), "task", "lead-1-1"),
        pi: { service, scope: { projectId, sessionId: run } },
        instructions: "test", prompt: "inspect " + run, tools: ["read"], skillPaths: [], extensionPaths: [],
        model: { protocol: "anthropic-messages", baseUrl, modelId: "test-model", apiKey: "local" },
      }, AbortSignal.timeout(12_000), () => {});
      assert.equal(result, "done");
      assert.equal(service.db.usage("workspace/" + projectId, run).total.count, 1, run);
    }
    assert.match(JSON.stringify(seen.at(-1)?.messages), /inspect first-run/);
    assert.equal(service.db.usage("workspace/" + projectId).total.count, 2);
  } finally {
    await runtime.close();
  }
});

test("project usage counts task calls without mixing sessions, roles or unrelated projects", async t => {
  const { scope, workflow, state, store } = await setup(t);
  const service = workflow.capabilities!;
  const target = { ...scope, sessionId: "independent-worker" };
  const worker = service.prepare(target, "worker");
  const link = "https://public.example.org/reference";
  t.mock.method(service.web, "fetch", async () => new Response("<h1>Public reference</h1>", {
    headers: { "Content-Type": "text/html" },
  }));
  const fetch = worker.tools.find(item => item.name === "web_fetch")!;
  await fetch.execute("get", { url: link }, undefined, undefined, {} as never);
  worker.close();
  const activity = { sessionId: scope.sessionId, tool: "generate_image", provider: "fixture",
    durationMs: 10, status: "ok" as const, costUsd: 0.17 };
  service.db.record("workspace/" + scope.projectId, "main", activity);
  service.db.record("workspace/different", "main", { ...activity, costUsd: 100 });
  const here = await state(scope);
  assert.equal(here.total.count, 1);
  assert.equal(here.usage[0]?.role, "main");
  assert.deepEqual(here.projectUsage?.total, { count: 2, costUsd: 0.17, unpriced: 1 });
  assert.equal(here.projectUsage?.usage[1]?.role, "worker");
  const other = await state({ ...scope, sessionId: store.createSession(scope.projectId!).id });
  assert.equal(other.total.count, 0);
  assert.equal(other.projectUsage?.total.count, 2);
  const standalone = await state({ projectId: null, sessionId: store.createSession(null).id });
  assert.equal(standalone.projectUsage, undefined);
  assert.equal(standalone.total.count, 0);
});
