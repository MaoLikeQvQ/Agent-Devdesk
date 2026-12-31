import { expect, it } from "vitest";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import Fastify from "fastify";
import { UpdateGate } from "../src/update-gate.js";
import { serviceConfig } from "../src/engine/config.js";
import { ProjectRegistry } from "../src/engine/project-registry.js";
import { ProjectRuntimeManager } from "../src/engine/project-runtime.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store, newId, now } from "../src/engine/store.js";
import { CheckStore } from "../src/workspace/check-store.js";
import { taskFixture, tempDir, testConfig } from "./helpers.js";

it("engine tasks, worker executions and detached operations vote independently of the current tab", async () => {
  const gate = new UpdateGate(), app = Fastify(), store = new Store(":memory:");
  const config = { ...testConfig(await tempDir(), await tempDir(), 0), updates: gate };
  const runtime = new Runtime(config, store);
  gate.bind(app, () => runtime.hasUpdateActivity);
  const job = Promise.withResolvers<void>();
  try {
    await app.ready();
    const task = store.insertTask(taskFixture(store));
    expect(gate.control("freeze", "queued")).toBe("busy");
    store.patchTask(task.id, { status: "paused" });
    const run = { id: newId("E"), taskId: task.id, sessionId: task.originMainSessionId, role: "worker" as const,
      name: "Worker", model: "test", thinkingLevel: null, assignment: "检查", result: null, createdAt: now(), updatedAt: now() };
    store.putExecution({ ...run, status: "running" });
    expect(gate.control("freeze", "worker")).toBe("busy");
    store.putExecution({ ...run, status: "completed" });
    runtime.trackOperation(job.promise);
    expect(gate.control("freeze", "cleanup")).toBe("busy");
    job.resolve();
    await job.promise;
    expect(gate.control("freeze", "done")).toBe("idle");
    await expect(runtime.resume(task.id)).rejects.toMatchObject({ code: "UPDATE_PENDING" });
    await expect(runtime.send(task.originMainSessionId, "继续")).rejects.toMatchObject({ code: "UPDATE_PENDING" });
    expect(store.task(task.id).status).toBe("paused");
    gate.control("resume", "done");
  } finally {
    job.resolve();
    await app.close();
    await runtime.close();
    store.close();
  }
});

it("checks that outlive an unloaded project cannot be ignored or silently restarted", async () => {
  const config = serviceConfig(0, await tempDir());
  const registry = new ProjectRegistry(config), projects = new ProjectRuntimeManager(config, registry);
  const root = await tempDir(), id = registry.memoryScope(root);
  const dir = join(config.root, "projects", id);
  await mkdir(dir, { recursive: true });
  const store = new Store(join(dir, "pidone.sqlite"));
  try {
    const plans = new CheckStore(store.raw);
    plans.insert({ id: "p", project: id, session: "s", messageId: "m", identity: "directory", root,
      intent: "paused", version: 1, createdAt: Date.now(), steps: [{ key: "A", kind: "test", dependsOn: [], attempts: [] }] });
    plans.change("p", p => p.steps[0].attempts.push({
      id: "attempt", sequence: 1, state: "unconfirmed", validity: "unknown", timeoutMs: 1000,
    }));
    expect(() => projects.hasUpdateActivity).toThrow(/检查进程/);
    expect(projects.owns(root)).toBe(false);
    plans.change("p", p => { p.steps[0].attempts[0].state = "interrupted"; });
    expect(projects.hasUpdateActivity).toBe(false);
  } finally {
    store.close();
    await projects.close();
    registry.close();
  }
});

it("managed child acknowledges only its frozen owner, flushes and removes its PID before exiting zero", async () => {
  const home = await tempDir(), data = await tempDir();
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, AGENT_DEVDESK_MANAGED: "1",
      AGENT_DEVDESK_DATA_DIR: data, AGENT_DEVDESK_PORT: "0" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const exited = once(child, "exit");
  const line = async () => JSON.parse((await once(lines, "line", { signal: AbortSignal.timeout(30_000) }))[0]);
  const command = (update: string, id: string) => {
    const response = line();
    child.stdin.write(JSON.stringify({ update, id }) + "\n");
    return response;
  };
  try {
    const { ready, url } = await line();
    expect(ready).toBe(true);
    expect(await command("freeze", "a")).toEqual({ update: "a", status: "idle" });
    expect(await command("stop", "b")).toEqual({ update: "b", status: "unknown" });
    const create = () => fetch(url + "/api/sessions", { method: "POST", signal: AbortSignal.timeout(5000) });
    const blocked = await create();
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({ code: "UPDATE_PENDING" });
    expect(await command("resume", "a")).toEqual({ update: "a", status: "resumed" });
    const created = await create();
    expect(created.status).toBe(200);
    const { id } = await created.json() as { id: string };
    expect(await command("freeze", "c")).toEqual({ update: "c", status: "idle" });
    expect(await command("stop", "c")).toEqual({ update: "c", status: "stopping" });
    expect(await exited).toEqual([0, null]);
    expect(existsSync(join(data, "service.pid"))).toBe(false);
    const { Store: WorkspaceStore } = await import("../src/storage/store.js");
    const saved = new WorkspaceStore(join(data, "data.sqlite"));
    try { expect(saved.session(id).projectId).toBeNull(); } finally { saved.db.close(); }
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});
