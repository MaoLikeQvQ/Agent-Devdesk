import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import type { MediaScope, MediaSession } from "@agent-devdesk/contracts";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

const prompt = "画一个蓝色矩形";
const apiKey = "fixture-chat-connection-key";
const headers = { origin: "tauri://localhost", authorization: "Bearer media-test" };

function completion(tool?: string, args: object = {}) {
  const delta = tool ? { tool_calls: [{
    index: 0, id: "call_" + tool, type: "function", function: { name: tool, arguments: JSON.stringify(args) },
  }] } : { content: "图片已生成" };
  const packet = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
    id: "chat-fixture", object: "chat.completion.chunk", model: "fixture",
    choices: [{ index: 0, delta, finish_reason }],
  }) + "\n\n";
  return packet({ role: "assistant", ...delta }, null) + packet({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n";
}

for (const mode of ["workspace", "Git"]) {
  test(mode + " Main selects a discovered image model from its own connection and waits for approval", async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "devdesk-media-catalog-")));
    const data = join(root, "data"), path = join(root, "project");
    mkdirSync(data);
    if (mode === "Git") execFileSync("git", ["init", "--quiet", "-b", "main", path]);
    else mkdirSync(path);
    const png = await sharp({ create: { width: 12, height: 8, channels: 4, background: "blue" } }).png().toBuffer();
    const lists: string[] = [], generations: object[] = [];
    const selected = mode === "Git" ? "gpt-image-2.6" : "gpt-image-2.5";
    let catalog: { modelId: string; modelRef: string }[] = [];
    let receipt: { status: string; asset: { id: string } } | undefined;
    let failure: unknown;
    const provider = createServer(async (req, res) => {
      try {
        assert.equal(req.headers.authorization, "Bearer " + apiKey);
        res.setHeader("content-type", "application/json");
        if (req.method === "GET") {
          lists.push(req.url!);
          if (req.url === "/v1/models?client_version=cpa") return res.end(JSON.stringify({ models: [
            { slug: "fixture", visibility: "list" }, { slug: "gpt-image-2.6", visibility: "hide" },
            { slug: "gpt-image-2", visibility: "hide" },
          ] }));
          assert.equal(req.url, "/v1/models");
          return res.end(JSON.stringify({ data: [{ id: "gpt-image-2" }, { id: "gpt-image-2.5" }, { id: "gpt-5" }] }));
        }
        assert.equal(req.method, "POST");
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        if (req.url === "/v1/images/generations") {
          generations.push(body);
          return res.end(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
        }
        assert.equal(req.url, "/v1/chat/completions");
        res.setHeader("content-type", "text/event-stream");
        if (!body.tools?.length) return res.end(completion());
        const tools = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
        assert.ok(tools.includes("media_catalog") && tools.includes("generate_image"));
        const results = body.messages.filter((message: { role: string }) => message.role === "tool");
        if (!results.length) return res.end(completion("media_catalog"));
        const result = results.at(-1).content;
        assert.ok(!result.includes(apiKey) && !result.includes("127.0.0.1"));
        if (results.length === 1) {
          const directory = JSON.parse(result);
          catalog = directory.models;
          if (mode === "Git") {
            assert.deepEqual(directory.assets.map((file: { name: string; latestMessageImageIndex: number }) =>
              [file.name, file.latestMessageImageIndex]), [["z.png", 1], ["a.png", 2]]);
          }
          const choice = catalog.find(model => model.modelId === selected);
          assert.ok(choice?.modelRef, result);
          return res.end(completion("generate_image", { modelRef: choice.modelRef, prompt }));
        }
        receipt = JSON.parse(result);
        res.end(completion());
      } catch (error) {
        failure = error;
        res.writeHead(400).end();
      }
    }).listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
    const store = new Store(join(data, "data.sqlite"));
    const workflow = new Workflow(store, data);
    const app = createApi(workflow, "media-test");
    t.after(async () => {
      await app.close();
      await workflow.close();
      store.db.close();
      provider.closeAllConnections();
      provider.close();
      rmSync(root, { recursive: true, force: true });
    });
    async function post(url: string, payload: object = {}) {
      const response = await app.inject({ method: "POST", url, headers, payload });
      assert.ok(response.statusCode < 300, url + " " + response.body.slice(0, 400));
      return response;
    }
    // Neither Main may discover image models through the workspace's unrelated default.
    await post("/api/settings/connections", {
      name: "默认连接", protocol: "openai-completions", modelId: "other", apiKey: "other-key", baseUrl: baseUrl + "/other",
    });
    const connection = (await post("/api/settings/connections", {
      name: "本地测试", protocol: "openai-completions", modelId: "fixture", apiKey, baseUrl, contextWindow: 64000,
    })).json();
    const project = (await post("/api/projects", { path })).json();
    let scope: MediaScope;
    let busy: () => Promise<boolean>;
    if (mode === "Git") {
      const engine = (await post("/api/projects/" + project.id + "/engine")).json();
      await post("/api/v2/models/from-workspace", { connectionId: connection.id, expectedRevision: 0 });
      const base = "/api/v2/projects/" + engine.id;
      const session = (await post(base + "/sessions", { name: "绘图" })).json();
      scope = { projectId: engine.id, runtimeId: engine.runtimeId, sessionId: session.id };
      busy = async () => (await app.inject({ url: base + "/snapshot", headers })).json().busySessionIds.includes(session.id);
      const attachments = ["z.png", "a.png"].map(name => ({ name, mimeType: "image/png", data: png.toString("base64") }));
      await post(base + "/sessions/" + session.id + "/messages", { content: prompt, attachments });
    } else {
      const session = store.ensureMain(project.id);
      scope = { projectId: project.id, sessionId: session.id };
      busy = async () => workflow.discussions.busySessionIds().includes(session.id);
      await post("/api/sessions/" + session.id + "/preferences", { connectionId: connection.id });
      await post("/api/sessions/" + session.id + "/messages", { text: prompt });
    }
    const signal = AbortSignal.timeout(30_000);
    const media = workflow.capabilities!.media;
    while (!failure && !media.activity(scope).pending && await busy()) await delay(25, undefined, { signal });
    if (failure) throw failure;
    assert.deepEqual(lists.sort(), ["/v1/models", "/v1/models?client_version=cpa"]);
    assert.deepEqual(catalog.map(model => model.modelId).sort(), ["gpt-image-2", "gpt-image-2.5", "gpt-image-2.6"]);
    const pending = media.session(scope).jobs[0];
    assert.equal(pending?.status, "pending");
    assert.equal(pending.model?.modelId, selected);
    assert.equal(pending.sentCount, 0);
    assert.equal(generations.length, 0);
    await post("/api/media/confirm", { scope, id: pending.id });
    while (!failure && await busy()) await delay(25, undefined, { signal });
    if (failure) throw failure;
    assert.deepEqual(generations, [{ model: selected, prompt, n: 1 }]);
    const session = (await post("/api/media/session", { scope })).json<MediaSession>();
    const completed = session.jobs[0];
    assert.equal(completed.status, "succeeded", completed.error);
    assert.ok(completed.asset);
    assert.equal(receipt?.status, "succeeded");
    assert.equal(receipt.asset.id, completed.asset.id);
    assert.deepEqual(media.settings().models, []);
    assert.ok(!JSON.stringify(session).includes(apiKey));
    const file = await post("/api/media/file", { scope, id: completed.asset.id });
    assert.equal(file.headers["content-type"], "image/png");
    assert.deepEqual(await sharp(file.rawPayload).raw().toBuffer(), await sharp(png).raw().toBuffer());
  });
}
