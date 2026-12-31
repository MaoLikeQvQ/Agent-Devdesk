import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { mediaRequestSchema, type MediaApi, type MediaModelDraft, type MediaScope } from "@agent-devdesk/contracts";
import { prepareAttachments } from "../src/domain/attachments.js";
import { createApi } from "../src/http/api.js";
import { MediaService, type MediaUsage } from "../src/media/index.js";
import type { ImageConnection } from "../src/media/access.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

const png = (background: string, width = 20, height = 16) =>
  sharp({ create: { width, height, channels: 4, background } }).png().toBuffer();
const scope: MediaScope = { sessionId: "session", projectId: null };
const other: MediaScope = { sessionId: "other", projectId: null };
const key = "synthetic-image-fixture-key";
const synthetic = { modelId: "test-image", name: "Fixture", enabled: true, edit: true, apiKey: key };

async function fixture(t: TestContext, imageConnection?: () => ImageConnection | undefined) {
  const data = mkdtempSync(join(tmpdir(), "devdesk-media-"));
  const requests: { path: string; body: string; auth?: string }[] = [];
  const usage: MediaUsage[] = [];
  const red = (await png("red")).toString("base64"), blue = (await png("blue")).toString("base64");
  const provider = createServer(async (req, res) => {
    if (req.url?.startsWith("/v1/models")) {
      assert.equal(req.method, "GET");
      assert.equal(req.headers.authorization, "Bearer " + key);
      return res.end(JSON.stringify({ models: ["gpt-image-2.6", "gpt-image-2.5", "gpt-image-1"].map(slug =>
        ({ slug, visibility: "hide" })) }));
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = req.url!;
    requests.push({ path, body, auth: req.headers.authorization });
    if (body.includes("wait-for-abort")) return;
    if (body.includes("redirect")) return res.writeHead(307, { Location: "/forbidden" }).end();
    if (body.includes("failure")) return res.writeHead(429).end("Bearer " + key);
    if (body.includes("bad-image")) return res.end(JSON.stringify({ data: [{ b64_json: "bad", media_type: "image/png" }] }));
    const data = body.includes("blue-frame") ? blue : red;
    res.setHeader("Content-Type", "application/json");
    if (path.endsWith("/chat/completions")) return res.end(JSON.stringify({
      choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64," + data } }] } }],
    }));
    if (path.endsWith("/image")) return res.end(JSON.stringify({
      output: [{ type: "image", data, mimeType: "image/png" }],
    }));
    res.end(JSON.stringify({ data: [{ b64_json: data, media_type: "image/png" }], usage: { cost: 0.07 } }));
  }).listen(0, "127.0.0.1");
  if (!provider.listening) await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
  const create = () => new MediaService(data, { validate() {}, imageConnection, onUsage: entry => usage.push(entry) });
  const media = create();
  const save = (api: MediaApi, patch: Partial<MediaModelDraft> = {}) => media.configure({
    revision: media.settings().revision, action: "save", model: { ...synthetic, api, baseUrl, ...patch },
  }).models.at(-1)!;
  t.after(async () => {
    await media.close();
    provider.closeAllConnections();
    provider.close();
    rmSync(data, { recursive: true, force: true });
  });
  const tool = (name: string, input: object, signal?: AbortSignal) =>
    media.tools(scope).find(tool => tool.name === name)!.execute(name, input, signal, undefined, {} as never);
  return { media, create, save, requests, usage, data, baseUrl, red, blue, tool };
}

test("session discovery respects manual overrides, isolates references and rechecks the connection before sending", async t => {
  let selected: ImageConnection | undefined;
  const { media, baseUrl, save, requests } = await fixture(t, () => selected);
  const connection = selected = { connectionId: "chat", baseUrl, apiKey: key, protocol: "openai-responses" };
  const manual = save("openai-images", { modelId: "gpt-image-2.5" });
  save("openai-images", { modelId: "gpt-image-1", enabled: false });
  const tools = media.tools(scope, connection);
  const invoke = (name: string, args: object) => tools.find(item => item.name === name)!.execute(name, args, undefined, undefined, {} as never);
  const catalog = (await invoke("media_catalog", {})).details as { models: { modelId: string; modelRef: string }[] };
  assert.deepEqual(catalog.models.map(row => row.modelId).sort(), ["gpt-image-2.5", "gpt-image-2.6"]);
  assert.equal(catalog.models.find(row => row.modelId === "gpt-image-2.5")!.modelRef, manual.id);
  assert.doesNotMatch(JSON.stringify(catalog), /synthetic-image-fixture-key|127\.0\.0\.1/);
  assert.equal(media.settings().models.length, 2);
  const modelRef = catalog.models.find(row => row.modelId === "gpt-image-2.6")!.modelRef;
  assert.throws(() => media.create(other, { kind: "image", prompt: "draw", modelRef }), { code: "IMAGE_SELECTION" });
  media.prefer(scope, manual.id);
  await assert.rejects(invoke("generate_image", { prompt: "draw", modelRef }), { code: "IMAGE_PREFERRED" });
  media.prefer(scope);
  const pending = assert.rejects(invoke("generate_image", { prompt: "draw", modelRef }), /授权已变化/);
  const job = media.session(scope).jobs[0]!;
  assert.equal(job.status, "pending");
  assert.equal(job.model?.modelId, "gpt-image-2.6");
  assert.ok(!JSON.stringify(job).includes(key));
  selected = { ...connection, apiKey: "rotated" };
  assert.throws(() => media.confirm(scope, job.id), { code: "MEDIA_STALE" });
  await pending;
  assert.equal(requests.length, 0);
  assert.equal(media.session(scope).jobs[0]!.status, "cancelled");
});

test("Agent sees enabled image models only, honors the user's pin and waits for a single scoped approval", async t => {
  const { media, create, save, requests, usage, data, tool } = await fixture(t);
  assert.throws(() => media.create(scope, { kind: "image", prompt: "draw" }), { code: "NO_IMAGE_MODEL" });
  assert.ok(media.settings().presets.some(item => item.api === "openrouter-images"));
  const model = save("openrouter-images");
  const second = save("pi-image", { modelId: "pi-choice", edit: false });
  save("openrouter-chat-images", { enabled: false, modelId: "hidden" });
  assert.equal(statSync(join(data, "media", "media.sqlite")).mode & 0o077, 0);
  const catalog = JSON.stringify((await tool("media_catalog", {})).details);
  assert.ok(catalog.includes(model.id) && catalog.includes(second.id));
  assert.doesNotMatch(catalog, /hidden|synthetic-image-fixture-key|127\.0\.0\.1/);
  assert.doesNotMatch(JSON.stringify(media.settings()), /synthetic-image-fixture-key/);
  assert.throws(() => media.create(scope, { kind: "image", prompt: "draw" }), { code: "IMAGE_SELECTION" });
  assert.throws(() => media.create(scope, { kind: "image", prompt: key }), { code: "MEDIA_PRIVATE" });
  const picked = tool("generate_image", { modelRef: second.id, prompt: "selected by the agent" });
  const pending = media.session(scope).jobs[0]!;
  assert.equal(pending.initiatedBy, "agent");
  assert.equal(pending.model?.modelId, second.modelId);
  assert.equal(pending.status, "pending");
  assert.equal(pending.sentCount, 0);
  const competingStartup = create();
  await competingStartup.close();
  assert.equal(media.session(scope).jobs[0]!.status, "pending");
  assert.equal(requests.length, 0);
  assert.throws(() => media.confirm(other, pending.id), { code: "MEDIA_STALE" });
  media.cancel(scope, pending.id);
  await assert.rejects(picked, /取消.*请勿自动重试/);
  assert.equal(media.session(scope).jobs[0]!.status, "cancelled");
  media.prefer(scope, model.id);
  await assert.rejects(tool("generate_image", { modelRef: second.id, prompt: "draw" }), { code: "IMAGE_PREFERRED" });
  const run = tool("generate_image", { prompt: "draw", aspectRatio: "16:9", size: "1K" });
  const id = media.activity(scope).pending!;
  assert.equal(media.confirm(scope, id).status, "running");
  assert.throws(() => media.confirm(scope, id), { code: "MEDIA_STALE" });
  const details = (await run).details as { status: string; costUsd: number };
  assert.equal(details.status, "succeeded");
  assert.equal(details.costUsd, 0.07);
  assert.equal(usage[0]!.costUsd, 0.07);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.auth, "Bearer " + key);
  assert.equal(requests[0]!.path, "/v1/images");
  assert.deepEqual(JSON.parse(requests[0]!.body), {
    model: model.modelId, prompt: "draw", response_format: "b64_json", aspect_ratio: "16:9", resolution: "1K",
  });
});

