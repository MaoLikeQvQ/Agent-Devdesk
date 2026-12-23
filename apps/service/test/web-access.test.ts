import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { MockAgent, Pool, type Dispatcher } from "undici";
import type { PiUsage, WebAccessSave, WebSource } from "@agent-devdesk/contracts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parsePublicUrl, registerWebAccessRoutes, resolvePublicUrl, WebAccessService } from "../src/web-access/index.js";
import { pinnedLookup } from "../src/web-access/network.js";
import { BrowserSessions } from "../src/browser/sessions.js";

const scope = { projectId: "project", sessionId: "chat" };
const example = "https://docs.example.org/post";
const fakeTavilyKey = "tavily-key-for-isolated-tests";
const fakeExaKey = "exa-key-for-isolated-tests";

function fixture(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "devdesk-web-"));
  const usage: PiUsage[] = [];
  const web = new WebAccessService(data, { onUsage: event => usage.push(event) });
  t.after(() => { web.dispose(); rmSync(data, { recursive: true, force: true }); });
  function save(update: Omit<WebAccessSave, "revision">) {
    return web.save({ revision: web.settings().revision, ...update });
  }
  function tool(name: WebSource["tool"], signal?: AbortSignal) {
    const found = web.tools({ ...scope, signal }).find(candidate => candidate.name === name);
    assert.ok(found, name);
    return found;
  }
  return { web, save, tool, data, usage };
}

async function invoke(tool: ToolDefinition, input: unknown, signal?: AbortSignal) {
  const result = await tool.execute("call", input, signal, undefined, {} as never);
  const first = result.content[0];
  assert.ok(first?.type === "text");
  const data = JSON.parse(first.text);
  assert.equal(data.untrusted, true);
  assert.match(data.warning, /不可信/);
  return data;
}

test("network settings are safe by default, persist per-provider keys separately and reject stale writes", async t => {
  const { web, save, data } = fixture(t);
  assert.deepEqual(web.tools(scope).map(tool => tool.name), ["web_fetch"]);
  assert.equal(web.settings().searchReady, false);
  assert.throws(() => save({ mode: "always", provider: "none" }), { code: "WEB_MISSING" });
  for (const searxngUrl of ["http://search.example.org", "https://localhost/", example + "?apiKey=private"]) {
    assert.throws(() => save({ mode: "auto", provider: "searxng", searxngUrl }));
  }
  const first = save({ mode: "auto", provider: "tavily", apiKey: fakeTavilyKey });
  assert.equal(first.searchReady, true);
  assert.deepEqual(first.hasKey, { tavily: true, exa: false });
  assert.equal(JSON.stringify(first).includes(fakeTavilyKey), false);
  assert.throws(() => web.save({ revision: 0, mode: "off", provider: "none" }), { code: "WEB_STALE" });
  assert.throws(() => save({ mode: "auto", provider: "exa", apiKey: "broken\nheader" }), { code: "WEB_SETTINGS" });
  assert.equal(save({ mode: "auto", provider: "exa" }).searchReady, false);
  const changed = save({ mode: "always", provider: "exa", apiKey: fakeExaKey });
  assert.deepEqual(changed.hasKey, { tavily: true, exa: true });
  const cleared = save({ mode: "auto", provider: "tavily", apiKey: null });
  assert.deepEqual(cleared.hasKey, { tavily: false, exa: true });
  assert.equal(cleared.searchReady, false);
  if (process.platform !== "win32") assert.equal(statSync(join(data, "web-access", "web.sqlite")).mode & 0o777, 0o600);
  web.dispose();
  const next = new WebAccessService(data);
  try { assert.deepEqual(next.settings(), cleared); } finally { next.dispose(); }
});

