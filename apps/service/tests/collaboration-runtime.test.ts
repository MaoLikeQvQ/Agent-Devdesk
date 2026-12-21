import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadSettings } from "../src/engine/config.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { sessionModelUsage } from "../src/engine/model-usage.js";
import { controlledFactory, invoke, toolData, waitFor } from "./fakes.js";
import { exec, taskFixture, tempDir, testConfig } from "./helpers.js";
import { anthropicTextResponse, anthropicToolResponse } from "./model-http.js";

it("runs two isolated investigations via Main, delivers evidence and closes the group before reuse", async () => {
  const root = await tempDir();
  const config = testConfig(join(root, "project"), join(root, "data"), 4310);
  await mkdir(config.project);
  await exec("git", ["init", config.project]);
  await writeFile(join(config.project, ".env"), "UNIT=cents");
  await writeFile(join(config.project, "price.ts"), "export const unit = 'cents'");
  await writeFile(join(config.project, "AGENTS.md"), "private-parent-marker");
  await loadSettings(config);
  const store = new Store(":memory:");
  const runtime = new Runtime(config, store);
  const parent: string[] = [], children: string[] = [];
  const both = Promise.withResolvers<void>();
  const hanging = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let a = 0, step = 0;
  const provider = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const tools = JSON.parse(body).tools.map((tool: {name: string}) => tool.name);
    let response = anthropicTextResponse("已核对");
    if (tools.includes("spawn_agent")) {
      parent.push(body);
      switch (++step) {
        case 1: response = anthropicToolResponse("spawn_agent", { name: "接口", goal: "private-child-A" }); break;
        case 2: response = anthropicToolResponse("send_agent_message", {
          id: body.match(/investigation-[a-f0-9]{12}/)?.[0], message: "private-supplement",
        }); break;
        case 3: response = anthropicToolResponse("spawn_agent", { name: "前端", goal: "private-child-B" }); break;
        case 4: response = anthropicToolResponse("wait_agent", {}); break;
        case 5: response = anthropicToolResponse("read_shared_context", {}); break;
        case 7: response = anthropicToolResponse("list_agents", {}); break;
        case 9: response = anthropicToolResponse("spawn_agent", { name: "挂起", goal: "pending-child" }); break;
        case 10: response = anthropicToolResponse("wait_agent", {}); break;
      }
    } else {
      children.push(body);
      if (body.includes("pending-child")) {
        hanging.resolve();
        await release.promise;
      } else if (body.includes("private-child-A")) {
        if (++a === 1) {
          await both.promise;
          response = anthropicToolResponse("read_project", { path: "price.ts" });
        } else if (a === 2) {
          response = anthropicToolResponse("publish_finding", {
            title: "发现计价单位", content: "private-evidence", evidence: [{ path: "price.ts", line: 1 }],
          });
        } else response = anthropicTextResponse("调查A完成");
      } else {
        both.resolve();
        response = body.includes("tool_result") ? anthropicTextResponse("调查B完成")
          : anthropicToolResponse("search_code", { text: "cents" });
      }
    }
    reply.writeHead(200, { "Content-Type": "text/event-stream" });
    reply.end(response);
  });
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") throw Error("No HTTP provider");
    runtime.factory.modelSettingsStore.save({
      expectedRevision: 0, protocol: "anthropic", baseUrl: "http://127.0.0.1:" + address.port,
      modelId: "fixture", apiKey: "offline-test",
    });
    const session = store.renameSession(store.sessions()[0]!.id, "调查");
    const send = async (content: string) => {
      await runtime.send(session.id, content);
      await waitFor(() => !runtime.snapshot().busySessionIds.includes(session.id), 12000);
    };
    await send("main-only-marker");
    expect(store.messages(session.id).map(m => m.content)).toEqual(["main-only-marker", "已核对"]);
    expect(children).toHaveLength(5);
    for (const body of children) {
      expect(body).not.toMatch(/private-parent-marker|main-only-marker/);
      expect(JSON.parse(body).tools.map((t: {name: string}) => t.name).sort()).toEqual(
        ["find_project", "list_project", "publish_finding", "read_project", "read_shared_context", "search_code"]);
    }
    const recipients = children.filter(b => b.includes("private-supplement"));
    expect(recipients).toHaveLength(1);
    expect(recipients[0]).toContain("private-child-A");
    expect(children.some(b => b.includes("export const unit"))).toBe(true);
    const searched = children.find(b => b.includes("private-child-B") && b.includes("tool_result"));
    expect(searched).toContain("price.ts");
    expect(searched).not.toContain(".env");
    expect(parent[4]).toContain("调查A完成");
    expect(parent[4]).toContain("调查B完成");
    expect(parent[4]).toContain("协作更新");
    expect(parent[5]).toContain("private-evidence");
    expect(parent[5]).toContain("sha256");
    expect(store.listTasks()).toHaveLength(0);
    expect(store.raw.prepare("SELECT COUNT(*) n FROM shared_findings").get()).toEqual({ n: 0 });
    expect(JSON.stringify(store.eventList())).not.toMatch(/private-child-|private-supplement|private-evidence|export const unit/);
    expect(sessionModelUsage(store, session.id)?.tokens.total).toBe(22);
    const settings = await loadSettings(config);
    await writeFile(config.settingsFile, JSON.stringify({ ...settings, investigations: { tokenBudget: 4000 } }));
    await send("下一轮");
    expect(JSON.stringify(JSON.parse(parent[7]!).messages.at(-1))).toContain('\\"agents\\":[]');
    expect(JSON.stringify(JSON.parse(parent[7]!).messages.at(-1))).toContain("4000");
    await runtime.send(session.id, "再来一个调查");
    await hanging.promise;
    await runtime.stopSession(session.id);
    await waitFor(() => store.executions().every(run => run.status !== "running"));
    expect(store.executions().filter(run => run.role === "worker" && run.status === "paused")).toHaveLength(1);
  } finally {
    release.resolve();
    both.resolve();
    await runtime.close();
    provider.closeAllConnections();
    provider.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 25000);

