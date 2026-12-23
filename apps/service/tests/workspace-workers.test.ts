import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadSettings } from "../src/engine/config.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { workspaceWorkerTools, type WorkspaceJob } from "../src/engine/workspace-workers.js";
import { SessionEditing } from "../src/workspace/session-edits.js";
import { Store as DesktopStore } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";
import { waitFor } from "./fakes.js";
import { exec, tempDir, testConfig } from "./helpers.js";
import { anthropicTextResponse, anthropicToolResponse } from "./model-http.js";

const assignments = [
  { name: "接口", paths: ["api.ts"], goal: "private-implementation-A" },
  { name: "页面", paths: ["page.ts"], goal: "private-implementation-B" },
];

// Use the SDK on both sides of the delegation with a loopback provider. The
// first two child requests deliberately have to overlap to make progress.
it.each(["desktop", "project"])("shares the current checkout with bounded workers from %s Main", async entry => {
  const root = await tempDir();
  const config = testConfig(join(root, "project"), join(root, "data"), 4310);
  await mkdir(config.project);
  await mkdir(config.dataDir);
  await exec("git", ["init", config.project]);
  await writeFile(join(config.project, "AGENTS.md"), "parent-constraint-marker");
  await writeFile(join(config.project, "api.ts"), "// user edit\nexport const n = 1;");
  const main: string[] = [], children: string[] = [];
  const both = Promise.withResolvers<void>();
  let a = 0, b = 0;
  const provider = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const names: string[] = JSON.parse(body).tools?.map((t: { name: string }) => t.name) ?? [];
    let response = anthropicTextResponse("检查完成");
    if (names.includes("delegate_workspace_worker")) {
      main.push(body);
      if (main.length === 1) response = anthropicToolResponse("delegate_workspace_worker", { workers: assignments });
    } else if (names.includes("read_project")) {
      children.push(body);
      if (children.length === 2) both.resolve();
      await both.promise;
      if (body.includes(assignments[0]!.goal)) {
        if (++a === 1) response = anthropicToolResponse("read_project", { path: "api.ts" });
        else if (a === 2) response = anthropicToolResponse("session_edit", { path: "api.ts", oldText: "n = 1", newText: "n = 2" });
        else response = anthropicTextResponse('{"status":"completed","summary":"接口已修改"}');
      } else {
        if (++b === 1) response = anthropicToolResponse("session_create", { path: "escape.ts", content: "forbidden" });
        else if (b === 2) response = anthropicToolResponse("session_create", { path: "page.ts", content: "page" });
        else response = anthropicTextResponse('{"status":"completed","summary":"页面已创建"}');
      }
    }
    reply.writeHead(200, { "Content-Type": "text/event-stream" });
    reply.end(response);
  });
  let close: (() => Promise<void>) | undefined;
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") throw Error("No HTTP provider");
    const model = { baseUrl: "http://127.0.0.1:" + address.port, modelId: "fixture", apiKey: "offline-test" };
    const text = "parent-message-marker";
    const run = await (async () => {
      if (entry === "project") {
        await loadSettings(config);
        const store = new Store(":memory:");
        const runtime = new Runtime(config, store);
        close = async () => { await runtime.close(); store.close(); };
        runtime.factory.modelSettingsStore.save({ expectedRevision: 0, protocol: "anthropic", ...model });
        const id = store.renameSession(store.sessions()[0]!.id, "共享开发").id;
        await runtime.edits.act(id, { action: "mode", mode: "full" });
        await runtime.send(id, text);
        await waitFor(() => !runtime.snapshot().busySessionIds.includes(id), 20000);
        expect(store.listTasks()).toHaveLength(0);
        expect(JSON.stringify(store.eventList())).not.toMatch(/private-implementation/);
        return runtime.edits.state(id).runs[0];
      }
      const store = new DesktopStore(join(config.dataDir, "store.sqlite"));
      const workflow = new Workflow(store, config.dataDir);
      close = async () => { await workflow.close(); store.db.close(); };
      store.setModel({ protocol: "anthropic-messages", ...model });
      const project = store.saveProject({ id: randomUUID(), name: "示例", branch: "main", path: config.project });
      const id = store.ensureMain(project.id).id;
      await workflow.discussions.edits.act(id, { action: "mode", mode: "full" });
      workflow.discussions.message(id, text);
      await waitFor(() => !workflow.discussions.busySessionIds().includes(id), 20000);
      expect(workflow.discussions.detail(id).error).toBeUndefined();
      expect(store.tasks()).toHaveLength(0);
      return workflow.discussions.edits.state(id).runs[0];
    })();
    expect(main).toHaveLength(2);
    expect(children).toHaveLength(6);
    for (const child of children) {
      expect(child).not.toMatch(/parent-constraint-marker|parent-message-marker/);
      expect(JSON.parse(child).tools.map((t: { name: string }) => t.name).sort())
        .toEqual(["read_project", "session_create", "session_edit"]);
    }
    expect(children.some(body => body.includes("// user edit"))).toBe(true);
    expect(main[1]).toContain("接口已修改");
    expect(main[1]).toContain("页面已创建");
    expect(run?.workers?.map(worker => worker.name)).toEqual(["接口", "页面"]);
    expect(run?.files.map(file => file.path).sort()).toEqual(["api.ts", "page.ts"]);
    expect(await readFile(join(config.project, "api.ts"), "utf8")).toBe("// user edit\nexport const n = 2;");
    expect(await readFile(join(config.project, "page.ts"), "utf8")).toBe("page");
    await expect(readFile(join(config.project, "escape.ts"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    both.resolve();
    provider.closeAllConnections();
    provider.close();
    await close?.();
    await rm(root, { recursive: true, force: true });
  }
});

