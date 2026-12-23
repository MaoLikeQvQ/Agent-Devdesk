import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import type { LocalAnswer } from "@agent-devdesk/contracts/engine/knowledge.js";
import type { ProjectSummary } from "@agent-devdesk/contracts/engine/projects.js";
import { KnowledgeLearning } from "../src/engine/knowledge-learning.js";
import { KnowledgeModel } from "../src/engine/knowledge-model.js";
import { ProjectRegistry } from "../src/engine/project-registry.js";
import { ProjectRuntimeManager } from "../src/engine/project-runtime.js";
import { WorkspaceMemories } from "../src/http/workspace-memories.js";
import { localKnowledgeFixture, manual, release } from "./local-knowledge-fixture.js";

const url = "/api/knowledge/ask-local";
const question = "发布前应该做哪些检查？";
const rewrite = "上线之前需要执行哪类检查？";
type Fixture = Awaited<ReturnType<typeof localKnowledgeFixture>>;

async function setup(t: TestContext, remote = false) {
  // The configured non-loopback model uses fetch. Block even a failed attempt.
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected outbound request"); });
  const f = await localKnowledgeFixture(remote);
  t.after(async () => {
    await f.close();
    assert.equal(network.mock.callCount(), 0);
  });
  return f;
}

async function ask(f: Fixture, q: string) {
  const headers = { ...f.headers, origin: "tauri://localhost" };
  const res = await f.app.inject({ method: "POST", url, headers, payload: { q } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers["cache-control"], "no-store");
  for (const hidden of [f.root, release.disabled, f.disabled.id, "停用发布要求", "草稿副本", f.learned.source.id]) {
    assert.ok(!res.body.includes(hidden), res.body);
  }
  return res.json<LocalAnswer>();
}

// Serialize committed SQLite pages, including live WAL changes. This covers the
// registry, workspace records, model grants, queues, receipts and Git sessions,
// not volatile lock bytes or unrelated HTTP access logs.
async function state({ app, data, store, headers, active, stockDir }: Fixture) {
  const projects = await app.inject({ url: "/api/v2/projects", headers });
  assert.equal(projects.statusCode, 200, projects.body);
  const databases = readdirSync(data, { recursive: true, encoding: "utf8" }).sort()
    .filter(name => name.endsWith(".sqlite") && !name.endsWith(".server-lock.sqlite"))
    .map(name => {
      const db = new Database(join(data, name), { readonly: true, fileMustExist: true });
      try { return [name, createHash("sha256").update(db.serialize()).digest("hex")]; }
      finally { db.close(); }
    });
  return {
    projects: projects.json<ProjectSummary[]>(), databases, stockFiles: readdirSync(stockDir).sort(),
    writes: store.db.prepare("SELECT total_changes()").pluck().get(), learning: active.learning.status(),
  };
}

async function readOnly(t: TestContext, f: Fixture, exercise: () => Promise<void>) {
  const before = await state(f);
  assert.deepEqual(before.stockFiles, ["knowledge.sqlite"]);
  assert.equal(before.learning.pending, 1);
  assert.equal(before.projects.find(p => p.id === f.unloaded.id)?.status, "unloaded");
  assert.equal(before.projects.find(p => p.id === f.running.id)?.runtimeId, f.running.runtimeId);
  const spies = [
    t.mock.method(ProjectRuntimeManager.prototype, "start"),
    t.mock.method(ProjectRegistry.prototype, "memoryScope"),
    t.mock.method(WorkspaceMemories.prototype, "get"),
    t.mock.method(KnowledgeLearning.prototype, "start"),
    t.mock.method(KnowledgeModel.prototype, "answer"),
    t.mock.method(KnowledgeModel.prototype, "extract"),
    t.mock.method(KnowledgeModel.prototype, "summarize"),
  ];
  await exercise();
  for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(await state(f), before);
}

function checkRelease(answer: LocalAnswer, f: Fixture) {
  assert.equal(answer.coverage, "complete");
  assert.equal(answer.groups.length, 2);
  assert.equal(answer.citations.length, 2);
  assert.equal(new Set(answer.citations.map(c => c.key)).size, 2);
  for (const [owner, row, quote, action] of [
    ["收银台", f.learned, release.checkout, /退款回归/],
    ["库存服务", f.stockEntry, release.stock, /并发|扣减|超卖/],
  ] as const) {
    const group = answer.groups.find(g => g.owner === owner);
    assert.ok(group);
    assert.equal(group.scope, "project");
    assert.deepEqual(group.conflicts, []);
    const citation = answer.citations.find(c => c.owner === owner);
    assert.ok(citation && citation.source);
    assert.equal(citation.entryId, row.id);
    assert.equal(citation.version, row.version);
    assert.equal(citation.title, row.title);
    assert.ok(citation.quote.includes(quote));
    assert.ok(group.facts.some(fact => fact.text.includes(quote)));
    assert.ok(group.suggestions.some(item => action.test(item.text)));
    for (const statement of [...group.facts, ...group.suggestions]) assert.deepEqual(statement.citations, [citation.key]);
    if (owner === "库存服务") assert.match(JSON.stringify(group.suggestions), /修改库存扣减逻辑/);
  }
}

for (const remote of [false, true]) {
  test(`first local question covers running and never-started Git without writes (remote=${remote})`, async t => {
    const f = await setup(t, remote);
    assert.equal(f.active.status().settings.modelPolicy, remote ? "configured" : "off");
    await readOnly(t, f, async () => {
      for (const q of [question, rewrite, "发布有哪些风险和建议？", "如何改进发布流程？", "上线前有什么优化建议？"]) {
        const answer = await ask(f, q);
        checkRelease(answer, f);
        assert.doesNotMatch(JSON.stringify(answer.groups), /风险|隐患|。”。/);
      }
      const focused = await ask(f, "支付模块发布前有哪些建议？");
      assert.deepEqual(focused.groups.map(g => g.owner), ["收银台"]);
      assert.deepEqual(await ask(f, "天文望远镜如何调焦？"), { coverage: "complete", groups: [], citations: [] });
    });
  });
}

test("local answers count shared stores and global projections once, preserving identical local IDs across projects", async t => {
  const f = await setup(t);
  const { project, store, post } = f;
  const folder = project("普通目录");
  const empty = project("尚未建库");
  const stopped = project("归档服务", true);
  const engine = await post<ProjectSummary>(`/api/projects/${stopped.id}/engine`);
  assert.equal(engine.status, "running");
  const archived = "发布前必须通过归档恢复测试";
  const ordinary = "发布前必须通过文档链接测试";
  const ungrouped = "发布前必须通过附件上传测试";
  manual(store.workspaceMemory!(stopped.id)!.knowledge!.index, archived);
  const result = await post<ProjectSummary>(`/api/v2/projects/${engine.id}/stop`, { confirmed: true });
  assert.equal(result.status, "stopped");
  const folderMemory = store.workspaceMemory!(folder.id)!;
  manual(folderMemory.knowledge!.index, ordinary);
  manual(store.workspaceMemory!(null)!.knowledge!.index, ungrouped);
  const legacy = (projectId: string | null, content: string) => post<{ id: string }>("/api/resources/memory", {
    projectId, target: "worker", category: "procedure", title: "发布约定", content, enabled: true, version: 0,
  });
  const global = await legacy(null, "发布前必须通过安全扫描");
  const bare = await legacy(empty.id, "发布前必须通过兼容性测试");
  const native = folderMemory.create({ role: "main", type: "procedure", scope: "global", title: "发布约定",
    content: "发布前必须通过安装测试" });
  const lead = folderMemory.create({ role: "taskLead", type: "procedure", scope: "project", title: "发布约定",
    content: "发布前必须通过导航测试" });
  // The global record is also visible under both workspace/Git adapters.
  for (const memory of [folderMemory, store.workspaceMemory!(f.checkout.id)!]) {
    assert.equal(memory.get("M-legacy-" + global.id).scope, "global");
    assert.equal(memory.get(native.id).scope, "global");
  }
  await readOnly(t, f, async () => {
    const answer = await ask(f, question);
    assert.equal(answer.coverage, "complete");
    const { citations, groups } = answer;
    assert.equal(citations.length, 9);
    assert.equal(new Set(citations.map(c => c.key)).size, 9);
    const owners = (entryId: string) => citations.filter(c => c.entryId === entryId).map(c => c.owner);
    assert.deepEqual(owners(f.learned.id), ["收银台"]);
    assert.deepEqual(owners(bare.id), [empty.name]);
    assert.deepEqual(owners(lead.id), [folder.name]);
    const globalGroup = groups.find(g => g.scope === "global");
    const ungroupedGroup = groups.find(g => g.scope === "ungrouped");
    assert.ok(globalGroup && ungroupedGroup);
    for (const entry of [global, native]) assert.deepEqual(owners(entry.id), [globalGroup.owner]);
    for (const [owner, quote] of [[stopped.name, archived], [folder.name, ordinary], [ungroupedGroup.owner, ungrouped], ["库存服务", release.stock]]) {
      const citation = citations.find(c => c.owner === owner && c.entryId === f.stockEntry.id);
      assert.ok(citation && citation.quote.includes(quote));
      assert.equal(citation.version, f.stockEntry.version);
    }
  });
});

test("everyday questions retain the object across headings and sentences, not generic overlaps", async t => {
  const f = await setup(t);
  const preference = "所有技术答复优先使用中文，先给结论。";
  const report = "团队周报使用 Markdown 表格，先写风险再写进度。";
  const retry = "支付接口最多重试两次，使用幂等键。";
  const database = "本项目采用 SQLite。";
  const remember = (projectId: string | null, title: string, content: string) => f.post("/api/resources/memory", {
    projectId, target: "main", category: "fact", title, content, enabled: true, version: 0,
  });
  await remember(null, "答复偏好", preference);
  await remember(f.checkout.id, "接口重试", retry);
  await remember(f.checkout.id, "数据库", database);
  await remember(f.checkout.id, "接口重试", "短信接口最多重试六次。");
  await remember(null, "答复偏好", "营销答复优先使用西班牙语。");
  await f.post("/api/workspace-knowledge/ungrouped/knowledge/manage", {
    action: "create", kind: "procedure", title: "周报格式", topic: "周报", tags: [], roles: [], content: report,
  });
  for (const [q, quote, scope] of [
    ["技术答复偏好是什么？", preference, "global"], ["周报格式如何安排？", report, "ungrouped"],
    ["支付接口最多重试几次？", retry, "project"], ["项目数据库是什么？", database, "project"],
    ["本项目用的数据库是啥？", database, "project"], ["本项目使用哪个数据库？", database, "project"],
    ["详细说说支付接口的重试规则", retry, "project"],
  ]) {
    const answer = await ask(f, q);
    assert.deepEqual(answer.citations.map(c => c.quote), [quote], q);
    assert.equal(answer.groups[0].scope, scope);
    assert.equal(answer.groups[0].facts[0].text, quote);
    assert.doesNotMatch(JSON.stringify(answer.groups[0].suggestions), /。”/);
  }
  for (const q of ["采购接口最多重试几次？", "招聘答复偏好是什么？", "月报格式如何安排？", "邮件发布有哪些优化建议？",
    "火星基地用的数据库是啥？", "数据库迁移前要做什么？"]) {
    assert.deepEqual((await ask(f, q)).groups, [], q);
  }
});

test("owner names qualify a question only when explicit; identical facts keep all independent references", async t => {
  const f = await setup(t);
  const title = "发票导出";
  const checkout = "发票导出仅支持 UTF-8 编码的 CSV 文件。";
  const warehouse = "发票导出必须使用 Excel 模板。";
  for (const [projectId, content] of [[f.checkout.id, checkout], [f.store.projects().find(p => p.name === "库存服务")!.id, warehouse]]) {
    await f.post("/api/resources/memory", { projectId, target: "worker", category: "fact", title, content, enabled: true, version: 0 });
  }
  await f.post(`/api/workspace-knowledge/${f.checkout.id}/knowledge/manage`, {
    action: "create", kind: "fact", title, topic: title, tags: [], roles: [], content: checkout,
  });
  const q = "发票导出有什么要求？";
  const both = await ask(f, q);
  expectOwners(both, ["库存服务", "收银台"]);
  const focused = await ask(f, "收银台" + q);
  expectOwners(focused, ["收银台"]);
  assert.equal(focused.groups[0].facts.length, 1);
  assert.equal(focused.groups[0].facts[0].text, checkout);
  assert.equal(focused.citations.length, 2);
  assert.deepEqual(focused.groups[0].facts[0].citations, focused.citations.map(c => c.key));
  assert.deepEqual((await ask(f, "库存服务的" + q)).citations.map(c => c.quote), [warehouse]);
  assert.deepEqual((await ask(f, "海运发票有哪些风险？")).groups, []);
  function expectOwners(result: LocalAnswer, names: string[]) {
    assert.deepEqual(result.groups.map(g => g.owner).sort(), names.sort());
    assert.ok(result.groups.every(g => !g.conflicts.length));
  }
});

test("host, window and token guards run before local lookup; no body or URL can override its scope", async t => {
  const f = await setup(t);
  const lookup = t.mock.method(ProjectRegistry.prototype, "memoryBindings");
  async function reject(status: number, headers: Record<string, string>, payload: object, query = "") {
    const response = await f.app.inject({ method: "POST", url: url + query, headers, payload });
    assert.equal(response.statusCode, status, response.body);
    if (status === 400) assert.equal(response.json().code, "LOCAL_INVALID");
    for (const text of [question, "模拟敏感值", f.root, ...Object.values(release), "收银台", "库存服务", "citations"]) {
      assert.ok(!response.body.includes(text));
    }
  }
  const q = question;
  await reject(401, {}, { q });
  await reject(401, { authorization: "invalid" }, { q });
  await reject(403, { ...f.headers, origin: "https://foreign.invalid" }, { q });
  await reject(403, { ...f.headers, host: "foreign.invalid" }, { q });
  for (const payload of [
    {}, { q: "  " }, { q: 1 }, { q: "问".repeat(501) }, { q: "令牌为模拟敏感值" }, { q, scope: "global" },
    { q, projectId: f.checkout.id }, { q, projects: [] }, { q, role: "main" }, { q, taskId: "private" },
    { q, history: true }, { q, model: "remote" }, { q, path: f.stockDir },
  ]) await reject(400, f.headers, payload);
  await reject(400, f.headers, { q }, "?scope=global");
  assert.equal(lookup.mock.callCount(), 0);
});

test("a damaged source reports partial coverage without disclosing internals; a registry failure can be retried", async t => {
  const f = await setup(t);
  const fail = t.mock.method(ProjectRegistry.prototype, "memoryBindings", () => { throw new Error(f.root); });
  const res = await f.app.inject({ method: "POST", url, headers: f.headers, payload: { q: question } });
  assert.ok(res.statusCode >= 500, res.body);
  assert.equal(res.json().code, "LOCAL_UNAVAILABLE");
  assert.ok(!res.body.includes(f.root));
  fail.mock.restore();
  checkRelease(await ask(f, question), f);
  writeFileSync(join(f.stockDir, "knowledge.sqlite"), "broken synthetic store");
  const partial = await ask(f, question);
  assert.equal(partial.coverage, "partial");
  assert.deepEqual(partial.citations.map(c => c.owner), ["收银台"]);
  assert.doesNotMatch(JSON.stringify(partial), /库存服务|broken synthetic store/);
  assert.deepEqual(await ask(f, "天文望远镜如何调焦？"), { coverage: "partial", groups: [], citations: [] });
});