it("shares a Worker finding only with the current TaskLead and rejects late writes", async () => {
  const root = await tempDir();
  const config = testConfig(root, join(root, "data"), 4310);
  const store = new Store(":memory:");
  const published = Promise.withResolvers<void>();
  let leadRead: unknown, notice = "";
  const fake = controlledFactory(config, store, async input => {
    if (input.role === "worker") {
      await invoke(input, "publish_finding", { title: "调用链", content: "新接口" });
      published.resolve();
      return "核对完成";
    }
    if (input.role === "taskLead" && !leadRead) {
      await invoke(input, "delegate_worker", { name: "调查", objective: "核对接口", assignment: "检查入口", thinkingLevel: "low" });
      await published.promise;
      notice = input.collaborationUpdates!();
      leadRead = toolData(await invoke(input, "read_shared_context", {}));
    }
    return "完成";
  });
  const runtime = new Runtime(config, store, fake.factory);
  try {
    const task = store.insertTask(taskFixture(store, { status: "running", worktree: root, changeRoot: join(root, "plan") }));
    const session = store.createSession(task.title, task.id);
    vi.spyOn(runtime.engineering, "requirePlan").mockResolvedValue();
    await runtime.send(session.id, "核对接口");
    await waitFor(() => !!leadRead);
    expect(notice).toContain("调用链");
    expect(leadRead).toMatchObject({ findings: [{ title: "调用链", author: { role: "worker" } }] });
    const worker = fake.inputs.find(i => i.role === "worker")!;
    await waitFor(() => !store.executions(task.id).some(e => e.role === "worker" && e.status === "running"));
    await expect(invoke(worker, "publish_finding", { title: "超时", content: "旧结果" })).rejects.toMatchObject({ code: "BOARD_INACTIVE" });
  } finally {
    await runtime.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("enforces the project's Main read grants and cumulative investigation budget at the SDK boundary", async () => {
  const root = await tempDir();
  const config = testConfig(root, join(root, "service"), 4310);
  config.workspacePolicy = { tools: role => role === "main" ? ["find"] : ["read", "write", "bash"] };
  const settings = await loadSettings(config);
  await writeFile(config.settingsFile, JSON.stringify({ ...settings, investigations: { tokenBudget: 1 } }));
  const store = new Store(":memory:");
  const runtime = new Runtime(config, store);
  const parent: string[] = [], child: string[][] = [];
  const provider = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const tools: string[] = JSON.parse(body).tools.map((tool: { name: string }) => tool.name);
    let response = anthropicTextResponse("完成");
    if (tools.includes("spawn_agent")) {
      parent.push(body);
      if (parent.length === 1) response = anthropicToolResponse("spawn_agent", { name: "文件", goal: "检查目录" });
      if (parent.length === 2) response = anthropicToolResponse("wait_agent", {});
    } else {
      child.push(tools);
      response = anthropicTextResponse("迟到的结论");
    }
    reply.writeHead(200, { "Content-Type": "text/event-stream" });
    reply.end(response);
  });
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") throw Error("No HTTP provider");
    runtime.factory.modelSettingsStore.save({
      expectedRevision: 0, protocol: "anthropic", baseUrl: "http://127.0.0.1:" + address.port,
      modelId: "fixture", apiKey: "offline-test",
    });
    const session = store.renameSession(store.sessions()[0]!.id, "授权");
    await runtime.send(session.id, "按权限调查");
    await waitFor(() => !runtime.snapshot().busySessionIds.includes(session.id), 12000);
    expect(child).toHaveLength(1);
    expect(child[0].sort()).toEqual(["find_project", "publish_finding", "read_shared_context"]);
    expect(parent[2]).toContain("Token 预算已用完");
    expect(parent[2]).not.toContain("迟到的结论");
  } finally {
    await runtime.close();
    provider.closeAllConnections();
    provider.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
