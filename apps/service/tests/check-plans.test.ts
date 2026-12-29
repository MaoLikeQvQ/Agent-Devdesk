import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { rm, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import type { CheckControl, CheckPlan } from "@agent-devdesk/contracts/engine/check-plans.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { loadSettings } from "../src/engine/config.js";
import { tempDir, testConfig, exec } from "./helpers.js";
import { buildFixtureServer, attachFixtureRuntime, fixtureApi } from "./project-server.js";

it("Git Main binds one graph to a real message and runtime, without asking a model or generating delivery evidence", async () => {
  const project = await tempDir(), data = await tempDir();
  await exec("git", ["init", "-q", "-b", "main", project]);
  const config = testConfig(project, data, 4310);
  await loadSettings(config);
  const store = new Store(join(data, "plans.sqlite"));
  const runtime = new Runtime(config, store);
  const actor = vi.spyOn(runtime.factory, "createActor");
  const app = await buildFixtureServer(config, store, { logger: false });
  attachFixtureRuntime(app, runtime);
  try {
    const id = store.sessions()[0]!.id, other = store.createSession("other").id;
    const headers = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4310" };
    const path = `${fixtureApi}/sessions/${id}`;
    const url = path + "/edits/plans?runtimeId=fixture";
    const send = (content: string) => app.inject({ method: "POST", headers, url: path + "/messages", payload: { content } });
    const invalid = await send("建立项目检查计划：A 测试依赖 B，B 构建依赖 A");
    expect(invalid.statusCode).toBe(400);
    const result = await send("建立项目检查计划：A Git 状态，B Git 差异检查依赖 A");
    expect(result.statusCode).toBe(202);
    const read = async () => {
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toContain("no-store");
      const plans = response.json<CheckPlan[]>();
      expect(plans).toHaveLength(1);
      return plans[0]!;
    };
    const action = (p: CheckPlan, action: CheckControl["action"], step?: string) =>
      ({ action, step, planId: p.id, operationId: randomUUID(), version: p.version });
    const post = (payload: CheckControl, target = url) => app.inject({ method: "POST", headers, url: target, payload });
    await vi.waitFor(async () => expect((await read()).steps[0]?.state).toBe("approval"), { timeout: 8000 });
    const first = await read();
    expect(first.messageId).toBe(result.json().message.id);
    expect(first.steps[1]?.reason).toBe("dependency");
    const approval = action(first, "approve", "A");
    expect((await post(approval, url.replace("=fixture", "=old"))).statusCode).toBe(409);
    expect((await post(approval, url.replace(id, other))).statusCode).toBe(403);
    expect((await post(action(first, "pause"))).statusCode).toBe(200);
    expect((await post(approval)).statusCode).toBe(409);
    const resume = action(await read(), "resume");
    expect((await Promise.all([post(resume), post(resume)])).map(r => r.statusCode)).toEqual([200, 200]);
    for (const [index, key] of ["A", "B"].entries()) {
      await vi.waitFor(async () => expect((await read()).steps[index]?.state).toBe("approval"), { timeout: 8000 });
      expect((await post(action(await read(), "approve", key))).statusCode).toBe(200);
    }
    await vi.waitFor(async () => expect((await read()).report.passed).toBe(true), { timeout: 8000 });
    const success = await read();
    expect(success.steps.map(s => s.attempts.length)).toEqual([1, 1]);
    expect(JSON.stringify(success)).not.toContain("git status");
    const command = path + "/commands/" + success.steps[0]!.attempts[0]!.id + "?runtimeId=fixture";
    expect((await app.inject({ url: command.replace("=fixture", "=old"), headers })).statusCode).toBe(404);
    expect((await app.inject({ url: command, headers })).json().command).toBe("git status --short");
    expect((await app.inject({ url: command.replace(id, other), headers })).statusCode).toBe(404);
    await writeFile(join(project, "untracked.ts"), "x");
    const gitView = (instance: string) => app.inject({ url: path + '/edits/git' + instance, headers });
    expect((await gitView('')).statusCode).toBe(409);
    expect((await gitView('?runtimeId=old')).statusCode).toBe(409);
    const view = await gitView('?runtimeId=fixture');
    expect(view.statusCode).toBe(200);
    expect(view.json().workspace.files).toContainEqual({ path: 'untracked.ts', untracked: true });
    expect((await read()).steps.map(s => s.attempts[0]?.validity)).toEqual(["stale", "stale"]);
    expect(actor).not.toHaveBeenCalled();
    expect(store.listTasks()).toEqual([]);
    expect(runtime.edits.state(id).runs).toEqual([]);
  } finally {
    actor.mockRestore();
    await runtime.close(); await app.close(); store.close();
    await Promise.all([project, data].map(path => rm(path, { recursive: true, force: true })));
  }
}, 45000);