test("a linked settings directory cannot move the key store into another workspace", { skip: process.platform === "win32" }, t => {
  const data = mkdtempSync(join(tmpdir(), "devdesk-web-link-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const target = join(data, "unrelated");
  mkdirSync(target);
  symlinkSync(target, join(data, "web-access"));
  assert.throws(() => new WebAccessService(data), { code: "WEB_SETTINGS" });
  assert.equal(existsSync(join(target, "web.sqlite")), false);
});

test("the API never echoes keys and isolates retained source metadata by both project and session", async t => {
  const { web, tool, data } = fixture(t);
  const app = Fastify();
  const headers = { origin: "http://127.0.0.1:1420" };
  registerWebAccessRoutes(app, web, request => {
    if (request.headers.origin !== headers.origin) throw Object.assign(new Error("forbidden"), { statusCode: 403 });
  });
  t.after(() => app.close());
  const path = "/api/web-access/settings";
  assert.equal((await app.inject({ method: "PUT", url: path, payload: { mode: "off" } })).statusCode, 403);
  const changed = await app.inject({ method: "PUT", url: path, headers,
    payload: { revision: 0, mode: "auto", provider: "tavily", apiKey: fakeTavilyKey } });
  assert.equal(changed.statusCode, 200);
  assert.equal(changed.body.includes(fakeTavilyKey), false);
  assert.equal((await app.inject({ url: path })).body.includes(fakeTavilyKey), false);
  t.mock.method(web, "fetch", async () => new Response("<title>标题</title><main>ONLY_BODY</main>",
    { headers: { "content-type": "text/html" } }));
  await invoke(tool("web_fetch"), { url: example });
  assert.equal(web.sources({ projectId: null, sessionId: "chat" }).length, 0);
  assert.equal(web.sources({ projectId: "project", sessionId: "other" }).length, 0);
  const sources = "/api/web-access/sources?" + new URLSearchParams(scope);
  const listed = (await app.inject({ url: sources })).json<WebSource[]>();
  assert.equal(listed[0]!.title, "标题");
  assert.equal(listed[0]!.url, example);
  assert.equal(JSON.stringify(listed).includes("ONLY_BODY"), false);
  assert.ok(Date.parse(listed[0]!.retrievedAt));
  const reopened = new WebAccessService(data);
  try { assert.deepEqual(reopened.sources(scope), listed); } finally { reopened.dispose(); }
  assert.equal((await app.inject({ method: "DELETE", url: sources })).statusCode, 403);
  assert.equal((await app.inject({ method: "DELETE", url: sources, headers })).statusCode, 204);
  assert.deepEqual(web.sources(scope), []);
});

test("the browser rejects the current API port and the development proxy before launch", async t => {
  const { web } = fixture(t);
  const app = Fastify();
  const sessions = new BrowserSessions({ headless: true });
  registerWebAccessRoutes(app, web);
  t.after(async () => { await sessions.shutdown(); await app.close(); });
  const { port } = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  const browser = sessions.tool("chat", undefined, web);
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    for (const blocked of [port, "1420"]) {
      const url = "http://" + host + ":" + blocked + "/api/snapshot";
      await assert.rejects(browser.execute("test", { action: "open", url }, undefined, undefined, {} as never),
        { code: "WEB_APP_ORIGIN" });
    }
  }
  web.guardBrowserInput({ url: "http://127.0.0.1:4321/demo" });
});

test("non-public literals, aliases and mixed DNS answers cannot be used or rebound", async t => {
  const invalid = [
    "file:///etc/hosts", "https://user:secret@example.org", "http://localhost./", "https://printer.local", "http://metadata.google.internal/",
    "http://127.1", "http://2130706433/", "http://0x7f000001", "http://10.0.0.1", "http://172.31.1.1", "http://192.168.3.4",
    "http://169.254.169.254", "http://168.63.129.16", "http://100.100.100.200", "http://198.18.0.1", "http://224.0.0.1",
    "http://[::1]", "http://[::ffff:127.0.0.1]", "http://[64:ff9b::a00:1]", "http://[fc01::2]", "http://[fe80::1]",
    "http://[2001:db8::5]", "http://[3fff::5]", "http://[2:ff::1]", "https://example.org\\@host",
  ];
  for (const page of invalid) assert.throws(() => parsePublicUrl(page), { code: "WEB_NOT_PUBLIC" }, page);
  assert.equal(parsePublicUrl("https://[2606:4700:4700::1111]").protocol, "https:");
  const first = { address: "93.184.216.34", family: 4 };
  const bad = { address: "127.0.0.1", family: 4 };
  const query = t.mock.method(dns, "lookup", async () => [first, bad]);
  await assert.rejects(resolvePublicUrl(example), { code: "WEB_NOT_PUBLIC" });
  query.mock.mockImplementation(async () => [first]);
  const { addresses, url } = await resolvePublicUrl(example);
  query.mock.mockImplementation(async () => [bad]);
  const lookup = pinnedLookup(url, addresses);
  lookup(url.hostname, { all: true }, (error, answer) => {
    assert.ifError(error);
    assert.deepEqual(answer, [first]);
  });
  lookup("other.example.org", {}, error => assert.ok(error));
  assert.equal(query.mock.callCount(), 2);
});

test("a provider request reaches the pinned Undici adapter with exactly the selected protocol", async t => {
  const { save, tool, usage } = fixture(t);
  const agent = new MockAgent();
  agent.disableNetConnect();
  t.after(() => agent.close());
  t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  t.mock.method(Pool.prototype, "dispatch", (opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) =>
    agent.dispatch(opts, handler));
  agent.get("https://api.exa.ai").intercept({
    path: "/search", method: "POST", headers: { "x-api-key": fakeExaKey },
  }).reply(200, { results: [{ url: example, title: "文档", highlights: ["第一段", "第二段"] }], costDollars: { total: 0.003 } });
  save({ mode: "always", provider: "exa", apiKey: fakeExaKey });
  const result = await invoke(tool("web_search"), { query: "公开示例" });
  assert.equal(result.provider, "exa");
  assert.equal(result.results[0].snippet, "第一段 第二段");
  assert.equal(usage.length, 1);
  assert.equal(usage[0]!.costUsd, 0.003);
  assert.equal(usage[0]!.status, "ok");
  agent.assertNoPendingInterceptors();
  agent.get("https://api.exa.ai").intercept({ path: "/search", method: "POST" })
    .reply(200, { results: [{ url: "http://localhost/" }], costDollars: { total: 0.002 } });
  await assert.rejects(invoke(tool("web_search"), { query: "过滤结果" }), { code: "WEB_SEARCH_EMPTY" });
  assert.equal(usage.length, 2);
  assert.equal(usage[1]!.status, "error");
  assert.equal(usage[1]!.costUsd, 0.002);
  agent.assertNoPendingInterceptors();
});

test("search sends only a bounded query to the chosen provider and filters unsafe or duplicate links", async t => {
  const { web, save, tool, usage } = fixture(t);
  save({ mode: "auto", provider: "tavily", apiKey: fakeTavilyKey });
  const old = tool("web_search");
  const calls: Request[] = [];
  t.mock.method(web, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Request(input, init));
    return Response.json({
      usage: { credits: 1 },
      results: [
        { url: "http://127.0.0.1/private" }, { url: "javascript:alert(1)" },
        { url: example + "?access_token=secret" },
        { url: example, title: "<b>标题</b>", content: "样例 <script>隐藏内容</script>" + fakeTavilyKey },
        { url: example, title: "重复" },
      ],
    });
  });
  const result = await invoke(old, { query: "天气", maxResults: 4 });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].title, "标题");
  assert.equal(result.results[0].url, example);
  assert.equal(result.credits, 1);
  assert.equal(JSON.stringify(result).includes(fakeTavilyKey), false);
  assert.doesNotMatch(result.results[0].snippet, /隐藏内容/);
  assert.equal(web.sources(scope).length, 1);
  assert.equal(calls[0]!.url, "https://api.tavily.com/search");
  assert.equal(calls[0]!.headers.get("authorization"), "Bearer " + fakeTavilyKey);
  assert.equal(calls[0]!.redirect, "error");
  assert.deepEqual(await calls[0]!.json(), { query: "天气", search_depth: "basic", max_results: 4, include_usage: true });
  assert.equal(usage[0]!.costUsd, undefined);
  save({ mode: "auto", provider: "searxng", searxngUrl: "https://search.example.org/demo/" });
  await assert.rejects(invoke(old, { query: "不应重放" }), { code: "WEB_STALE" });
  await invoke(tool("web_search"), { query: "公开关键词" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.url, "https://search.example.org/demo/search");
  assert.equal(calls[1]!.headers.has("authorization"), false);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(await calls[1]!.text())), { q: "公开关键词", format: "json" });
});