test("catalog distinguishes older originals, recent results and edits and sends exactly the selected pixels", async t => {
  const { media, save, requests, tool, red, blue } = await fixture(t);
  const modelRef = save("openrouter-images").id;
  const catalog = async () => (await tool("media_catalog", {})).details as {
    latestResultAssetId: string; assetsTruncated: boolean;
    assets: { assetId: string; source: string; sourceIndex: number; kind?: string; editedFromAssetId?: string; originalAssetId?: string }[];
  };
  async function render(prompt: string, assetId?: string) {
    const pending = tool(assetId ? "edit_image" : "generate_image", { modelRef, prompt, ...(assetId && { assetId }) });
    const job = media.session(scope).jobs[0];
    assert.equal(job.status, "pending");
    assert.equal(job.sentCount, 0);
    media.confirm(scope, job.id);
    await pending;
    return media.session(scope).jobs[0].asset!.id;
  }
  const reference = () => {
    const images = JSON.parse(requests.at(-1)!.body).input_references;
    assert.equal(images.length, 1);
    return Buffer.from(images[0].image_url.url.split(",")[1], "base64");
  };
  const first = await render("private-original-prompt");
  const second = await render("blue-frame");
  const upload = await media.upload(scope, "other.png", blue);
  const foreign = await media.upload(other, "foreign.png", red);
  const before = await catalog();
  assert.equal(before.assets[0].assetId, second);
  assert.equal(before.latestResultAssetId, second);
  assert.equal(before.assets.find(row => row.source === "upload")?.assetId, upload.id);
  assert.ok(!JSON.stringify(before).includes(foreign.id));
  await assert.rejects(tool("edit_image", { modelRef, prompt: "edit", assetId: foreign.id }), { code: "MEDIA_ASSET" });
  assert.equal(requests.length, 2);
  const original = before.assets.find(row => row.source === "result" && row.sourceIndex === 1);
  assert.equal(original?.assetId, first);
  assert.equal(original.kind, "image");
  const edit = await render("blue-frame private-edit-prompt", original.assetId);
  assert.deepEqual(reference(), Buffer.from(red, "base64"));
  const revision = await render("continue", (await catalog()).latestResultAssetId);
  assert.deepEqual(reference(), Buffer.from(blue, "base64"));
  const after = await catalog();
  assert.doesNotMatch(JSON.stringify(after), /private-original-prompt|private-edit-prompt|synthetic-image-fixture-key/);
  assert.equal(after.latestResultAssetId, revision);
  assert.equal(after.assets[0].sourceIndex, 4);
  assert.equal(after.assets[0].kind, "edit");
  assert.equal(after.assets[0].editedFromAssetId, edit);
  assert.equal(after.assets[0].originalAssetId, first);

  for (let i = 0; i < 80; i++) await media.upload(scope, "extra.png", blue);
  const limited = await catalog();
  assert.equal(limited.assets.length, 80);
  assert.equal(limited.assetsTruncated, true);
  assert.equal(limited.assets[0].originalAssetId, first);
  assert.equal(limited.assets[0].editedFromAssetId, edit);
  const parent = media.session(scope).jobs.find(job => job.asset?.id === edit)!;
  media.remove(scope, parent.id, "job");
  const removed = await catalog();
  assert.equal(removed.assets[0].originalAssetId, undefined);
  assert.ok(!JSON.stringify(removed).includes(edit));
});