it("requires a live shared user turn, intersects permissions and revokes all child tools on cancellation", async () => {
  const root = await tempDir();
  const store = new Store(":memory:");
  const edits = new SessionEditing(store.raw, [], () => ({ root, busy: false }), store.localCommands);
  const main = ["read", "write", "edit"];
  const started = Promise.withResolvers<WorkspaceJob>();
  const calls: string[] = [];
  const run = async (job: WorkspaceJob) => {
    calls.push(job.prompt);
    started.resolve(job);
    await new Promise<void>(resolve => job.signal.addEventListener("abort", () => resolve(), { once: true }));
    return '{"status":"completed","summary":"迟到回复"}';
  };
  const parent = new AbortController();
  const id = "shared";
  const [delegate] = workspaceWorkerTools(edits, id, main, ["read", "write", "bash"], run, parent.signal);
  const invoke = (workers = assignments.slice(0, 1)) =>
    delegate!.execute("call", { workers }, undefined, undefined, {} as never);
  try {
    expect(workspaceWorkerTools(edits, id, ["read"], main, run)).toHaveLength(0);
    expect(workspaceWorkerTools(edits, id, main, ["read"], run)).toHaveLength(0);
    await expect(invoke()).rejects.toMatchObject({ code: "SESSION_EDIT_STALE" });
    await edits.act(id, { action: "workspace", workspaceMode: "isolated" });
    edits.begin(id, "first");
    await expect(invoke()).rejects.toMatchObject({ code: "ISOLATED_WORKSPACE" });
    edits.finish(id, "completed");
    await edits.act(id, { action: "workspace", workspaceMode: "shared" });
    edits.begin(id, "second");
    await expect(invoke([assignments[0]!, { ...assignments[1]!, paths: ["api.ts"] }]))
      .rejects.toMatchObject({ code: "WORKSPACE_OVERLAP" });
    await expect(invoke([{ ...assignments[0]!, goal: "token=secret" }]))
      .rejects.toMatchObject({ code: "WORKSPACE_WORKER_PRIVATE" });
    expect(calls).toHaveLength(0);
    const pending = invoke();
    const job = await started.promise;
    expect(job.tools.map(t => t.name)).toEqual(["read_project", "session_create"]);
    parent.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(edits.state(id).runs[0]?.workers?.[0]?.status).toBe("failed");
    const write = job.tools.find(t => t.name === "session_create")!;
    await expect(write.execute("late", { path: "api.ts", content: "late" }, undefined, undefined, {} as never))
      .rejects.toThrow();
    await expect(readFile(join(root, "api.ts"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    parent.abort();
    edits.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps per-worker outcomes and withholds invalid model output and provider failures", async () => {
  const root = await tempDir();
  const store = new Store(":memory:");
  const edits = new SessionEditing(store.raw, [], () => ({ root, busy: false }), store.localCommands);
  const grants = ["read", "edit"];
  const [delegate] = workspaceWorkerTools(edits, "shared", grants, grants, async job => {
    if (job.prompt.includes("api.ts")) throw Error("private provider diagnostics");
    if (job.prompt.includes("page.ts")) return "unstructured private response";
    return '{"status":"blocked","summary":"缺少接口定义"}';
  });
  try {
    edits.begin("shared", "first");
    const workers = [...assignments, { name: "测试", paths: ["spec.ts"], goal: "准备测试" }];
    const result = await delegate!.execute("call", { workers }, undefined, undefined, {} as never);
    edits.finish("shared", "completed");
    expect(JSON.stringify(result)).toContain("缺少接口定义");
    expect(JSON.stringify(result)).not.toContain("private");
    expect(edits.state("shared").runs[0]?.status).toBe("failed");
  } finally {
    edits.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
