import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { KnowledgeHit } from "@agent-devdesk/contracts/engine/knowledge.js";
import { composeLocal } from "../src/engine/local-answer.js";
import { LocalLookup } from "../src/engine/local-lookup.js";
import type { LocalCandidate, LocalContext } from "../src/engine/local-types.js";
import { ProjectRegistry } from "../src/engine/project-registry.js";
import { Store } from "../src/storage/store.js";

const question = "发布前应该做哪些检查？";
const disposers: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) dispose();
});

function context(q = question): LocalContext {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "local-answer-")));
  const registry = new ProjectRegistry({ root, port: 27366, host: "127.0.0.1", piDir: join(root, "pi") });
  const store = new Store(":memory:");
  disposers.push(() => { store.db.close(); registry.close(); rmSync(root, { recursive: true, force: true }); });
  return { q, registry, store, limit: 120, check() {} };
}

function entry(id: string, content: string, owner = "服务一", fields: Partial<KnowledgeHit> = {}): LocalCandidate {
  return {
    identity: `${owner}:${id}`, owner: { id: owner, name: owner, scope: "project" },
    hit: { id, title: "流程", content, topic: "发布前检查", kind: "procedure", version: 4, status: "active",
      updatedAt: "2026-01-01", roles: ["worker"], tags: [], source: { id, version: "4", kind: "manual", label: "手动" }, ...fields },
  };
}
function answer(items: LocalCandidate[], q = question, limit?: number) {
  return composeLocal(context(q), { completed: 1, failed: 0, partial: false, items }, limit).answer;
}

it("keeps a disagreement indivisible and distinguishes projects, modules, environments and versions", () => {
  const must = entry("a", "生产发布前必须执行迁移测试。");
  const never = entry("b", "生产发布前禁止执行迁移测试。");
  const result = answer([must, never, entry("c", "预发发布前必须执行迁移测试。"),
    entry("d", never.hit.content, undefined, { module: "网关" }),
    entry("e", never.hit.content, undefined, { applicableVersion: "v2" }), entry("a", must.hit.content, "服务二")]);
  const first = result.groups.find(group => group.owner === "服务一")!;
  expect(first.facts).toHaveLength(3);
  expect(first.conflicts).toHaveLength(1);
  expect(first.conflicts[0].citations).toHaveLength(2);
  const links = first.conflicts[0].citations;
  expect(result.citations.filter(c => links.includes(c.key)).map(c => c.entryId).sort()).toEqual(["a", "b"]);
  expect(first.suggestions.filter(s => s.citations.some(key => links.includes(key))))
    .toEqual([expect.objectContaining({ citations: links, text: expect.stringContaining("版本") })]);
  expect(result.groups.find(group => group.owner === "服务二")!.conflicts).toEqual([]);
  expect(answer([must, never], question, 1)).toEqual({ coverage: "partial", groups: [], citations: [] });
  expect(answer([entry("f", must.hit.content, undefined, { status: "conflict" })]).groups).toEqual([]);
});

it("does not turn incidental terms into advice or invent an action from a descriptive fact", () => {
  const rows = [entry("a", "发布会开始前，检查麦克风。"), entry("b", "上线后检查磁盘空间。"),
    entry("c", "前端检查代码格式。发布通知已经发出。")];
  expect(answer(rows).citations).toEqual([]);
  expect(answer([entry("d", "项目数据库是 SQLite。", undefined, { topic: "项目数据库" })], "项目数据库是什么？")
    .groups[0].suggestions).toEqual([]);
  expect(answer([entry("e", "订单服务最多重试三次。")], "支付接口最多重试几次？").groups).toEqual([]);
});

it("ranks across owners, keeps intact quotes, bounds output and cites each recommendation", () => {
  const quote = "仅当修改结算逻辑时，发布前执行对账测试，确认差额为零。";
  const other = entry("0", quote, "清算");
  const items = Array.from({ length: 40 }, (_, i) => entry(String(i), `发布前必须通过第${i}轮冒烟测试。`));
  const result = answer([...items, items[0], other, entry("long", "发布前必须检查" + "表".repeat(500))]);
  expect(result.coverage).toBe("partial");
  expect(result.citations).toHaveLength(20);
  const group = result.groups.find(g => g.owner === "清算")!;
  const citation = result.citations.find(c => c.owner === "清算")!;
  expect(citation).toMatchObject({ entryId: "0", version: 4, quote });
  expect(group.facts[0].condition).toBeUndefined();
  expect(group.suggestions[0]).toMatchObject({ citations: [citation.key], condition: "仅当修改结算逻辑时，发布前" });
  expect(group.suggestions[0].text).toContain("差额为零");
  expect(group.suggestions[0].text).not.toMatch(/。”/);
  expect(result.citations.every(c => c.quote.length <= 500)).toBe(true);
});

function legacy(ctx: LocalContext) {
  const value = { id: "old", version: 1, projectId: null, enabled: true, category: "procedure", target: "main",
    title: "独有标题", content: "发布前必须通过保密回归" };
  const write = ctx.store.db.prepare("INSERT OR REPLACE INTO records VALUES ('memory',?,'global/main',?)");
  write.run(value.id, JSON.stringify(value));
  return (changes: Partial<typeof value>) => write.run(value.id, JSON.stringify({ ...value, ...changes }));
}

it.each([{ enabled: false }, { version: 2 }])("drops all conclusions when an authoritative row changes before final read: %o", async changes => {
  const ctx = context();
  const update = legacy(ctx);
  const bindings = ctx.registry.memoryBindings.bind(ctx.registry);
  vi.spyOn(ctx.registry, "memoryBindings").mockImplementationOnce(bindings).mockImplementationOnce(() => {
    update(changes);
    return bindings();
  });
  const lookup = new LocalLookup();
  const request = () => lookup.ask({ store: ctx.store, registry: ctx.registry }, question, new AbortController().signal);
  await expect(request()).rejects.toMatchObject({ code: "LOCAL_CHANGED" });
  const next = await request();
  expect(next.citations.map(c => c.version)).toEqual("version" in changes ? [2] : []);
});

it("bounds concurrent work, handles cancellation, deadline and total failure and releases slots", async () => {
  const ctx = context();
  legacy(ctx);
  const sources = { store: ctx.store, registry: ctx.registry };
  const budget = { concurrent: 1, timeoutMs: 5000, candidates: 2, citations: 1, bytes: 8192 };
  const lookup = new LocalLookup(budget);
  const controller = new AbortController();
  const first = lookup.ask(sources, question, controller.signal);
  const again = () => lookup.ask(sources, question, new AbortController().signal);
  await expect(again()).rejects.toMatchObject({ code: "LOCAL_BUSY" });
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  budget.timeoutMs = 0;
  await expect(again()).rejects.toMatchObject({ code: "LOCAL_TIMEOUT" });
  budget.timeoutMs = 5000;
  expect((await again()).citations).toHaveLength(1);
  const broken = context();
  const root = join(broken.registry.config.root, "broken");
  mkdirSync(root);
  broken.registry.register({ root, commonDir: join(root, ".git") });
  await expect(lookup.ask({ store: broken.store, registry: broken.registry }, question, new AbortController().signal))
    .rejects.toMatchObject({ code: "LOCAL_UNAVAILABLE" });
});
