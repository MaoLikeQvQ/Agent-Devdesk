import { KnowledgeIndex } from "../src/engine/knowledge-index.js";
import { join } from "node:path";
import { writeFile, symlink, unlink, mkdir } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { buildFixtureServer, attachFixtureRuntime } from "./project-server.js";
import { Runtime } from "../src/engine/runtime.js";
import { Store } from "../src/engine/store.js";
import { taskFixture, testConfig, tempDir } from "./helpers.js";
import type { KnowledgeMutation } from "@agent-devdesk/contracts/engine/knowledge.js";
import type { Extraction } from "../src/engine/knowledge-types.js";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
async function fixture() {
  const config = testConfig(await tempDir(), await tempDir(), 4310);
  const store = new Store(":memory:");
  const runtime = new Runtime(config, store);
  const k = runtime.knowledge;
  const app = await buildFixtureServer(config, store, { logger: false });
  attachFixtureRuntime(app, runtime);
  closes.push(async () => {
    await runtime.close();
    await app.close();
    store.close();
  });
  const request = (path: string, payload?: unknown) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: "/api/projects/P-000000000001/knowledge/" + path,
      payload: payload as never,
      headers: { host: "127.0.0.1:4310" },
    });
  return { config, runtime, k, request, store };
}
const qa: KnowledgeMutation = {
  action: "create",
  kind: "qa",
  title: "如何恢复任务",
  content: "先核对候选提交",
  topic: "任务",
  tags: ["恢复"],
  roles: ["main"],
  module: "交付",
  applicableVersion: "v2",
};
it("answers locally, filters, checks versions and invalidates old evidence", async () => {
  const { k, request, runtime } = await fixture();
  const settings = k.status().settings;
  expect((await request("settings", { ...settings, recall: true })).statusCode).toBe(200);
  expect((await request("settings", settings)).statusCode).toBe(409);
  expect((await request("manage", qa)).statusCode).toBe(200);
  const ask = await request("ask", { q: qa.title });
  expect(ask.json()).toMatchObject({ mode: "direct", parts: [{ text: qa.content }] });
  const { id, version } = ask.json().hits[0];
  expect(
    (
      await request("search", { q: "恢复", source: "manual", module: "交付", applicableVersion: "v2", tag: "恢复" })
    ).json().hits,
  ).toHaveLength(1);
  expect(k.search({ q: "恢复", module: "其他" }).hits).toEqual([]);
  expect(k.agentMatches({ role: "worker" }, "恢复")).toEqual([]);
  expect(runtime.memory.selectForRequest("main", "之前的任务还能恢复吗").knowledge?.[0].id).toBe(id);
  const change = {
    action: "edit",
    id,
    expectedVersion: version,
    title: "如何恢复任务",
    topic: "恢复",
    tags: [],
    content: "重新检查版本",
    roles: ["worker"],
  };
  expect((await request("manage", change)).statusCode).toBe(200);
  expect((await request("manage", change)).statusCode).toBe(409);
  expect((await request("detail", { id, version: 2 })).json().history[0].content).toBe(qa.content);
  expect(k.agentMatches({ role: "main" }, "恢复")).toEqual([]);
  expect(k.readForAgent({ role: "worker" }, id, 2).content).toBe("交付 · v2\n" + change.content);
  expect(() => k.readForAgent({ role: "main" }, id, 2)).toThrow();
  k.manage({ action: "disable", id, expectedVersion: 2 });
  expect(k.search({ q: "恢复" }).hits).toEqual([]);
  expect(k.search({ q: "恢复", history: true }).hits).toHaveLength(1);
  k.manage({ action: "restore", id, expectedVersion: 3 });
  k.manage({ action: "forget", id, expectedVersion: 4 });
  expect(k.search({ q: "恢复", history: true }).hits).toEqual([]);
  expect(k.status().usage).toEqual([]);
});

it("rejects untrusted scope and keeps original memories and document sources isolated", async () => {
  const { config, k, request, runtime } = await fixture();
  const source = join(config.project, "docs");
  await mkdir(source);
  await writeFile(join(source, "info.md"), "# KB132 正式说明\n重试前先确认本次范围\n# KB1320\n其他内容");
  await writeFile(join(source, "secret.md"), "apiKey=not-for-index");
  await symlink(join(source, "info.md"), join(source, "linked.md"));
  expect((await request("documents", { path: "../", roles: [], action: "sync" })).statusCode).toBe(400);
  const doc = { path: "docs", roles: ["worker"], action: "sync" };
  const result = await request("documents", doc);
  expect(result.json().documents[0]).toMatchObject({ indexed: 2, skipped: 2 });
  expect((await request("search", { q: "", role: "main" })).statusCode).toBe(400);
  const hit = k.search({ q: "KB132" }).hits[0];
  expect(hit.title).toBe("KB132 正式说明");
  expect(k.search({ q: "重试要确认什么" }).hits[0].id).toBe(hit.id);
  expect(k.search({ q: "KB132" }, { role: "main" }).hits).toEqual([]);
  expect(k.search({ q: "KB132" }, { role: "worker" }).hits).toHaveLength(2);
  k.configure({ ...k.status().settings, modelPolicy: "configured" });
  const answer = vi.spyOn(k.model, "answer").mockResolvedValue([]);
  expect((await k.ask({ q: "重试" }, new AbortController().signal)).mode).toBe("extracts");
  expect(answer).not.toHaveBeenCalled();
  await request("documents", { ...doc, allowAnswer: true });
  await k.ask({ q: "重试" }, new AbortController().signal);
  expect(answer).toHaveBeenCalledOnce();
  await unlink(join(source, "info.md"));
  expect(k.search({ q: "KB132" }).hits).toEqual([]);
  expect(() => k.detail(hit.id, hit.version)).toThrow();
  await request("documents", { ...doc, action: "remove" });
  expect(k.status().documents).toEqual([]);
  const old = runtime.memory.create({
    role: "main",
    type: "fact",
    scope: "global",
    title: "命令",
    content: "pnpm typecheck",
  });
  expect(k.search({ q: "pnpm" }).hits[0].id).toBe(old.id);
  expect(k.search({ q: "pnpm" }, { role: "worker" }).hits).toEqual([]);
  runtime.memory.delete(old.id, old.version);
  expect(k.search({ q: "pnpm" }).hits).toEqual([]);
});

