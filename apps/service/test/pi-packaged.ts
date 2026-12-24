/** Disposable data and local models. Only --public-web contacts Exa and the SearXNG docs. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import sharp from "sharp";
import type { MediaJob, MediaSession, MediaSettings, PiSnapshot, TerminalHandle, TerminalOutput, WebSource } from "@agent-devdesk/contracts";
import { anthropicTextResponse, anthropicToolResponse } from "../tests/model-http.js";

const runtime = realpathSync(resolve(process.argv[2] || "../desktop/src-tauri/runtime"));
const node = join(runtime, "node");
const entry = join(runtime, "service/dist/server.js");
assert(existsSync(node) && existsSync(entry), "请提供应用 Contents/Resources/runtime 路径");
const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-runtime-")));
const data = join(root, "data");
const project = join(root, "Project 甲");
for (const dir of [data, project, join(root, "home"), join(root, "tmp")]) mkdirSync(dir, { mode: 0o700 });

const imageCalls: Array<{ edited: boolean; separateKey: boolean; privateData: boolean }> = [];
const messages: string[] = [];
const tools: string[][] = [];
const tui: Array<{ workbenchKey: boolean; helperKey: boolean; prompt: boolean; tools: number }> = [];
const responses = [
  anthropicToolResponse("codemode", { code: "text(13*37)" }), anthropicTextResponse("核对完成"),
  anthropicToolResponse("tool_search", { query: "查询本地对象" }).replaceAll("toolu_fixture", "toolu_discover"),
  anthropicToolResponse("mcp__demo__lookup", { key: "bundled" }).replaceAll("toolu_fixture", "toolu_local_mcp"),
];
const model = createServer(async (req, res) => {
  let raw = "";
  for await (const part of req) raw += part;
  const body = JSON.parse(raw);
  if (req.url === "/v1/images") {
    const edited = !!body.input_references?.[0]?.image_url?.url?.startsWith("data:image/png;base64,");
    imageCalls.push({ edited, separateKey: req.headers.authorization === "Bearer image-fixture",
      privateData: /packaged-fixture|sessionId|projectId|fixture-value-bundled/.test(raw) });
    const background = edited ? "#3377ee" : "#dd3344";
    const png = await sharp({ create: { width: 40, height: 40, channels: 4, background } }).png().toBuffer();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ b64_json: png.toString("base64"), media_type: "image/png" }] }));
    return;
  }
  if (body.model === "tui-fixture") {
    const headers = JSON.stringify(req.headers);
    tui.push({
      workbenchKey: headers.includes("packaged-fixture") || raw.includes("packaged-fixture"),
      helperKey: headers.includes("independent-test-token"),
      prompt: JSON.stringify(body.messages).includes("local verification"),
      tools: body.tools?.length ?? 0,
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(anthropicTextResponse("TUI_OK_4521"));
    return;
  }
  if (body.tools) {
    messages.push(JSON.stringify(body.messages));
    tools.push(body.tools.map((item: { name: string }) => item.name));
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end((body.tools && responses.shift()) || anthropicTextResponse("核对完成"));
}).listen(0, "127.0.0.1");
await once(model, "listening");
const token = randomUUID();
const child = spawn(node, [entry], {
  cwd: data, env: {
    AGENT_DEVDESK_MANAGED: "1", AGENT_DEVDESK_DATA_DIR: data, AGENT_DEVDESK_PORT: "0",
    AGENT_DEVDESK_TOKEN: token, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
    HOME: join(root, "home"), TMPDIR: join(root, "tmp"), LANG: "en_US.UTF-8",
    PATH: runtime + ":/usr/bin:/bin:/usr/sbin:/sbin", OPENSPEC_TELEMETRY: "0",
  }, stdio: ["pipe", "pipe", "pipe"],
});
const exited = once(child, "exit");
child.stderr.pipe(process.stderr);
const output = createInterface({ input: child.stdout });
try {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(75_000)]);
  const [line] = await Promise.race([
    once(output, "line", { signal }), exited.then(() => { throw new Error("服务未就绪即退出"); }),
  ]);
  const { ready, url } = JSON.parse(line);
  assert(ready && /^http:\/\/127\.0\.0\.1:\d+$/.test(url));
  const raw = async (path: string, payload?: object, method = payload ? "POST" : "GET") => {
    const response = await fetch(url + "/api/" + path, {
      method, body: payload ? JSON.stringify(payload) : undefined, signal,
      headers: { origin: "tauri://localhost", "content-type": "application/json", authorization: "Bearer " + token },
    });
    if (!response.ok) throw new Error(path + " HTTP " + response.status + " " + (await response.text()).slice(0, 240));
    return response;
  };
  const json = async <T>(path: string, payload?: object, method?: string) => (await raw(path, payload, method)).json() as Promise<T>;
  const addr = model.address();
  assert(addr && typeof addr !== "string");
  await json("settings/connections", { name: "本地核对", protocol: "anthropic-messages", modelId: "test-model",
    apiKey: "packaged-fixture", baseUrl: "http://127.0.0.1:" + addr.port, contextWindow: 64000 });
  const { id: projectId } = await json<{ id: string }>("projects", { path: project });
  const { id: sessionId } = await json<{ id: string }>("projects/" + projectId + "/sessions", {});
  const scope = { projectId, sessionId };
  const before = await json<PiSnapshot>("pi/state", { scope });
  assert.equal(before.controls.cacheWarming, "off");
  await json("sessions/" + sessionId + "/messages", { text: "执行一次算术" });
  while ((await json<{ busySessionIds: string[] }>("snapshot")).busySessionIds.includes(sessionId))
    await delay(50, undefined, { signal });
  assert.equal(messages.length, 2);
  assert.match(messages[1]!, /481/);
  assert((await json<PiSnapshot>("pi/state", { scope })).tools.some(tool => tool.name === "web_fetch" && tool.state === "active"));
  console.log("已通过应用内服务运行 Pi、QuickJS 与工具授权");

  // Exercise a user-selected external program with only the app's Node runtime available.
  const fixture = join(root, "fixture.mjs"), log = join(root, "calls.txt");
  copyFileSync(join(import.meta.dirname, "fixtures/pi-mcp.mjs"), fixture);
  const server = { name: "demo", roles: ["main"], resources: false, exposure: "deferred", tools: [],
    transport: { type: "stdio", command: node, args: [fixture, log] } };
  const configured = await json<PiSnapshot>("pi/mcp", { scope, revision: before.revision, server, confirmed: true }, "PUT");
  const { snapshot } = await json<{ snapshot: PiSnapshot }>("pi/mcp", {
    scope, revision: configured.revision, name: server.name, action: "connect",
  });
  const granted = await json<PiSnapshot>("pi/mcp", {
    scope, revision: snapshot.revision, server: { ...server, tools: ["lookup"] }, confirmed: true,
  }, "PUT");
  await json("sessions/" + sessionId + "/messages", { text: "查询本地对象" });
  while ((await json<{ busySessionIds: string[] }>("snapshot")).busySessionIds.includes(sessionId))
    await delay(50, undefined, { signal });
  assert(tools[2]?.includes("tool_search") && !tools[2]?.includes("mcp__demo__lookup"));
  assert(tools[3]?.includes("mcp__demo__lookup") && !tools[3]?.includes("mcp__demo__write_record"));
  assert.match(messages[4]!, /fixture-value-bundled/);
  assert.equal(readFileSync(log, "utf8").match(/^call lookup /gm)?.length, 1);
  await json("pi/mcp", { scope, revision: granted.revision, name: server.name, action: "disconnect" });
  console.log("已验证打包服务中文工具发现、MCP 子进程和角色授权");

  const requestMedia = async (text: string, tool: string, args: object, previous: number) => {
    responses.push(
      anthropicToolResponse("media_catalog", {}).replaceAll("toolu_fixture", "toolu_catalog_" + previous),
      anthropicToolResponse(tool, args).replaceAll("toolu_fixture", "toolu_media_" + previous),
    );
    await json("sessions/" + sessionId + "/messages", { text });
    let job: MediaJob;
    for (;;) {
      const { jobs } = await json<MediaSession>("media/session", { scope });
      if (jobs.length > previous) { job = jobs[0]!; break; }
      await delay(50, undefined, { signal });
    }
    assert.equal(job.initiatedBy, "agent");
    if (tool !== "generate_gif") {
      assert.equal(job.status, "pending");
      assert.equal(imageCalls.length, previous);
      await json("media/confirm", { scope, id: job.id });
    }
    while ((await json<{ busySessionIds: string[] }>("snapshot")).busySessionIds.includes(sessionId))
      await delay(50, undefined, { signal });
    const result = (await json<MediaSession>("media/session", { scope })).jobs[0]!;
    assert.equal(result.id, job.id);
    assert.equal(result.status, "succeeded", result.error);
    assert(result.asset);
    return result.asset;
  };
  const settings = await json<MediaSettings>("media/settings", { action: "save", revision: 0, model: {
    api: "openrouter-images", baseUrl: "http://127.0.0.1:" + addr.port + "/v1", modelId: "test-image",
    name: "本机图片", apiKey: "image-fixture", enabled: true, edit: true,
  } }, "PUT");
  assert(!JSON.stringify(settings).includes("image-fixture"));
  const modelRef = settings.models[0]!.id;
  const frames: { assetId: string; durationMs: number }[] = [];
  for (const kind of ["image", "edit"] as const) {
    const input = kind === "image" ? { modelRef, prompt: "绘制红色方块" } :
      { modelRef, prompt: "方块改为蓝色", assetId: frames[0]!.assetId };
    const asset = await requestMedia(input.prompt, kind === "image" ? "generate_image" : "edit_image", input, frames.length);
    assert.equal(imageCalls.length, frames.length + 1);
    assert.deepEqual(imageCalls.at(-1), { edited: kind === "edit", separateKey: true, privateData: false });
    frames.push({ assetId: asset.id, durationMs: frames.length ? 210 : 140 });
  }
  console.log("已验证包内 Pi 生图、参考图编辑和逐次确认");
  const gif = await requestMedia("合成红蓝方块 GIF", "generate_gif", { loop: 2, frames }, frames.length);
  assert.equal(imageCalls.length, 2);
  const bytes = await (await raw("media/file", { scope, id: gif.id })).arrayBuffer();
  const image = await sharp(Buffer.from(bytes), { animated: true }).metadata();
  assert.equal(image.pages, 2);
  assert.deepEqual(image.delay, [140, 210]);
  assert.equal(image.loop, 2);
  console.log("已验证本地 GIF 文件与帧时长");
  if (process.argv.slice(3).includes("--public-web")) {
    const url = "https://docs.searxng.org/dev/search_api.html";
    const query = "SearXNG search API official documentation format JSON";
    await json("web-access/settings", { revision: 0, provider: "exa-mcp", mode: "auto" }, "PUT");
    responses.push(
      anthropicToolResponse("web_search", { query, maxResults: 2 }).replaceAll("toolu_fixture", "toolu_search"),
      anthropicToolResponse("web_fetch", { url }).replaceAll("toolu_fixture", "toolu_read"),
    );
    await json("sessions/" + sessionId + "/messages", { text: "核对 SearXNG 官方文档" });
    while ((await json<{ busySessionIds: string[] }>("snapshot")).busySessionIds.includes(sessionId))
      await delay(50, undefined, { signal });
    const sources = await json<WebSource[]>("web-access/sources?" + new URLSearchParams(scope));
    assert(sources.some(row => row.tool === "web_fetch" && row.url === url && row.title.includes("SearXNG")));
    assert(sources.some(row => row.tool === "web_search" && row.provider === "exa-mcp" && row.retrievedAt),
      "Exa 未返回有效来源，请检查公网连接及共享配额");
    assert.match(messages.at(-1)!, /Search API/i);
    console.log("已验证包内公网搜索、文档正文及来源，检索记录数", sources.length);
  }
  for (const mode of ["shell", "pi", "pi-chat"]) {
    const profile = mode === "shell" ? "shell" : "pi";
    if (mode === "pi-chat") {
      const agent = join(data, "engine", "terminal-pi", projectId);
      assert(existsSync(agent));
      writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: {
        localcheck: { baseUrl: "http://127.0.0.1:" + addr.port, api: "anthropic-messages",
          apiKey: "independent-test-token", models: [{ id: "tui-fixture" }] },
      } }));
      writeFileSync(join(agent, "settings.json"), JSON.stringify({
        defaultProvider: "localcheck", defaultModel: "tui-fixture", cacheWarming: "off",
      }));
    }
    const { id } = await json<TerminalHandle>("terminal/open", {
      scope, profile, size: { cols: 100, rows: 28 }, taskId: null, revision: 0, confirmed: true,
    });
    if (profile === "shell") await json("terminal/control", { id, scope, sequence: 1, data: "pwd\r" });
    let cursor = 0;
    let screen = "";
    const waitFor = async (match: () => boolean) => {
      while (!match()) {
        const next = await json<TerminalOutput>("terminal/read", { id, scope, cursor });
        screen += stripVTControlCharacters(next.output);
        cursor = next.cursor;
        if (next.exit && !match()) throw new Error(mode + " 退出 " + screen.slice(-320));
      }
    };
    if (mode === "pi-chat") {
      await waitFor(() => (screen.includes("tui-fixture") && screen.includes("interrupt")) || screen.includes("No models"));
      assert(screen.includes("tui-fixture"), screen.slice(-540));
      assert.equal(tui.length, 0);
      await json("terminal/control", { id, scope, sequence: 1, data: "local verification" });
      // The terminal may coalesce a burst into one paste. Wait for the editor to echo before Enter.
      await waitFor(() => screen.includes("local verification"));
      await json("terminal/control", { id, scope, sequence: 2, data: "\r" });
      await waitFor(() => screen.includes("TUI_OK_4521"));
      assert.deepEqual(tui, [{ workbenchKey: false, helperKey: true, prompt: true, tools: 0 }]);
    } else if (mode === "pi") {
      await waitFor(() => /\/login|providers\.md|authentication|model available|No models|API key/i.test(screen));
    } else await waitFor(() => screen.includes(project));
    if (mode === "pi-chat") {
      // Closing the window can cancel an outstanding poll while the terminal is still running.
      for (;;) {
        const read = json<TerminalOutput>("terminal/read", { id, scope, cursor });
        const part = await Promise.race([read, delay(150, undefined, { signal })]);
        if (!part) {
          stop.abort();
          await assert.rejects(read, { name: "AbortError" });
          break;
        }
        assert(!part.exit);
        cursor = part.cursor;
      }
    } else await json("terminal/close", { id, scope });
    console.log("已验证打包终端", mode);
  }
} finally {
  child.stdin.end();
  const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const [code] = await exited;
  clearTimeout(force);
  output.close();
  model.closeAllConnections();
  model.close();
  const unlocked = !existsSync(join(data, "service.pid"));
  rmSync(root, { recursive: true, force: true });
  assert.equal(code, 0, "应用内服务未正常停止");
  assert(unlocked, "应用内服务未释放 PID");
  console.log("已验证中断终端读取后服务停止与清理");
}
