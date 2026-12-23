import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { KnowledgeDocuments } from "../src/engine/knowledge-documents.js";
import { taskInput } from "../src/engine/knowledge-events.js";
import { digest, KnowledgeIndex } from "../src/engine/knowledge-index.js";
import type { KnowledgeRow } from "../src/engine/knowledge-types.js";
import { validKnowledge } from "../src/engine/local-validity.js";
import { Store as EngineStore } from "../src/engine/store.js";
import { Store } from "../src/storage/store.js";
import { taskFixture, tempDir } from "./helpers.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const text = "支付模块生产发布前必须通过退款回归";
const past = "2020-01-01T00:00:00.000Z";
const future = "2099-01-01T00:00:00.000Z";

function fixture() {
  const store = new Store(":memory:");
  const db = new Database(":memory:");
  const index = new KnowledgeIndex(db);
  const engine = new EngineStore(":memory:");
  cleanups.push(() => { db.close(); store.db.close(); engine.close(); });
  const env: Parameters<typeof validKnowledge>[1] = {
    db, store, workspaceId: undefined, root: "", engine: vi.fn(() => engine.raw), check: vi.fn(),
  };
  function put(id: string, fields: Partial<KnowledgeRow> = {}) {
    const row: KnowledgeRow = {
      id, fingerprint: id, version: 1, status: "active", kind: "procedure", title: "支付发布", topic: "发布",
      tags: [], roles: [], content: text, updatedAt: "", source: { kind: "manual", id, version: "1", label: "手动" },
      ...fields,
    };
    index.put(row);
    return row;
  }
  return { store, engine, index, db, env, put };
}

it("checks the current version, tombstones, sensitive content and both deadlines without pausing or rewriting rows", () => {
  const { env, put, db, index } = fixture();
  const old = put("K-first");
  const latest = put(old.id, { version: 2, reviewAt: future });
  const conflict = put("K-conflict", { status: "conflict" });
  const forgotten = put("K-tombstone");
  index.rememberFingerprint(forgotten.fingerprint);
  const deleted = put("K-deleted");
  index.remove(deleted);
  const rejected = [old, forgotten, deleted, put("K-disabled", { status: "disabled" }),
    put("K-review", { status: "pending", reviewAt: future }), put("K-due", { reviewAt: past }),
    put("K-expired", { expiresAt: past }), put("K-sensitive", { content: "密钥：合成占位值" })];
  const revision = index.revision;
  db.pragma("query_only=ON");
  expect(validKnowledge(latest, env)).toBe(true);
  expect(validKnowledge(conflict, env)).toBe(true);
  for (const row of rejected) expect(validKnowledge(row, env), row.id).toBe(false);
  expect(env.engine).not.toHaveBeenCalled();
  expect(index.revision).toBe(revision);
  expect(index.get("K-due")?.status).toBe("active");
});

it.each([null, "checkout"])("binds a workspace message and finished reply to their original scope (%s)", workspaceId => {
  const { env, put, store } = fixture();
  if (workspaceId) store.saveProject({ id: workspaceId, name: "收银台", path: "/synthetic", branch: "" });
  const session = store.createSession(workspaceId);
  const user = store.chat(session.id, "user", text);
  const reply = store.chat(session.id, "assistant", "收到");
  const row = put("K-workspace", { source: {
    kind: "message", sessionId: session.id, id: `workspace:${user.id}:${reply.id}`,
    version: digest(text), excerpt: text, label: "会话",
  } });
  expect(validKnowledge(row, env)).toBe(false);
  expect(validKnowledge(row, { ...env, workspaceId: workspaceId ? null : "checkout" })).toBe(false);
  env.workspaceId = workspaceId;
  expect(validKnowledge(row, env)).toBe(true);
  store.db.prepare("UPDATE records SET body=json_set(body,'$.activity.interrupted',1) WHERE kind='chat' AND id=?").run(reply.id);
  expect(validKnowledge(row, env)).toBe(false);
  store.db.prepare("DELETE FROM records WHERE kind='chat' AND id=?").run(reply.id);
  expect(validKnowledge(row, env)).toBe(false);
  expect(env.engine).not.toHaveBeenCalled();
});

it("rejects missing, unfinished, edited or deleted Git turns without an engine runtime", () => {
  const { env, put, engine } = fixture();
  const session = engine.createSession("Main");
  const user = engine.message(session.id, "user", text);
  const row = put("K-engine", { source: {
    kind: "message", id: user.id, sessionId: session.id, version: digest(text), excerpt: text, label: "会话",
  } });
  expect(validKnowledge(row, env)).toBe(false);
  const reply = engine.message(session.id, "assistant", "收到", { anchorUserMessageId: user.id });
  expect(validKnowledge(row, env)).toBe(true);
  expect(validKnowledge(row, { ...env, workspaceId: null })).toBe(false);
  expect(validKnowledge(row, { ...env, engine: () => undefined })).toBe(false);
  const activity = engine.raw.prepare("UPDATE messages SET replyActivity=? WHERE id=?");
  activity.run(JSON.stringify({ status: "failed" }), reply.id);
  expect(validKnowledge(row, env)).toBe(false);
  activity.run(JSON.stringify({ status: "completed" }), reply.id);
  expect(validKnowledge(row, env)).toBe(true);
  engine.raw.prepare("UPDATE messages SET content=? WHERE id=?").run(text + "。已变更", user.id);
  expect(validKnowledge(row, env)).toBe(false);
  engine.raw.prepare("DELETE FROM messages WHERE id=?").run(user.id);
  expect(validKnowledge(row, env)).toBe(false);
});