test("Pi image protocols and the explicit OpenAI compatibility route accept references without sending history", async t => {
  const { media, save, requests, blue } = await fixture(t);
  const original = await media.upload(scope, "private-original.png", blue);
  for (const [api, path] of [
    ["openrouter-images", "/v1/images"], ["openrouter-chat-images", "/v1/chat/completions"],
    ["pi-image", "/v1/image"], ["openai-images", "/v1/images/edits"],
  ] as const) {
    const selected = save(api);
    const job = media.create(scope, { kind: "edit", assetId: original.id, modelRef: selected.id, prompt: "draw red" });
    media.confirm(scope, job.job.id);
    const result = await job.done;
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.model?.api, api);
    assert.equal(result.sentCount, 1);
    assert.equal(result.piVersion, api === "openai-images" ? undefined : "1.11.0");
    assert.equal(result.encoderVersion, "0.34.5");
    assert.equal(result.costUsd, api === "openrouter-images" ? 0.07 : undefined);
    const request = requests.at(-1)!;
    assert.equal(request.path, path);
    assert.doesNotMatch(request.body, /private-original|synthetic-image-fixture-key|sessionId|projectId/);
    assert.match(request.body, /draw red/);
    if (api === "openai-images") assert.match(request.body, /name="image"; filename="reference.png"/);
    else assert.ok(request.body.includes(blue));
  }
  const legacy = media.create(scope, { kind: "image", modelRef: media.settings().models.at(-1)!.id, prompt: "legacy" });
  media.confirm(scope, legacy.job.id);
  assert.equal((await legacy.done).status, "succeeded");
  assert.equal(requests.at(-1)!.path, "/v1/images/generations");
  assert.equal(requests.length, 5);
  assert.equal(media.file(scope, original.id).bytes.toString("base64"), blue);
  assert.throws(() => media.file(other, original.id), { code: "MEDIA_MISSING" });
});