it("does not let an obsolete response survive editing while answering", async () => {
  const { k } = await fixture();
  k.configure({ ...k.status().settings, modelPolicy: "local" });
  k.manage(qa);
  const hit = k.search({ q: "恢复" }).hits[0];
  vi.spyOn(k.model, "answer").mockImplementation(async () => {
    k.manage({ action: "disable", id: hit.id, expectedVersion: 1 });
    return [{ text: "过期", citations: [hit.id] }];
  });
  await expect(k.ask({ q: "恢复" }, new AbortController().signal)).rejects.toThrow(/变化/);
});

it("deduplicates retries, invalidates summaries on counterexamples and forgets their evidence", async () => {
  const { k } = await fixture();
  k.configure({ ...k.status().settings, enabled: true, recall: true });
  function example(id: string, outcome: Extraction["outcome"] = "success") {
    const item: Extraction = {
      kind: "case",
      title: "重启检查",
      topic: "启动",
      content: "实例 " + id,
      tags: [],
      quote: id,
      outcome,
    };
    k.save(item, { id, kind: "manual", version: "1", label: "案例" }, ["main"]);
  }
  for (const id of ["A", "A", "B", "C"]) example(id);
  expect(k.search({ q: "", kind: "case" }).hits).toHaveLength(3);
  const summaries = () => k.search({ q: "", kind: "summary" }).hits;
  await vi.waitFor(() => expect(summaries()).toHaveLength(1));
  const old = summaries()[0];
  expect(k.detail(old.id, 1).evidence).toHaveLength(3);
  example("D", "failure");
  expect(() => k.detail(old.id, 1)).toThrow();
  const answer = await k.ask({ q: "启动" }, new AbortController().signal);
  expect(answer.mode).toBe("conflict");
  expect(answer.hits.slice(0, 2).map((hit) => hit.outcome)).toEqual(["failure", "success"]);
  expect(k.agentMatches({ role: "main" }, "启动")[0].content).toContain("相反结果");
  await vi.waitFor(() => expect(summaries()[0]?.status).toBe("conflict"));
  expect(k.agentMatches({ role: "main" }, "启动").some((m) => m.id === summaries()[0].id)).toBe(false);
  const row = k.search({ q: "", kind: "case" }).hits.find((h) => h.source.id === "D")!;
  k.manage({ action: "forget", id: row.id, expectedVersion: 1 });
  example("D", "failure");
  expect(k.search({ q: "", kind: "case" }).hits).toHaveLength(3);
  expect(summaries()).toEqual([]);
});

it("accepts explicit use only after receipt and obtains check results from the same task", async () => {
  const { store, k } = await fixture();
  k.configure({ ...k.status().settings, recall: true });
  k.manage({ ...qa, roles: ["taskLead"] });
  const task = store.insertTask(taskFixture(store));
  const session = store.createSession(task.title, task.id);
  const entry = k.agentMatches({ role: "taskLead", taskId: task.id }, "恢复")[0];
  const report = (checkId?: string) => k.reportApplication(task.id, session.id, entry.id, entry.version, checkId);
  expect(() => report()).toThrow();
  store.memoryHistory.record(
    { taskId: task.id, sessionId: session.id, id: "A-1", role: "taskLead", name: "Lead" },
    { status: "read", entry, callId: "read", sdkEntryId: "receipt" },
  );
  expect(() => report("unknown")).toThrow();
  store.check({
    id: "check-A",
    taskId: task.id,
    kind: "test",
    name: "恢复",
    command: "hidden",
    output: "private log",
    goalRevision: 1,
    codeSha: "a".repeat(40),
    exitCode: 1,
    createdAt: new Date().toISOString(),
  });
  report("check-A");
  report("check-A");
  const details = k.detail(entry.id, entry.version);
  expect(details.applications).toMatchObject([{ taskId: task.id, check: { exitCode: 1, id: "check-A" } }]);
  expect(JSON.stringify(details)).not.toContain("private log");
});

it("retains old label lookups through a merge, new writes and an index rebuild", async () => {
  const { k } = await fixture();
  k.manage({ ...qa, tags: ["恢复", "重试"] });
  const change = { action: "renameTag", from: "恢复", to: "重试", revision: k.status().revision } as const;
  k.manage(change);
  expect(() => k.manage(change)).toThrow();
  k.manage({ ...qa, title: "中断", topic: "运行", tags: ["恢复"] });
  expect(k.status().tags).toEqual(["重试"]);
  expect(k.search({ q: "恢复", tag: "恢复" }).hits).toHaveLength(2);
  k.index.db.exec("DROP TABLE knowledge_fts");
  new KnowledgeIndex(k.index.db);
  expect(k.search({ q: "重试" }).hits).toHaveLength(2);
});
