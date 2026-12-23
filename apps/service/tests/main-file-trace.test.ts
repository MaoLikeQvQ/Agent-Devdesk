import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadSettings } from "../src/engine/config.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { Store as DesktopStore } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { waitFor } from "./fakes.js";
import { exec, tempDir, testConfig } from "./helpers.js";
import { anthropicTextResponse, anthropicToolResponse } from "./model-http.js";

it.each(["desktop", "project"])("retains safe tool targets in %s Main without publishing raw outputs", async entry => {
  const root = await tempDir();
  const config = testConfig(join(root, "project"), join(root, "data"), 4310);
  await mkdir(join(config.project, "src"), { recursive: true });
  await mkdir(config.dataDir);
  await exec("git", ["init", config.project]);
  await writeFile(join(config.project, "src/sample.txt"), "PRIVATE_FILE_BODY");
  let step = 0;
  const responses = [
    anthropicToolResponse("ls", {}),
    anthropicToolResponse("read", { path: "src/sample.txt" }),
    anthropicToolResponse("ls", { path: "src" }),
  ];
  let read = false;
  const provider = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    read ||= body.includes("PRIVATE_FILE_BODY");
    reply.writeHead(200, { "Content-Type": "text/event-stream" });
    reply.end(responses[step++] ?? anthropicTextResponse("已检查"));
  });
  let close: (() => Promise<void>) | undefined;
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") throw Error("No HTTP provider");
    const model = { baseUrl: "http://127.0.0.1:" + address.port, modelId: "fixture", apiKey: "offline-test" };
    const saved = await (async () => {
      if (entry === "project") {
        config.workspacePolicy = { tools: () => ["read", "grep", "ls", "find"] };
        await loadSettings(config);
        const store = new Store(":memory:");
        const runtime = new Runtime(config, store);
        close = async () => { await runtime.close(); store.close(); };
        runtime.factory.modelSettingsStore.save({ expectedRevision: 0, protocol: "anthropic", ...model });
        const id = store.renameSession(store.sessions()[0]!.id, "检查").id;
        await runtime.send(id, "查看目录和文件");
        await waitFor(() => !runtime.snapshot().busySessionIds.includes(id), 20000);
        expect(JSON.stringify(store.eventList())).not.toContain("PRIVATE_FILE_BODY");
        return store.messages(id).flatMap(message => message.replyActivity?.events.flatMap(e =>
          e.trace?.status === "completed" ? [e.trace] : []) ?? []);
      }
      const store = new DesktopStore(join(config.dataDir, "store.sqlite"));
      const workflow = new Workflow(store, config.dataDir);
      close = async () => { await workflow.close(); store.db.close(); };
      store.setModel({ protocol: "anthropic-messages", ...model });
      const project = store.saveProject({ id: randomUUID(), name: "示例", branch: "main", path: config.project });
      const id = store.ensureMain(project.id).id;
      workflow.discussions.message(id, "查看目录和文件");
      await waitFor(() => !workflow.discussions.busySessionIds().includes(id), 20000);
      expect(workflow.discussions.detail(id).error).toBeUndefined();
      return workflow.discussions.detail(id).messages.flatMap(message => message.activity?.trace ?? []);
    })();
    expect(read).toBe(true);
    expect(saved).toMatchObject([
      { name: "ls", path: ".", scope: "default" },
      { name: "read", path: "src/sample.txt" },
      { name: "ls", path: "src", scope: "explicit" },
    ]);
    expect(JSON.stringify(saved)).not.toContain("PRIVATE_FILE_BODY");
    expect(JSON.stringify(saved)).not.toContain(config.project);
  } finally {
    provider.closeAllConnections();
    provider.close();
    await close?.();
    await rm(root, { recursive: true, force: true });
  }
});
