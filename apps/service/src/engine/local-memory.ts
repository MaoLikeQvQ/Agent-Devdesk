import type Database from "better-sqlite3";
import type { KnowledgeHit } from "@agent-devdesk/contracts/engine/knowledge.js";
import { memoryCreateSchema, type MemoryEntry } from "@agent-devdesk/contracts/engine/memory.js";
import type { MemoryEntry as WorkspaceMemory } from "@agent-devdesk/contracts";
import { sensitive } from "./knowledge-events.js";
import type { Binding } from "./local-discovery.js";

export const pageSize = 32;
export interface PageRow { cursor: number; id: string | null; enabled?: number }
const roles = ["main", "taskLead", "worker"] as const;
const key = (binding: Binding, role: string) => (binding.workspaceId ?? "global") + "/" + role;

/** Do substring matching in SQLite: the role FTS tokenizer cannot split unspaced Han text. */
export function* memoryPages(db: Database.Database, binding: Binding, legacy: boolean, phrases: string[]) {
  const query = legacy
    ? `SELECT rowid cursor, id, CASE WHEN json_extract(body,'$.enabled')=1 THEN
         lower(json_extract(body,'$.title') || char(10) || json_extract(body,'$.content')) END text
       FROM records WHERE kind='memory' AND owner=? AND rowid<?`
    : `SELECT rowid cursor, id, lower(title || char(10) || content) text FROM memory_entries NOT INDEXED
       WHERE scope=? AND rowid<? AND role IN ('main','taskLead','worker') AND id NOT GLOB 'M-legacy-*'`;
  const scan = db.prepare<[string, number, number, string], PageRow>(`
    WITH page AS MATERIALIZED (${query} ORDER BY rowid DESC LIMIT ?)
    SELECT cursor, page.text IS NOT NULL AS enabled, CASE WHEN page.text IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(?) WHERE instr(page.text, value)>0
    ) THEN id END AS id
    FROM page ORDER BY cursor DESC`);
  const terms = JSON.stringify(phrases);
  for (const partition of legacy ? roles.map(role => key(binding, role)) : [binding.owner.scope]) {
    let cursor = Number.MAX_SAFE_INTEGER;
    while (true) {
      const rows = scan.all(partition, cursor, pageSize, terms);
      if (rows.length) yield rows;
      if (rows.length < pageSize) break;
      cursor = rows[rows.length - 1].cursor;
    }
  }
}

/** User access is not Agent injection. Read the authoritative owner, role and enabled flag. */
export function memoryReader(db: Database.Database, binding: Binding, legacy: boolean) {
  const records = legacy ? db.prepare<[string], { owner: string; body: string }>(
    "SELECT owner,body FROM records WHERE kind='memory' AND id=?",
  ) : undefined;
  const entries = legacy ? undefined : db.prepare<[string], MemoryEntry>(
    "SELECT * FROM memory_entries WHERE id=? AND id NOT GLOB 'M-legacy-*'",
  );
  return (id: string): KnowledgeHit | undefined => {
    let item = entries?.get(id);
    if (records) {
      const record = records.get(id);
      if (!record) return;
      const data: WorkspaceMemory = JSON.parse(record.body);
      if (data.id !== id || data.enabled !== true || data.projectId !== (binding.workspaceId ?? null) ||
          record.owner !== key(binding, data.target)) return;
      item = {
        id, title: data.title, version: data.version, content: data.content, type: data.category,
        role: data.target, scope: data.projectId ? "project" : "global",
        createdAt: data.createdAt ?? "", updatedAt: data.updatedAt ?? "",
      };
    }
    if (!item || item.scope !== binding.owner.scope || !Number.isSafeInteger(item.version) || item.version < 1) return;
    const { role, scope, type, title, content, version, updatedAt } = item;
    if (!memoryCreateSchema.safeParse({ role, scope, type, title, content }).success ||
        typeof updatedAt !== "string" || sensitive([id, title, content].join("\n"))) return;
    return {
      id, version, title, content, topic: "", tags: [], roles: [role], status: "active", kind: type, updatedAt,
      source: { id, kind: "memory", label: (scope === "global" ? "全局" : "项目") + " · " + role, version: String(version) },
    };
  };
}
