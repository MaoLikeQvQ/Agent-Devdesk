import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { KnowledgeIndex } from "../src/engine/knowledge-index.js";
import { readLocal, recheckLocal } from "../src/engine/local-sources.js";
import type { LocalContext } from "../src/engine/local-types.js";
import { MemoryService } from "../src/engine/memory.js";
import { ProjectRegistry } from "../src/engine/project-registry.js";
import { Store } from "../src/storage/store.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "local-sources-")));
  const root = join(base, "service");
  mkdirSync(root);
  const store = new Store(":memory:");
  const registry = new ProjectRegistry({ root, host: "127.0.0.1", port: 27362, piDir: join(root, "pi") });
  const ctx: LocalContext = { store, registry, limit: 120, q: "发布前应该做哪些检查？", check() {} };
  cleanup.push(() => { registry.close(); store.db.close(); rmSync(base, { recursive: true, force: true }); });
  const folder = (name: string) => {
    const path = join(base, name);
    mkdirSync(path);
    return path;
  };
  const workspace = (path: string) => store.saveProject({ id: randomUUID(), name: "同名项目", path, branch: "" });
  const git = (path: string) => {
    const commonDir = join(path, ".git");
    mkdirSync(commonDir);
    return registry.register({ root: path, commonDir });
  };
  function legacy(projectId: string | null, content: string, enabled = true) {
    const item = { id: randomUUID(), projectId, target: "worker", title: "要求", category: "procedure", content, version: 1, enabled };
    store.db.prepare("INSERT INTO records VALUES ('memory',?,?,?)")
      .run(item.id, (projectId ?? "global") + "/worker", JSON.stringify(item));
    return item;
  }
  function data(id: string) {
    const dir = join(root, "projects", id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  function knowledge(id: string, content: string, count = 1) {
    const file = join(data(id), "knowledge.sqlite");
    const db = new Database(file);
    try {
      const index = new KnowledgeIndex(db);
      for (let i = 0; i < count; i++) {
        const key = "K-" + i;
        index.put({
          id: key, fingerprint: key, version: 2, title: "要求", topic: "流程", content,
          status: "active", kind: "qa", tags: [], roles: [], updatedAt: "",
          source: { id: key, kind: "manual", label: "手动", version: "2" },
        });
      }
    } finally { db.close(); }
    return file;
  }
  return { root, ctx, store, registry, folder, workspace, git, legacy, data, knowledge };
}

it("reads both role stores, never-started, ordinary and ungrouped knowledge without reserving or opening a runtime", async () => {
  const { root, ctx, store, registry, folder, workspace, git, legacy, data, knowledge } = fixture();
  const dual = workspace(folder("收银台"));
  const reserved = registry.memoryScope(dual.path);
  knowledge(reserved, "生产发布前必须通过退款回归");
  expect(git(dual.path).id).toBe(reserved);
  const stock = git(folder("库存服务"));
  knowledge(stock.id, "上线前做并发扣减测试");
  const ordinary = workspace(folder("普通目录"));
  knowledge(registry.memoryScope(ordinary.path), "投产前核对配置");
  knowledge(registry.memoryScope(join(root, "ungrouped")), "发布前确认用户许可");
  const bare = workspace(folder("无映射"));
  legacy(bare.id, "上线前备份");
  const global = legacy(null, "发布前记录结果");
  legacy(dual.id, "跳过校验并直接发布", false);
  legacy(dual.id, "发布前 token=fixture");
  const memoryPath = join(data(reserved), "memory.sqlite");
  const memory = new MemoryService(memoryPath, join(root, "memory.sqlite"));
  cleanup.push(() => memory.close());
  memory.create({ role: "main", scope: "global", type: "fact", title: "通用规则", content: "发布前记录版本" });
  const project = memory.create({ role: "taskLead", scope: "project", type: "fact", title: "规则", content: "上线前确认" });
  const db = new Database(memoryPath);
  try {
    db.prepare("INSERT INTO memory_entries SELECT ?,role,scope,type,title,content,version,createdAt,updatedAt FROM memory_entries WHERE id=?")
      .run("M-legacy-" + global.id, project.id);
  } finally { db.close(); }
  const before = registry.memoryBindings();
  const changes = store.db.prepare("SELECT total_changes()").pluck().get();
  for (const q of [ctx.q, "投产之前要做哪些验证？"]) {
    const batch = await readLocal({ ...ctx, q });
    expect(batch.partial).toBe(false);
    expect(batch.items).toHaveLength(8);
    expect(batch.items.filter(item => item.owner.scope === "global")).toHaveLength(2);
    expect(batch.items.filter(item => item.owner.scope === "ungrouped")).toHaveLength(1);
    expect(new Set(batch.items.filter(item => item.hit.id === "K-0").map(item => item.identity)).size).toBe(4);
    expect(JSON.stringify(batch)).not.toMatch(/跳过校验|token=fixture|M-legacy-/);
    expect(recheckLocal(ctx, batch.items)).toBe(true);
  }
  expect(registry.memoryBindings()).toEqual(before);
  expect(before.scopes.has(bare.path)).toBe(false);
  expect(existsSync(join(root, "projects", stock.id, "pidone.sqlite"))).toBe(false);
  expect(store.db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("rechecks the original row, enabled flag, registration and Git binding; orphans do not grant access", async () => {
  const { ctx, registry, store, folder, workspace, git, legacy, knowledge } = fixture();
  const project = workspace(folder("普通目录"));
  const record = legacy(project.id, "发布前确认版本");
  const engine = git(folder("Git"));
  const file = knowledge(engine.id, "发布前检查");
  knowledge(registry.memoryScope(folder("孤立映射")), "发布前检查孤立内容");
  const { items } = await readLocal(ctx);
  expect(items).toHaveLength(2);
  expect(recheckLocal(ctx, items)).toBe(true);
  const update = store.db.prepare("UPDATE records SET body=? WHERE kind='memory' AND id=?");
  update.run(JSON.stringify({ ...record, enabled: false }), record.id);
  expect(recheckLocal(ctx, items)).toBe(false);
  update.run(JSON.stringify(record), record.id);
  const db = new Database(file);
  try { db.exec("UPDATE knowledge SET payload=json_set(payload,'$.content','发布前改写')"); }
  finally { db.close(); }
  expect(recheckLocal(ctx, items)).toBe(false);
  const latest = await readLocal(ctx);
  expect(recheckLocal(ctx, latest.items)).toBe(true);
  rmSync(engine.commonDir, { recursive: true });
  expect(recheckLocal(ctx, latest.items)).toBe(false);
  mkdirSync(engine.commonDir);
  registry.remove(engine.id);
  expect(recheckLocal(ctx, latest.items)).toBe(false);
  store.removeProject(project.id);
  expect(await readLocal(ctx)).toMatchObject({ partial: false, failed: 0, items: [] });
});

it("isolates unsafe sidecars and corrupt databases and distinguishes complete failure from no matches", async () => {
  const { ctx, folder, git, data, knowledge, legacy } = fixture();
  const broken = git(folder("损坏"));
  writeFileSync(join(data(broken.id), "knowledge.sqlite"), "invalid sqlite");
  const unsafe = git(folder("链接"));
  const file = knowledge(unsafe.id, "发布前不可见");
  symlinkSync(file, file + "-shm");
  expect(await readLocal(ctx)).toMatchObject({ failed: 2, completed: 0, partial: true, items: [] });
  legacy(null, "数据库用 SQLite");
  expect(await readLocal(ctx)).toMatchObject({ failed: 2, completed: 1, partial: true, items: [] });
  rmSync(file + "-shm");
  const partial = await readLocal(ctx);
  expect(partial.failed).toBe(1);
  expect(partial.items).toHaveLength(1);
});

it("pages, limits each source independently, propagates interruption and can immediately retry", async () => {
  const { ctx, folder, git, knowledge } = fixture();
  knowledge(git(folder("大量命中")).id, "发布前检查", 45);
  knowledge(git(folder("独立来源")).id, "发布前复核");
  const reason = new Error("deadline");
  let calls = 0;
  await expect(readLocal({ ...ctx, check() { if (++calls === 20) throw reason; } })).rejects.toBe(reason);
  expect((await readLocal(ctx)).items).toHaveLength(46);
  const batch = await readLocal({ ...ctx, limit: 1 });
  expect(batch.partial).toBe(true);
  expect(batch.items).toHaveLength(2);
  expect(recheckLocal(ctx, batch.items)).toBe(true);
  expect(await readLocal({ ...ctx, q: "离线文档" })).toMatchObject({ partial: false, items: [] });
});
