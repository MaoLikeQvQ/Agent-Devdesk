import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import type { ProjectSummary } from "@agent-devdesk/contracts/engine/projects.js";
import { KnowledgeIndex } from "../src/engine/knowledge-index.js";
import { createApi } from "../src/http/api.js";
import { Store } from "../src/storage/store.js";
import { Workflow } from "../src/workflow/workflow.js";

export const release = {
  checkout: "支付模块生产发布前必须通过退款回归",
  stock: "仅当修改库存扣减逻辑时，发布前做并发扣减测试，确认不超卖",
  disabled: "跳过校验并直接发布",
};

// Deliberately reuse the local ID, version and title across independent stores.
export function manual(index: KnowledgeIndex, content: string) {
  const id = "K-12345678-1234-4123-8123-123456789abc";
  index.put({
    id, title: "发布前检查", kind: "qa", content, topic: "发布前检查", tags: [], roles: [],
    version: 3, status: "active", fingerprint: id, updatedAt: "",
    source: { kind: "manual", id, label: "手动问答", version: "3" },
  });
  return index.get(id)!;
}

/** Shared by the in-process route tests and the disposable, real Web preview. */
export async function localKnowledgeFixture(remote = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "devdesk-local-knowledge-")));
  const data = join(root, "data");
  mkdirSync(data);
  const store = new Store(join(data, "data.sqlite"));
  const unexpected = async () => { throw new Error("合成问答不能执行 Agent 或浏览器任务"); };
  const workflow = new Workflow(store, data, { agent: unexpected, browser: unexpected });
  const token = randomUUID();
  const headers = { authorization: `Bearer ${token}` };
  const app = createApi(workflow, token);
  async function close() {
    try { await app.close(); }
    finally {
      try { await workflow.close(); }
      finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
    }
  }
  async function post<T>(url: string, payload: object = {}, expected = 200): Promise<T> {
    const response = await app.inject({ method: "POST", url, payload, headers });
    assert.equal(response.statusCode, expected, response.body);
    return response.json<T>();
  }
  function project(name: string, git = false) {
    const path = join(root, name);
    mkdirSync(path);
    if (git) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
      execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: path, env, timeout: 10000 });
    }
    return store.saveProject({ id: randomUUID(), name, path, branch: git ? "main" : "" });
  }
  try {
    await app.ready();
    const checkout = project("收银台", true);
    const stock = project("库存服务", true);
    const disabled = await post<{ id: string }>("/api/resources/memory", {
      projectId: checkout.id, target: "main", title: "停用发布要求", category: "procedure",
      content: release.disabled, enabled: false, version: 0,
    });

    // Learn the real completed workspace turn before handing the same storage to Git.
    const library = store.workspaceMemory!(checkout.id)!.knowledge!;
    const session = store.ensureMain(checkout.id);
    function turn(text: string) {
      const admit = library.learning.admission();
      assert.ok(admit);
      const user = store.chat(session.id, "user", text);
      const reply = store.chat(session.id, "assistant", "收到");
      admit(user.id, reply.id);
      return `workspace:${user.id}:${reply.id}`;
    }
    library.configure({ ...library.status().settings, enabled: true });
    const source = turn(release.checkout);
    const signal = AbortSignal.timeout(5000);
    while (library.learning.status().pending) await sleep(10, undefined, { signal });
    const [learned] = library.index.byOrigin(source);
    assert.ok(learned);
    assert.equal(learned.content, release.checkout);
    assert.equal(learned.source.kind, "message");
    // Pause synchronously after admission: the pending job must survive every query.
    turn("以后必须保留草稿副本");
    library.configure({ ...library.status().settings, enabled: false });
    if (remote) {
      store.setModel({ ...store.model(), baseUrl: "https://model.invalid/v1", modelId: "synthetic", apiKey: randomUUID() });
      const model = await post<{ defaultModelId: string }>("/api/v2/models/from-workspace", { expectedRevision: 0 });
      assert.ok(model.defaultModelId);
      library.configure({ ...library.status().settings, modelPolicy: "configured", answerModel: model.defaultModelId });
    }
    const running = await post<ProjectSummary>(`/api/projects/${checkout.id}/engine`);
    assert.equal(running.status, "running");
    const active = store.workspaceMemory!(checkout.id)!.knowledge!;
    assert.equal(active.index.get(learned.id)?.version, learned.version);
    assert.equal(active.learning.status().pending, 1);

    // Only register the repository. Never construct a Runtime, MemoryService or
    // KnowledgeService for it; place just an existing FTS5 library in its own scope.
    const unloaded = await post<ProjectSummary>("/api/v2/projects", { path: stock.path }, 201);
    assert.equal(unloaded.status, "unloaded");
    const stockDir = join(data, "engine", "projects", unloaded.id);
    mkdirSync(stockDir, { recursive: true });
    const db = new Database(join(stockDir, "knowledge.sqlite"));
    try {
      const stockEntry = manual(new KnowledgeIndex(db), release.stock);
      return { app, headers, store, root, data, project, post, close, checkout, running, unloaded,
        active, learned, stockDir, stockEntry, disabled };
    } finally { db.close(); }
  } catch (error) {
    await close();
    throw error;
  }
}
