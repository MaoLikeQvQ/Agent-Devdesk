// Run manually from apps/service with an isolated HOME. This fixture uses the actual workbench and local model doubles.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Locator, type Page } from "playwright";
import sharp from "sharp";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { anthropicTextResponse, anthropicToolResponse } from "../tests/model-http.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "devdesk-browser-")));
const projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), "devdesk-reply-files-")));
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
const referencePrompt = "检查 src/demo.ts:12 和 result.png";
const referenceReply = [
  "查看[入口](src/demo.ts#L44-L49)、`src/demo.ts:72:3`，另见src/demo.ts:12和result.png。",
  "https://example.org/guide",
  "```text\nsrc/demo.ts:17\n```",
].join("\n\n");
let chatTurn = 0;
let action: "generate_image" | "edit_image" | "generate_gif" = "generate_image";
let prompt = "";
let imageResponse: Promise<void> | undefined;
const mock = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const data = JSON.parse(body);
  if (req.url === "/v1/images") {
    const edit = !!data.input_references?.[0]?.image_url.url;
    observed.push(edit ? "edit" : "image");
    await imageResponse;
    const result = edit ? blue : red;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ b64_json: result.toString("base64"), media_type: "image/png" }], usage: { cost: 0.03 } }));
    return;
  }
  res.setHeader("content-type", "text/event-stream");
  if (body.includes(referencePrompt)) {
    res.end(anthropicTextResponse(referenceReply));
    return;
  }
  if (!data.tools?.some((tool: { name: string }) => tool.name === "generate_image")) {
    res.end(anthropicTextResponse("图片测试"));
    return;
  }
  chatTurn++;
  const reply = (name: string, input: object) => res.end(anthropicToolResponse(name, input)
    .replaceAll("toolu_fixture", "toolu_" + chatTurn));
  if (chatTurn % 3 === 1) return reply("media_catalog", {});
  if (chatTurn % 3 === 2) {
    const content = data.messages.at(-1).content[0].content;
    const catalog = JSON.parse(typeof content === "string" ? content : content[0].text);
    const modelRef = catalog.models.find((model: { modelId: string }) => model.modelId === "local-image")?.modelRef;
    if (!modelRef) observed.push("catalog-missing");
    if (action === "generate_image") return reply(action, { modelRef, prompt });
    if (action === "edit_image") return reply(action, { modelRef, prompt, assetId: catalog.assets[0].assetId });
    return reply(action, { loop: 0, frames: [
      { assetId: catalog.assets[1].assetId, durationMs: 180 },
      { assetId: catalog.assets[0].assetId, durationMs: 230 },
    ] });
  }
  if (!body.includes("succeeded") && !body.includes("取消")) observed.push("result-missing");
  res.end(anthropicTextResponse("处理结束 " + chatTurn));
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
  page.setDefaultNavigationTimeout(60_000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    if ((response.url().includes("/api/media/") || response.url().includes("/browse/preview")) && response.status() >= 400)
      errors.push(response.url() + " " + response.status());
  });
  if (dark) await page.addInitScript(() => localStorage.setItem("agent-devdesk-theme", "dark"));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:1420\/)/, route => route.abort());
  await page.goto("http://127.0.0.1:1420/");
  await page.getByRole("button", { name: "新建会话 · 未分组", exact: true }).click();
  await openMedia(page);
  return page;
}
async function openMedia(page: Page) {
  const tools = page.getByRole("button", { name: "工具", exact: true });
  if (await tools.getAttribute("aria-expanded") === "false") await tools.click();
  await page.getByRole("button", { name: "图片与 GIF", exact: true }).click();
}
const shot = async (page: Page, name: string) => {
  const panel = page.locator(".media-dialog");
  await panel.screenshot({ path: join(evidence, name + ".png") });
  assert.equal(await panel.evaluate(el => el.scrollWidth > el.clientWidth + 1
    || Array.from(el.querySelectorAll(".media-body")).some(body => body.scrollWidth > body.clientWidth + 1)), false);
};
async function closeMedia(page: Page) {
  await page.keyboard.press("Escape");
  await page.locator(".media-dialog").waitFor({ state: "hidden" });
  if (!chatTurn) await page.locator(".media-trigger:focus").waitFor();
}
async function ask(page: Page, name: typeof action, text: string) {
  action = name;
  prompt = text;
  await closeMedia(page);
  const message = page.getByRole("textbox", { name: "发送消息" });
  await message.fill(text);
  await message.press("Enter");
}
function reply(page: Page, turn: number) {
  return page.locator(".message-assistant").filter({ has: page.getByText("处理结束 " + turn, { exact: true }) });
}
async function imageColor(image: Locator) {
  await image.waitFor();
  return image.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
  });
}
async function inlineImage(page: Page, turn: number, rgb?: number[]) {
  const result = reply(page, turn).locator(".inline-media");
  const open = result.locator("button.inline-media-open");
  const image = open.locator("img");
  await result.scrollIntoViewIfNeeded();
  const color = await imageColor(image);
  await reply(page, turn).locator(".inline-media-progress").waitFor({ state: "hidden" });
  assert.equal(await result.locator('button, a, [role="toolbar"]').count(), 1);
  assert.equal(await open.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
  assert.equal((await result.innerText()).trim(), "");
  if (rgb) assert.deepEqual(color, rgb);
  return image;
}
async function checkImagePreview(page: Page, image: Locator, name: string, rgb?: number[]) {
  const width = await image.evaluate(el => el.clientWidth);
  await image.click();
  const preview = page.locator(".attachment-preview img");
  const color = await imageColor(preview);
  assert.ok(await preview.evaluate(el => el.clientWidth) > width);
  assert.equal(await page.locator(".attachment-preview a").count(), 0);
  if (rgb) assert.deepEqual(color, rgb);
  else await assertAnimated(preview);
  await page.screenshot({ path: join(evidence, name + "-preview.png") });
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await image.waitFor();
}
async function checkProgress(progress: Locator) {
  await progress.locator(".spinner").waitFor();
  assert.doesNotMatch(await progress.innerText(), /\d\s*[%％]/);
}
async function confirmImage(page: Page, turn: number, rgb: number[]) {
  const editing = action === "edit_image";
  const name = editing ? "edit" : "generate";
  const dialog = page.locator(".media-dialog");
  const answer = reply(page, turn);
  const file = "http://127.0.0.1:1420/api/media/file";
  // Hold the model and the file independently so neither loading state depends on network timing.
  const model = Promise.withResolvers<void>();
  const download = Promise.withResolvers<void>();
  imageResponse = model.promise;
  try {
    const [confirmation] = await Promise.all([
      page.waitForResponse("**/api/media/confirm"),
      dialog.getByRole("button", { name: "确认发送", exact: true }).click(),
    ]);
    assert.ok(confirmation.ok());
    await dialog.waitFor({ state: "hidden" });
    const progress = page.locator(".message-stream .inline-media-progress")
      .filter({ hasText: editing ? "正在编辑图片" : "正在生成图片" });
    await checkProgress(progress);
    await page.screenshot({ path: join(evidence, name + "-progress.png") });
    if (!editing) {
      await openMedia(page);
      await dialog.locator('.media-job[data-status="running"]').waitFor();
      await closeMedia(page);
      await checkProgress(progress);
    }
    await page.route(file, async route => {
      await download.promise;
      await route.continue();
    });
    const requested = page.waitForRequest(file);
    model.resolve();
    await requested;
    await checkProgress(answer.locator(".inline-media-progress"));
    assert.equal(await answer.locator(".inline-media img").count(), 0);
    await page.screenshot({ path: join(evidence, name + "-loading.png") });
  } finally {
    model.resolve();
    imageResponse = undefined;
    download.resolve();
    await page.unroute(file);
  }
  const image = await inlineImage(page, turn, rgb);
  await page.locator(".message .inline-media-progress").waitFor({ state: "hidden" });
  assert.equal(await dialog.isVisible(), false);
  await page.screenshot({ path: join(evidence, name + "-result.png") });
  await checkImagePreview(page, image, name, rgb);
  await openMedia(page);
}
async function assertAnimated(image: Locator) {
  const first = await image.screenshot();
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (!(await image.screenshot()).equals(first)) return;
  }
  assert.fail("GIF did not animate");
}
async function gifFromChat(page: Page) {
  const expected = chatTurn + 3;
  await ask(page, "generate_gif", "按先后顺序把两张图片制成 GIF，每帧分别显示 180 和 230 毫秒");
  const image = await inlineImage(page, expected);
  await assertAnimated(image);
  await page.screenshot({ path: join(evidence, "inline-gif-" + expected + ".png") });
  await checkImagePreview(page, image, "gif-" + expected);
  await openMedia(page);
  const gif = page.locator(".media-job").first();
  await gif.getByText(/2 帧 · 410 毫秒/).waitFor();
  return gif;
}
async function checkReplyLinks(page: Page) {
  mkdirSync(join(projectDir, "src"));
  const source = Array.from({ length: 90 }, (_, i) => "export const n" + (i + 1) + " = " + (i + 1));
  writeFileSync(join(projectDir, "src/demo.ts"), source.join("\n"));
  writeFileSync(join(projectDir, "result.png"), red);
  await workflow.registerProject(projectDir, "引用预览");
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.reload();
  await page.locator(".sidebar-project-line").filter({ hasText: "引用预览" }).hover();
  await page.getByRole("button", { name: "在 引用预览 中新建会话", exact: true }).click();
  const input = page.getByRole("textbox", { name: "向项目助手提问" });
  await input.fill(referencePrompt);
  await input.press("Enter");
  const answer = page.locator(".message-assistant");
  await answer.locator("pre").getByText("src/demo.ts:17", { exact: true }).waitFor();
  assert.equal(await page.locator(".message-user .reply-link, pre .reply-link").count(), 0);
  const files = answer.locator("button.reply-link");
  assert.deepEqual(await files.allTextContents(), ["入口", "src/demo.ts:72:3", "src/demo.ts:12", "result.png"]);
  const external = answer.locator("a.reply-link");
  assert.equal(await external.getAttribute("href"), "https://example.org/guide");
  await external.click({ trial: true });
  const colors = await answer.locator(".reply-link").evaluateAll(nodes => nodes.map(node => getComputedStyle(node).color));
  for (const color of colors) {
    const [red, green, blue] = color.match(/\d+/g)!.map(Number);
    assert.ok(blue > red && blue > green, "Expected a blue reference, got " + color);
  }
  await page.screenshot({ path: join(evidence, "reply-links.png") });
  const modal = page.locator(".reply-file-modal");
  for (const [i, line] of [44, 72, 12].entries()) {
    await files.nth(i).click();
    await modal.locator(".cm-activeLine").filter({ hasText: source[line - 1] }).waitFor();
    if (!i) await page.screenshot({ path: join(evidence, "reply-code.png") });
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
  }
  await files.last().click();
  const preview = modal.locator("img");
  await preview.waitFor();
  assert.deepEqual(await preview.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  }), [160, 128]);
  await page.screenshot({ path: join(evidence, "reply-image.png") });
  await page.keyboard.press("Escape");
  await modal.waitFor({ state: "hidden" });
}
try {
  await client.listen();
  console.log("Media verification artifacts", evidence);
  const page = await visit();
  const dialog = page.locator(".media-dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true }).first();
  const field = (name: string) => dialog.getByRole("textbox", { name, exact: true });
  await dialog.getByText(/暂无记录/).waitFor();
  assert.equal(await button("创作").count(), 0);
  assert.equal(await field("画面描述").count(), 0);
  await button("图片模型").click();
  await button("添加模型").click();
  await field("显示名称").fill("本机模拟图片");
  await field("API 基础地址").fill(host + "/v1");
  await field("模型 ID").fill("local-image");
  await dialog.getByRole("checkbox", { name: "支持参考图" }).click();
  await button("保存图片模型").click();
  await dialog.getByText("本机模拟图片", { exact: true }).waitFor();
  await shot(page, "models");
  await ask(page, "generate_image", "请生成一个红色矩形");
  await button("确认发送").waitFor();
  assert.equal(chatTurn, 2);
  assert.deepEqual(observed, []);
  await shot(page, "confirm");
  await confirmImage(page, 3, [255, 0, 0]);
  await dialog.locator(".media-result img").first().waitFor();
  await shot(page, "generated");
  assert.deepEqual(observed, ["image"]);
  await ask(page, "edit_image", "将红色改为蓝色");
  await button("确认发送").waitFor();
  const reference = dialog.locator('.media-job[data-status="pending"] .media-result img');
  assert.deepEqual(await imageColor(reference), [255, 0, 0]);
  await shot(page, "edit-review");
  assert.deepEqual(observed, ["image"]);
  await confirmImage(page, 6, [0, 0, 255]);
  await dialog.locator('.media-job[data-status="succeeded"] .media-result img').nth(1).waitFor();
  assert.deepEqual(observed, ["image", "edit"]);
  const gif = await gifFromChat(page);
  await assertAnimated(gif.locator("img"));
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
  await page.reload();
  await page.locator(".sidebar-recent .sidebar-session").click();
  await inlineImage(page, 3, [255, 0, 0]);
  await inlineImage(page, 6, [0, 0, 255]);
  await assertAnimated(await inlineImage(page, 9));
  assert.equal(await page.locator(".message .inline-media img").count(), 3);
  await openMedia(page);
  const edited = dialog.locator(".media-job").filter({ hasText: "编辑图片" });
  await edited.getByText("删除记录及成品").click();
  await edited.getByText("确认移除").click();
  await edited.waitFor({ state: "detached" });
  await closeMedia(page);
  await reply(page, 6).locator(".inline-media img").waitFor({ state: "detached" });
  assert.equal(await page.locator(".message .inline-media img").count(), 2);
  await page.close();
  const narrow = await visit(true);
  await narrow.setViewportSize({ width: 390, height: 760 });
  const panel = narrow.locator(".media-dialog");
  await panel.getByRole("button", { name: "本会话素材" }).click();
  assert.equal(await panel.locator(".media-tile").count(), 0);
  await panel.locator('input[type="file"]').setInputFiles([
    { name: "a.png", mimeType: "image/png", buffer: red }, { name: "b.png", mimeType: "image/png", buffer: blue },
  ]);
  await panel.locator(".media-tile").nth(1).waitFor();
  await shot(narrow, "dark-narrow");
  await gifFromChat(narrow);
  await ask(narrow, "generate_image", "请画一个黄色矩形");
  await panel.getByRole("button", { name: "取消", exact: true }).click();
  await panel.getByText("已取消", { exact: true }).waitFor();
  await panel.getByText("未向图片服务发送请求。", { exact: true }).waitFor();
  assert.deepEqual(observed, ["image", "edit"]);
  await narrow.locator(".conversation").getByText("处理结束 15", { exact: true }).waitFor();
  await closeMedia(narrow);
  assert.equal(await reply(narrow, 15).locator(".inline-media, .inline-media-progress").count(), 0);
  assert.equal(await narrow.locator(".message .inline-media img").count(), 1);
  await checkReplyLinks(narrow);
  assert.equal(chatTurn, 15);
  assert.deepEqual(errors, []);
  const result = { chatTurn, observed, animated: true, delay: metadata.delay, errors };
  writeFileSync(join(evidence, "result.json"), JSON.stringify(result, null, 2));
  console.log("Passed media browser flow", result);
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
  rmSync(projectDir, { recursive: true, force: true });
}