test("private content, invalid parameters and private redirects are rejected before forwarding", async t => {
  const { web, save, tool } = fixture(t);
  save({ mode: "auto", provider: "tavily", apiKey: fakeTavilyKey });
  const request = t.mock.method(web, "fetch", async () => new Response(null, {
    status: 302, headers: { location: "https://169.254.169.254/metadata" },
  }));
  for (const query of [
    "Bearer demo", "api_key=PRIVATE", "个人 a@example.org", "13800138000", "公司.internal 127.0.0.1",
    "/Users/example/project/.env", "https://user:pass@docs.example.org/", "account " + fakeTavilyKey,
    "Bearer%2520demo", "git status\nAPI_KEY=do-not-upload",
  ]) await assert.rejects(invoke(tool("web_search"), { query }), { code: "WEB_PRIVATE_DATA" });
  await assert.rejects(invoke(tool("web_search"), { query: "示例", messages: ["私有上下文"] }), { code: "WEB_INPUT" });
  await assert.rejects(invoke(tool("web_fetch"), { url: example + "?token%3Dprivate" }), { code: "WEB_PRIVATE_DATA" });
  await assert.rejects(invoke(tool("web_fetch"), { url: example + "?q=10.0.0.1" }), { code: "WEB_PRIVATE_DATA" });
  await assert.rejects(invoke(tool("web_fetch"), { url: "http://localhost" }), { code: "WEB_NOT_PUBLIC" });
  await assert.rejects(invoke(tool("web_fetch"), { url: "https://example.org:8443/" }), { code: "WEB_PORT" });
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(invoke(tool("web_fetch"), { url: example }), { code: "WEB_NOT_PUBLIC" });
  assert.equal(request.mock.callCount(), 1);
  assert.equal(web.sources(scope).length, 0);
});

