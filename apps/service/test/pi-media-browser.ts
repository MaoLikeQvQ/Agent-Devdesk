// Run manually from apps/service with an isolated HOME. This fixture uses the actual workbench and local model doubles.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright";
import sharp from "sharp";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { anthropicTextResponse, anthropicToolResponse } from "../tests/model-http.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "devdesk-browser-")));
const evidence = realpathSync.native(mkdtempSync(join(process.env.MEDIA_OUTPUT || tmpdir(), "devdesk-media-evidence-")));
process.env.HOME = root;
process.env.PI_CODING_AGENT_DIR = join(root, "engine", "pi");
process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";
process.env.OPENSPEC_TELEMETRY = "0";
const web = resolve(import.meta.dirname, "../../web");
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const picture = (background: string) => sharp({ create: { background, width: 160, height: 128, channels: 4 } }).png().toBuffer();
const red = await picture("red"), blue = await picture("blue");
const observed: string[] = [];
let chatTurn = 0;
const mock = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const data = JSON.parse(body);
  if (req.url === "/v1/images") {
    const edit = !!data.input_references?.[0]?.image_url.url;
    observed.push(edit ? "edit" : "image");
    const result = edit ? blue : red;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ b64_json: result.toString("base64"), media_type: "image/png" }], usage: { cost: 0.03 } }));
    return;
  }
  res.setHeader("content-type", "text/event-stream");
  if (!data.tools?.some((tool: { name: string }) => tool.name === "generate_image")) {
    res.end(anthropicTextResponse("图片测试"));
    return;
  }
  chatTurn++;
  if (chatTurn === 1) res.end(anthropicToolResponse("media_catalog", {}));
  else if (chatTurn === 2) {
    if (!body.includes("local-image")) observed.push("catalog-missing");
    res.end(anthropicToolResponse("generate_image", { prompt: "绘制红色矩形", modelRef: "local-image" })
      .replaceAll("toolu_fixture", "toolu_generate"));
  } else {
    if (!body.includes("succeeded")) observed.push("result-missing");
    res.end(anthropicTextResponse("已生成红色矩形"));
  }
}).listen(0, "127.0.0.1");
if (!mock.listening) await once(mock, "listening");
const address = mock.address();
assert.ok(address && typeof address !== "string");
const host = "http://127.0.0.1:" + address.port;
const store = new Store(join(root, "data.sqlite"));
store.setModel({ protocol: "anthropic-messages", baseUrl: host, modelId: "test-model", apiKey: "fixture-chat" });
const workflow = new Workflow(store, root);
const app = createApi(workflow);
const api = await app.listen({ host: "127.0.0.1", port: 0 });
const vite = await import(pathToFileURL(join(web, "node_modules/vite/dist/node/index.js")).href);
const client = await vite.createServer({
  root: web, configFile: join(web, "vite.config.ts"), cacheDir: join(root, "vite"), logLevel: "error",
  server: { host: "127.0.0.1", port: 1420, strictPort: true, hmr: false, proxy: { "/api": api } },
});
const browser = await chromium.launch({ headless: true, executablePath: existsSync(chrome) ? chrome : undefined });
const errors: string[] = [];
async function visit(dark = false) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(12_000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if (response.url().includes("/api/media/") && response.status() >= 400)
      errors.push(response.url() + " " + response.status());
  });
  if (dark) await page.addInitScript(() => localStorage.setItem("agent-devdesk-theme", "dark"));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:1420\/)/, route => route.abort());
  await page.goto("http://127.0.0.1:1420/");
  await page.getByRole("button", { name: "新建会话", exact: true }).first().click();
  await page.getByRole("button", { name: "图片与 GIF", exact: true }).click();
  return page;
}
const shot = async (page: Page, name: string) => {
  const panel = page.locator(".media-dialog");
  await panel.screenshot({ path: join(evidence, name + ".png") });
  assert.equal(await panel.evaluate(el => el.scrollWidth > el.clientWidth + 1
    || Array.from(el.querySelectorAll(".media-body")).some(body => body.scrollWidth > body.clientWidth + 1)), false);
};
try {
  await client.listen();
  console.log("Media verification artifacts", evidence);
  const page = await visit();
  const dialog = page.locator(".media-dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true }).first();
  const field = (name: string) => dialog.getByRole("textbox", { name, exact: true });
  await button("图片模型").click();
  await button("添加模型").click();
  await field("显示名称").fill("本机模拟图片");
  await field("API 基础地址").fill(host + "/v1");
  await field("模型 ID").fill("local-image");
  await dialog.getByRole("checkbox", { name: "支持参考图" }).click();
  await button("保存图片模型").click();
  await dialog.getByText("本机模拟图片", { exact: true }).waitFor();
  await shot(page, "models");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await page.locator(".media-trigger").evaluate(button => button === document.activeElement));
  const message = page.getByRole("textbox", { name: "发送消息" });
  await message.fill("请生成一个红色矩形");
  await message.press("Enter");
  await button("确认发送").waitFor();
  assert.equal(chatTurn, 2);
  assert.deepEqual(observed, []);
  await shot(page, "confirm");
  await button("确认发送").click();
  await dialog.locator(".media-result img").first().waitFor();
  await shot(page, "generated");
  assert.deepEqual(observed, ["image"]);
  await button("创作").click();
  await button("编辑图片").click();
  await field("修改要求").fill("将红色改为蓝色");
  await dialog.getByRole("button", { name: /^选择参考图/ }).first().click();
  await button("检查发送内容").click();
  await button("确认发送").waitFor();
  await shot(page, "edit-review");
  assert.deepEqual(observed, ["image"]);
  await button("确认发送").click();
  await dialog.locator('.media-job[data-status="succeeded"] .media-result img').nth(1).waitFor();
  assert.deepEqual(observed, ["image", "edit"]);
  await button("创作").click();
  await button("制作 GIF").click();
  const frames = dialog.getByRole("button", { name: /^添加帧 / });
  await frames.nth(0).click();
  await frames.nth(1).click();
  await dialog.getByRole("spinbutton", { name: "第 1 帧时长（毫秒）" }).fill("180");
  await dialog.getByRole("spinbutton", { name: "第 2 帧时长（毫秒）" }).fill("230");
  await shot(page, "frames");
  await button("合成 GIF").click();
  const gif = dialog.locator(".media-job").first();
  await gif.getByText(/2 帧 · 410 毫秒/).waitFor();
  const first = await gif.locator("img").screenshot();
  const deadline = Date.now() + 6000;
  let animated = false;
  while (Date.now() < deadline && !animated) animated = !(await gif.locator("img").screenshot()).equals(first);
  assert.equal(animated, true, "GIF did not animate");
  const saving = page.waitForEvent("download");
  await gif.getByText("下载成品").click();
  const download = await saving;
  const file = join(evidence, "downloaded.gif");
  await download.saveAs(file);
  const metadata = await sharp(file, { animated: true }).metadata();
  assert.deepEqual(metadata.delay, [180, 230]);
  assert.equal(metadata.loop, 0);
  assert.equal(metadata.pages, 2);
  assert.deepEqual(observed, ["image", "edit"]);
  await shot(page, "history");
  await page.close();
  const narrow = await visit(true);
  await narrow.setViewportSize({ width: 390, height: 760 });
  const panel = narrow.locator(".media-dialog");
  await panel.getByRole("button", { name: "制作 GIF" }).click();
  assert.equal(await panel.locator(".media-tile").count(), 0);
  await panel.locator('input[type="file"]').setInputFiles([
    { name: "a.png", mimeType: "image/png", buffer: red }, { name: "b.png", mimeType: "image/png", buffer: blue },
  ]);
  await panel.locator(".media-frame").nth(1).waitFor();
  await shot(narrow, "dark-narrow");
  await panel.getByRole("button", { name: "合成 GIF" }).click();
  await panel.getByText(/2 帧 · 800 毫秒/).waitFor();
  await panel.getByRole("button", { name: "创作" }).click();
  await panel.getByRole("textbox", { name: "画面描述" }).fill("取消这次生成");
  await panel.getByRole("button", { name: "检查发送内容" }).click();
  await panel.getByRole("button", { name: "取消", exact: true }).click();
  await panel.getByText("已取消", { exact: true }).waitFor();
  await panel.getByText("未向图片服务发送请求。", { exact: true }).waitFor();
  assert.deepEqual(observed, ["image", "edit"]);
  assert.equal(chatTurn, 3);
  assert.deepEqual(errors, []);
  writeFileSync(join(evidence, "result.json"), JSON.stringify({ chatTurn, observed, animated, delay: metadata.delay, errors }, null, 2));
  console.log("Passed media browser flow", { chatTurn, observed, animated, delay: metadata.delay });
} catch (error) {
  for (const page of browser.contexts().flatMap(context => context.pages())) {
    await page.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
    console.error((await page.locator("body").innerText()).slice(-1200));
  }
  console.error({ chatTurn, observed, errors });
  throw error;
} finally {
  await browser.close();
  app.server.closeAllConnections();
  client.httpServer?.closeAllConnections();
  await Promise.all([client.close(), app.close()]);
  await workflow.close();
  store.db.close();
  mock.closeAllConnections();
  mock.close();
  rmSync(root, { recursive: true, force: true });
}