test("GIF output survives reopen, preserves durations and real frame changes, and remains session bound", async t => {
  const { media, create, red, requests, usage } = await fixture(t);
  const first = await media.upload(scope, "red.png", red);
  const second = await media.upload(scope, "blue.png", (await png("blue", 10, 11)).toString("base64"));
  const frames = [{ assetId: first.id, durationMs: 110 }, { assetId: second.id, durationMs: 250 }];
  const input = { kind: "gif" as const, loop: 3, frames };
  assert.throws(() => media.create(other, input), { code: "MEDIA_ASSET" });
  assert.equal(mediaRequestSchema.safeParse({ ...input, frames: frames.slice(1) }).success, false);
  assert.equal(mediaRequestSchema.safeParse({ ...input, frames: [...frames, { prompt: "x", durationMs: 23 }] }).success, false);
  const job = await media.create(scope, input).done;
  assert.equal(job.status, "succeeded", job.error);
  assert.equal(job.costUsd, 0);
  assert.equal(usage[0]!.provider, "local");
  const same = await media.create(scope, { ...input, frames: [frames[0]!, frames[0]!] }).done;
  assert.equal(same.status, "failed");
  assert.match(same.error!, /变化/);
  assert.equal(requests.length, 0);
  await media.close();
  const reopened = create();
  try {
    assert.equal(reopened.session(scope).jobs.length, 2);
    assert.equal(reopened.session({ ...scope, projectId: "other" }).jobs.length, 0);
    const { bytes } = reopened.file(scope, job.asset!.id);
    const image = sharp(bytes, { animated: true });
    const meta = await image.metadata();
    assert.equal(meta.pages, 2);
    assert.equal(meta.loop, 3);
    assert.deepEqual(meta.delay, [110, 250]);
    const pixels = await image.ensureAlpha().raw().toBuffer();
    assert.notDeepEqual(pixels.subarray(0, pixels.length / 2), pixels.subarray(pixels.length / 2));
    reopened.remove(scope, job.id, "job");
    assert.throws(() => reopened.file(scope, job.asset!.id), { code: "MEDIA_MISSING" });
    assert.equal(reopened.file(scope, first.id).asset.name, first.name);
  } finally { await reopened.close(); }
});

test("mixed GIF asks for the exact number of external frames and never forwards local-only frames", async t => {
  const { media, save, requests, red, tool } = await fixture(t);
  const model = save("openrouter-images");
  const first = await media.upload(scope, "local.png", red);
  const result = tool("generate_gif", { modelRef: model.id, loop: 0, frames: [
    { assetId: first.id, durationMs: 120 }, { prompt: "blue-frame", durationMs: 170 }, { prompt: "last", durationMs: 380 },
  ] });
  const pending = media.session(scope).jobs[0]!;
  assert.equal(pending.requestedCount, 2);
  assert.equal(requests.length, 0);
  media.confirm(scope, pending.id);
  await result;
  const job = media.session(scope).jobs[0]!;
  assert.equal(job.status, "succeeded", job.error);
  assert.equal(job.costUsd, 0.14);
  assert.equal(job.sentCount, 2);
  assert.equal(job.asset?.frames, 3);
  assert.equal(job.asset?.durationMs, 670);
  assert.equal(requests.length, 2);
  for (const request of requests) assert.ok(!request.body.includes(red));
});