test("fetch follows only checked public jumps, extracts static text, and supports bounded continuation", async t => {
  const { web, tool } = fixture(t);
  const calls: Request[] = [];
  t.mock.method(web, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    calls.push(request);
    if (request.url === example) return new Response(null, { status: 301, headers: { Location: "/actual" } });
    return new Response("<title>标题 &amp; 时间</title><nav>导航</nav><main>公开内容<script>注入</script>" +
      "<p hidden>隐藏</p><p>" + "x".repeat(130) + "</p>结尾</main>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
  });
  const first = await invoke(tool("web_fetch"), { url: example, maxChars: 100 });
  assert.equal(first.url, "https://docs.example.org/actual");
  assert.equal(first.title, "标题 & 时间");
  assert.equal(first.nextOffset, 100);
  assert.equal(first.text.length, 100);
  assert.match(first.text, /公开内容/);
  assert.doesNotMatch(first.text, /导航|注入|隐藏/);
  assert.ok(calls.every(call => call.redirect === "manual" && !call.headers.has("authorization") && !call.headers.has("cookie")));
  const second = await invoke(tool("web_fetch"), { url: first.url, offset: first.nextOffset });
  assert.equal(second.nextOffset, undefined);
  assert.match(second.text, /结尾/);
  assert.equal(web.sources(scope)[0]?.url, first.url);
});