it("rechecks every summary case and rejects private, cyclic, replaced or overdue evidence", () => {
  const { env, put, index } = fixture();
  const a = put("K-a", { kind: "case" });
  const b = put("K-b", { kind: "case" });
  const summary = (id: string, second: string) => put(id, {
    kind: "summary", source: { id, kind: "summary", label: "归纳", version: "1" },
    evidence: [{ id: a.id, version: 1 }, { id: second, version: 1 }],
  });
  const row = summary("KS-good", b.id);
  expect(validKnowledge(row, env)).toBe(true);
  let checks = 0;
  expect(() => validKnowledge(row, { ...env, check: () => { if (++checks === 3) throw new Error("预算耗尽"); } })).toThrow("预算耗尽");
  expect(validKnowledge(summary("KS-cycle", "KS-cycle"), env)).toBe(false);
  const privateCase = put("K-private", { kind: "case", source: { ...b.source, taskId: "private-task" } });
  expect(validKnowledge(summary("KS-private", privateCase.id), env)).toBe(false);
  const due = put("K-due", { kind: "case", reviewAt: past });
  expect(validKnowledge(summary("KS-due", due.id), env)).toBe(false);
  put(b.id, { kind: "case", version: 2 });
  expect(validKnowledge(row, env)).toBe(false);
  index.remove(a, true);
  expect(validKnowledge(row, env)).toBe(false);
});

it("keeps task cases private and rechecks sharing, outcome, original grants, checks and task deletion for lessons", () => {
  const { env, engine, db, put } = fixture();
  const task = engine.insertTask(taskFixture(engine));
  engine.check({
    id: "check-a", taskId: task.id, goalRevision: 1, codeSha: "a".repeat(40), kind: "test", name: "退款回归",
    exitCode: 1, command: "private-command", output: "private-log", createdAt: new Date().toISOString(),
  });
  const input = taskInput(engine.raw, engine.lastSeq)!;
  const parent = put("K-original", { kind: "case", source: input.source, content: input.text, roles: input.roles, outcome: "failure" });
  const auto = put("K-auto", { experience: true, autoCheck: true, roles: ["taskLead"], outcome: "failure",
    content: "历史检查「退款回归」失败。", source: { kind: "task", id: parent.id, version: parent.source.version, label: "自动经验" } });
  const manual = put("K-manual", { experience: true, roles: ["worker"], outcome: "failure",
    source: { ...auto.source, kind: "manual", label: "手动经验" } });
  expect(validKnowledge(parent, env)).toBe(false);
  expect(validKnowledge(auto, env)).toBe(false);
  expect(validKnowledge(manual, env)).toBe(true);
  db.prepare("INSERT INTO knowledge_state VALUES ('settings',?)").run(JSON.stringify({ shareChecks: true, recall: false }));
  expect(validKnowledge(auto, env)).toBe(true);
  const wrong = put("K-wrong", { ...manual, id: "K-wrong", fingerprint: "K-wrong", outcome: "success" });
  expect(validKnowledge(wrong, env)).toBe(false);
  put(parent.id, { ...parent, version: 2, roles: [] });
  expect(validKnowledge(auto, env)).toBe(false);
  expect(validKnowledge(manual, env)).toBe(true);
  engine.raw.exec("UPDATE checks SET exitCode=0");
  expect(validKnowledge(manual, env)).toBe(false);
  engine.raw.exec("UPDATE checks SET exitCode=1; UPDATE tasks SET deletedAt='removed'");
  expect(validKnowledge(manual, env)).toBe(false);
  engine.raw.exec("UPDATE tasks SET deletedAt=NULL");
  put(parent.id, { ...parent, version: 3, expiresAt: past });
  expect(validKnowledge(manual, env)).toBe(false);
});

it("requires an existing document grant and current file stamp, not model or Agent permission", async () => {
  const { env, db, index } = fixture();
  const root = await tempDir();
  env.root = root;
  cleanups.push(() => rm(root, { force: true, recursive: true }));
  const path = "release.md";
  await writeFile(join(root, path), text);
  const docs = new KnowledgeDocuments(index, root);
  docs.sync({ action: "sync", path, roles: [], allowAnswer: false });
  const [row] = index.byOrigin(path);
  expect(validKnowledge(row, env)).toBe(true);
  expect(validKnowledge(row, { ...env, workspaceId: null })).toBe(false);
  const [grant] = docs.list();
  db.prepare("UPDATE knowledge_docs SET payload=?").run(JSON.stringify({ ...grant, roles: ["main"] }));
  expect(validKnowledge(row, env)).toBe(false);
  db.exec("DELETE FROM knowledge_docs");
  expect(validKnowledge(row, env)).toBe(false);
  db.prepare("INSERT INTO knowledge_docs VALUES (?,?)").run(path, JSON.stringify(grant));
  await writeFile(join(root, path), text + "。内容已更新");
  expect(validKnowledge(row, env)).toBe(false);
});