test("revoke, stop and provider failure cannot leak keys, double-charge or trigger a fallback", async t => {
  const { media, save, usage, requests, tool } = await fixture(t);
  const model = save("openrouter-images");
  assert.throws(() => save("openrouter-images", { id: model.id, apiKey: undefined, baseUrl: "https://elsewhere.example/v1" }), { code: "IMAGE_KEY" });
  assert.throws(() => save("pi-image", { baseUrl: "http://unencrypted.example/v1" }), { code: "IMAGE_URL" });
  assert.throws(() => save("pi-image", { baseUrl: "https://host.example/v1?k=private" }), { code: "IMAGE_URL" });
  const first = media.create(scope, { kind: "image", prompt: "revoke" });
  save("openrouter-images", { id: model.id, apiKey: "new-fixture-key" });
  assert.equal((await first.done).status, "cancelled");
  assert.throws(() => media.confirm(scope, first.job.id), { code: "MEDIA_STALE" });
  assert.equal(requests.length, 0);
  await assert.rejects(media.upload(scope, "spoof.png", Buffer.from("<svg></svg>").toString("base64")), { code: "IMAGE_INVALID" });
  const failedTool = tool("generate_image", { prompt: "failure" });
  media.confirm(scope, media.activity(scope).pending!);
  await assert.rejects(failedTool, /HTTP 429/);
  assert.doesNotMatch(JSON.stringify(media.session(scope).jobs[0]), /synthetic-image-fixture-key/);
  for (const prompt of ["redirect", "bad-image"]) {
    const pending = media.create(scope, { kind: "image", prompt });
    media.confirm(scope, pending.job.id);
    const failed = await pending.done;
    assert.equal(failed.status, "failed");
    assert.equal(failed.sentCount, 1);
    assert.ok(!JSON.stringify(failed).includes(key));
    assert.equal(failed.asset, undefined);
  }
  assert.equal(requests.length, 3);
  const cancel = new AbortController();
  const call = tool("generate_image", { prompt: "wait-for-abort" }, cancel.signal);
  media.confirm(scope, media.activity(scope).pending!);
  const timeout = AbortSignal.timeout(10_000);
  while (requests.length < 4) await delay(10, undefined, { signal: timeout });
  cancel.abort();
  await assert.rejects(call, { name: "AbortError" });
  await media.close();
  assert.equal(usage.at(-1)!.status, "cancelled");
  assert.equal(requests.length, 4);
});