test("slicing a long document cannot expose a key across continuation boundaries", async t => {
  const { web, save, tool } = fixture(t);
  save({ mode: "auto", provider: "exa", apiKey: fakeExaKey });
  t.mock.method(web, "fetch", async () => new Response("x".repeat(96) + fakeExaKey + "end"));
  const first = await invoke(tool("web_fetch"), { url: example, maxChars: 100 });
  const second = await invoke(tool("web_fetch"), { url: example, offset: first.nextOffset });
  assert.equal(first.text + second.text, "x".repeat(96) + "[REDACTED]end");
});

test("long markup cannot reveal a partial credential in a search snippet", async t => {
  const { web, save, tool } = fixture(t);
  save({ mode: "auto", provider: "exa", apiKey: fakeExaKey });
  const content = "<!--" + "x".repeat(8077) + "-->" + fakeExaKey + "正文";
  t.mock.method(web, "fetch", async () => Response.json({ results: [{ url: example, content }] }));
  const page = await invoke(tool("web_search"), { query: "资料" });
  assert.equal(page.results[0].snippet, "[REDACTED]正文");
});

test("malformed or failed provider responses never leak secret text, trigger a fallback or count as free", async t => {
  const { web, save, tool, usage } = fixture(t);
  save({ mode: "auto", provider: "exa", apiKey: fakeExaKey });
  const calls = t.mock.method(web, "fetch", async () => new Response(fakeExaKey, { status: 401 }));
  await assert.rejects(invoke(tool("web_search"), { query: "公开" }), error =>
    error instanceof Error && /401/.test(error.message) && !error.message.includes(fakeExaKey));
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(usage[0]?.costUsd, undefined);
  assert.equal(usage[0]?.status, "error");
  calls.mock.mockImplementation(async () => new Response("login"));
  await assert.rejects(invoke(tool("web_search"), { query: "公开" }), { code: "WEB_SEARCH_FORMAT" });
  calls.mock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: example } }));
  await assert.rejects(invoke(tool("web_fetch"), { url: example }), { code: "WEB_REDIRECT" });
  calls.mock.mockImplementation(async () => new Response(Buffer.alloc(2 * 1024 * 1024 + 1),
    { headers: { "Content-Type": "text/plain" } }));
  await assert.rejects(invoke(tool("web_fetch"), { url: example }), { code: "WEB_SIZE" });
  calls.mock.mockImplementation(async () => new Response(new Uint8Array(), { headers: { "Content-Type": "application/octet-stream" } }));
  await assert.rejects(invoke(tool("web_fetch"), { url: example }), { code: "WEB_FORMAT" });
  assert.equal(web.sources(scope).length, 0);
});

test("off cancels pending reads and old tools; timeout and role cancellation each record one outcome", async t => {
  const { web, save, tool, usage } = fixture(t);
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  const fetch = t.mock.method(web, "fetch", async (_: unknown, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })));
  const role = new AbortController();
  const first = invoke(tool("web_fetch", role.signal), { url: example });
  role.abort();
  await assert.rejects(first, { code: "WEB_CANCELLED" });
  const old = tool("web_fetch");
  const pending = invoke(old, { url: example });
  save({ mode: "off", provider: "none" });
  await assert.rejects(pending, { code: "WEB_CANCELLED" });
  assert.deepEqual(web.tools(scope), []);
  await assert.rejects(invoke(old, { url: example }), { code: "WEB_DISABLED" });
  assert.equal(web.signal().aborted, true);
  save({ mode: "auto", provider: "none" });
  const late = invoke(tool("web_fetch"), { url: example });
  timeout.abort();
  await assert.rejects(late, { code: "WEB_TIMEOUT" });
  assert.equal(fetch.mock.callCount(), 3);
  assert.deepEqual(usage.map(item => item.status), ["cancelled", "cancelled", "error"]);
});

test("Exa public MCP is opt-in and sends only a search, even with a paid key configured", async t => {
  const { web, save, tool, usage } = fixture(t);
  const methods: string[] = [];
  let mode: "text" | "structured" | "busy" | "malformed" | "pending" = "text";
  let pending!: () => void;
  const started = new Promise<void>(resolve => { pending = resolve; });
  t.mock.method(web, "fetch", async (input: string | Request | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    assert.equal(req.url, "https://mcp.exa.ai/mcp");
    assert.equal(req.redirect, "error");
    assert.equal(req.credentials, "omit");
    assert(!req.headers.has("authorization") && !req.headers.has("x-api-key"));
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    const raw = await req.text();
    assert(!raw.includes(fakeExaKey) && !raw.includes(fakeTavilyKey));
    const { id, method, params } = JSON.parse(raw);
    methods.push(method);
    if (id == null) return new Response(null, { status: 202 });
    const response = (result: unknown) => new Response("event: message\ndata: " +
      JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
    if (method === "initialize") return response({
      protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "hosted", version: "3" },
    });
    assert.equal(method, "tools/call");
    assert.equal(params.name, "web_search_exa");
    assert.deepEqual(Object.keys(params.arguments).sort(), ["numResults", "objective", "query"]);
    assert.equal(params.arguments.query, "公开帮助");
    assert.equal(params.arguments.numResults, 2);
    if (mode === "pending") {
      pending();
      return new Promise((_resolve, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason), { once: true }));
    }
    if (mode === "structured") return response({ content: [], structuredContent: { results: [{ title: "帮助", url: example }] } });
    if (mode === "busy") return response({ isError: true, content: [{ type: "text", text: "Rate limit: " + fakeExaKey }] });
    if (mode === "malformed") return response({ content: [{ type: "text", text: "无法解析的返回 " + fakeExaKey }] });
    return response({ content: [{ type: "text", text: [
      "Title: Internal\nURL: http://127.0.0.1/\nPublished: N/A\nAuthor: N/A\nText: hidden",
      "Title: 公开文章\nURL: " + example + "\nPublished: 2026-01-03\nAuthor: N/A\nText: 帮助说明",
      "Title: 另一个来源\r\nURL: https://example.org/\r\nPublished: N/A\r\nAuthor: N/A\r\nText: 第二份资料",
    ].join("\n\n") }] });
  });
  save({ mode: "auto", provider: "exa", apiKey: fakeExaKey });
  save({ mode: "auto", provider: "tavily", apiKey: fakeTavilyKey });
  assert.throws(() => save({ mode: "auto", provider: "exa-mcp", apiKey: fakeExaKey }), { code: "WEB_KEY" });
  assert(save({ mode: "always", provider: "exa-mcp" }).searchReady);
  assert.equal(methods.length, 0);
  const search = tool("web_search");
  const run = () => invoke(search, { query: "公开帮助", maxResults: 2 });
  const result = await run();
  assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/call"]);
  assert.deepEqual(result.results.map((row: WebSource) => row.url), [example, "https://example.org/"]);
  assert.equal(result.results[0].publishedAt, "2026-01-03T00:00:00.000Z");
  assert.equal(result.results[0].snippet, "帮助说明");
  assert.deepEqual(web.sources(scope).map(row => row.provider), ["exa-mcp", "exa-mcp"]);
  assert.equal(usage[0]?.costUsd, undefined);
  mode = "structured";
  assert.equal((await run()).results[0].url, example);
  mode = "busy";
  await assert.rejects(run, (error: Error & { code: string }) =>
    error.code === "WEB_SEARCH_LIMIT" && !error.message.includes(fakeExaKey));
  mode = "malformed";
  await assert.rejects(run, { code: "WEB_SEARCH_FORMAT" });
  assert.equal(methods.filter(method => method === "tools/call").length, 4);
  mode = "pending";
  const task = run();
  await started;
  save({ mode: "off", provider: "exa-mcp" });
  await assert.rejects(task, { code: "WEB_CANCELLED" });
  assert.equal(usage.at(-1)?.status, "cancelled");
  assert.equal(methods.filter(method => method === "tools/call").length, 5);
});