test("normal, ungrouped and Git Main routes enforce window, session, runtime and existing attachment ownership", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "devdesk-media-routes-")));
  const data = join(root, "data"), path = join(root, "project");
  mkdirSync(data);
  execFileSync("git", ["init", "--quiet", "-b", "main", path]);
  const store = new Store(join(data, "data.sqlite"));
  const workflow = new Workflow(store, data);
  const app = createApi(workflow, "test-token");
  t.after(async () => {
    await app.close();
    await workflow.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await app.ready();
  const headers = { origin: "tauri://localhost", authorization: "Bearer test-token" };
  const post = (url: string, payload: object = {}) => app.inject({ method: "POST", url, headers, payload });
  const send = (action: string, scope: MediaScope, extra: object = {}) => post("/api/media/" + action, { scope, ...extra });
  assert.equal((await app.inject("/api/media/settings")).statusCode, 401);
  const model = { ...synthetic, baseUrl: "http://127.0.0.1:1/v1", api: "openrouter-images" };
  const save = (origin: boolean, revision: number) => app.inject({
    method: "PUT", url: "/api/media/settings", headers: origin ? headers : { authorization: headers.authorization },
    payload: { action: "save", revision, model },
  });
  assert.equal((await save(false, 0)).statusCode, 403);
  const settings = await save(true, 0);
  assert.equal(settings.statusCode, 200, settings.body);
  assert.ok(!settings.body.includes(key));
  assert.equal((await save(true, 0)).statusCode, 409);
  const ungrouped = { projectId: null, sessionId: store.createSession(null).id };
  const project = await workflow.registerProject(path);
  const ordinary = { projectId: project.id, sessionId: store.ensureMain(project.id).id };
  const red = (await png("red")).toString("base64");
  const blue = (await png("blue")).toString("base64");
  const [reference] = store.saveAttachments(await prepareAttachments([{ name: "existing.png", data: red }]))!;
  store.chat(ordinary.sessionId, "user", "参考图", undefined, undefined, [reference!]);
  const files = (await send("session", ordinary)).json().assets;
  assert.equal(files[0].id, reference!.id);
  assert.equal((await send("file", ungrouped, { id: reference!.id })).statusCode, 404);
  assert.equal((await send("session", { ...ordinary, sessionId: ungrouped.sessionId })).statusCode, 409);
  const invoke = (scope: MediaScope, name: string, input: object) => {
    const main = workflow.capabilities!.prepare(scope, "main");
    t.after(() => main.close());
    const tool = main.tools.find(item => item.name === name);
    assert.ok(tool, name);
    return tool.execute(name, input, undefined, undefined, {} as never);
  };
  const recent = store.saveAttachments(await prepareAttachments([
    { name: "same.png", data: blue },
    { name: "unsupported.gif", data: (await sharp(Buffer.from(red, "base64")).gif().toBuffer()).toString("base64") },
    { name: "same.png", data: red },
  ]))!;
  store.chat(ordinary.sessionId, "user", "private-message", undefined, undefined, recent);
  const attachments = async () => (await invoke(ordinary, "media_catalog", {})).details as {
    assets: { assetId: string; source: string; latestMessageImageIndex?: number }[];
  };
  const current = await attachments();
  assert.deepEqual(current.assets.map(asset => [asset.source, asset.assetId, asset.latestMessageImageIndex]), [
    ["attachment", recent[0].id, 1], ["attachment", recent[2].id, 3], ["attachment", reference!.id, undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(current), /private-message/);
  store.chat(ordinary.sessionId, "user", "不带新附件");
  assert.ok((await attachments()).assets.every(asset => asset.latestMessageImageIndex === undefined));
  const edit = { assetId: reference!.id, prompt: "change" };
  assert.equal((await send("jobs", ordinary, { input: { kind: "edit", ...edit } })).statusCode, 404);
  const cancelled = assert.rejects(invoke(ordinary, "edit_image", edit), /取消/);
  const id = (await send("activity", ordinary)).json().pending;
  assert.ok(id);
  assert.equal((await app.inject({ method: "POST", url: "/api/media/confirm", headers: { authorization: headers.authorization },
    payload: { scope: ordinary, id } })).statusCode, 403);
  assert.equal((await send("confirm", ungrouped, { id })).statusCode, 409);
  assert.equal((await post("/api/projects/" + project.id + "/remove")).statusCode, 409);
  assert.equal((await post("/api/projects/" + project.id + "/engine")).statusCode, 409);
  assert.equal((await send("cancel", ordinary, { id })).statusCode, 200);
  await cancelled;
  const archived = assert.rejects(invoke(ungrouped, "generate_image", { prompt: "draw" }));
  const queued = (await send("activity", ungrouped)).json().pending;
  assert.ok(queued);
  await app.inject({ method: "PUT", url: "/api/sessions/" + ungrouped.sessionId + "/archive", headers, payload: { archived: true } });
  assert.equal((await send("confirm", ungrouped, { id: queued })).statusCode, 409);
  await archived;
  const engine = (await post("/api/projects/" + project.id + "/engine")).json();
  assert.ok(engine.runtimeId);
  const base = "/api/v2/projects/" + engine.id;
  const main = (await post(base + "/sessions", { name: "媒体" })).json();
  const live = { projectId: engine.id, runtimeId: engine.runtimeId, sessionId: main.id };
  assert.equal((await send("session", ordinary)).statusCode, 409);
  assert.equal((await send("session", { ...live, runtimeId: "stale" })).statusCode, 409);
  assert.equal((await send("file", live, { id: reference!.id })).statusCode, 404);
  const upload = async (data: string) => (await send("upload", live, { name: "frame.png", data })).json();
  const first = await upload(red), second = await upload(blue);
  await invoke(live, "generate_gif", {
    frames: [{ assetId: first.id, durationMs: 100 }, { assetId: second.id, durationMs: 180 }], loop: 0,
  });
  const completed = (await send("session", live)).json().jobs[0];
  assert.equal(completed.status, "succeeded");
  const result = await send("file", live, { id: completed.asset.id });
  assert.equal(result.headers["content-type"], "image/gif");
  assert.equal((await sharp(result.rawPayload, { animated: true }).metadata()).pages, 2);
  const state = (await post("/api/pi/state", { scope: live })).json();
  assert.equal(state.usage[0].tool, "generate_gif");
  const stopped = assert.rejects(invoke(live, "generate_image", { prompt: "must not run after project stop" }));
  const pending = (await send("activity", live)).json().pending;
  assert.ok(pending);
  assert.equal((await post(base + "/stop", { confirmed: true })).statusCode, 200);
  assert.equal((await send("confirm", live, { id: pending })).statusCode, 409);
  await stopped;
  const resumed = (await post(base + "/start")).json();
  assert.notEqual(resumed.runtimeId, live.runtimeId);
  const restored = await send("session", { ...live, runtimeId: resumed.runtimeId });
  assert.deepEqual(restored.json().jobs.map((item: { status: string }) => item.status), ["cancelled", "succeeded"]);
});
