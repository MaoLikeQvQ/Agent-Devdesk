import type Database from "better-sqlite3";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { digest, knowledgeMatch, publicHit, queryTerms, score, terms } from "./knowledge-index.js";
import type { KnowledgeRow } from "./knowledge-types.js";
import { bindings, openLocal, verifyBinding, type Binding } from "./local-discovery.js";
import { memoryPages, memoryReader, pageSize, type PageRow } from "./local-memory.js";
import type { LocalBatch, LocalCandidate, LocalContext } from "./local-types.js";
import { validKnowledge } from "./local-validity.js";

type Family = "workspace" | "memory" | "knowledge";

function families(binding: Binding) {
  const sources: Family[] = [];
  if (binding.owner.scope === "global" || binding.workspaceId) sources.push("workspace");
  if (binding.owner.scope === "global" || (binding.storageId && binding.workspaceId !== null)) sources.push("memory");
  if (binding.storageId) sources.push("knowledge");
  return sources;
}

// Query-time hints, not a substitution in the question or the original evidence.
function searchTerms(q: string) {
  const plan = queryTerms(q);
  const stages = ["发布", "上线", "投产", "发版", "放行", "部署", "release"];
  const release = stages.some(stage => q.toLowerCase().includes(stage));
  // Avoid filling an entire window with recent unrelated mentions of “检查”.
  const tokens = release ? stages : [...new Set([...plan.fts, ...plan.topics.flatMap(terms)])];
  const phrases = [...new Set([q.toLowerCase(), ...tokens, ...plan.topics])];
  const match = q.length > 1 && tokens.length ? knowledgeMatch({ ...plan, fts: tokens }) : undefined;
  return { phrases, match };
}

function* knowledgePages(db: Database.Database, q: string) {
  const alias = db.prepare("SELECT canonical FROM knowledge_aliases WHERE alias=?").pluck().get(q);
  const query = typeof alias === "string" ? alias : q;
  const { match } = searchTerms(query);
  // Keyset pages avoid a global bm25 sort or a scan of every payload on a common term.
  const scan = db.prepare<[string, number, number], PageRow>(match ? `
    SELECT knowledge_fts.rowid cursor,k.id FROM knowledge_fts
    CROSS JOIN knowledge k ON k.rowid=knowledge_fts.rowid
    WHERE knowledge_fts MATCH ? AND knowledge_fts.rowid<?
    ORDER BY knowledge_fts.rowid DESC LIMIT ?` : `
    SELECT rowid cursor, CASE WHEN instr(lower(json_extract(payload,'$.title') || char(10) ||
      json_extract(payload,'$.content')),?)>0 THEN id END AS id FROM knowledge
    WHERE rowid<? ORDER BY rowid DESC LIMIT ?`);
  let cursor = Number.MAX_SAFE_INTEGER;
  while (true) {
    const rows = scan.all(match ?? query.toLowerCase(), cursor, pageSize);
    if (rows.length) yield rows;
    if (rows.length < pageSize) break;
    cursor = rows[rows.length - 1].cursor;
  }
}

/** Each handle belongs to this scan only; never lease or initialize a runtime. */
function openSource(ctx: LocalContext, binding: Binding, family: Family) {
  const { store, registry, check } = ctx;
  const base = registry.config.root;
  const db = family === "workspace" ? store.db : openLocal(base, binding, family);
  if (!db) return;
  let engineDb: Database.Database | undefined;
  const engine = () => engineDb ??= openLocal(base, binding, "pidone");
  function close() {
    try { engineDb?.close(); } finally { if (db && db !== store.db) db.close(); }
  }
  try {
    const memory = family === "knowledge" ? undefined : memoryReader(db, binding, family === "workspace");
    const knowledge = family === "knowledge" ? db.prepare<[string], { payload: string }>(
      "SELECT payload FROM knowledge WHERE id=? AND task IS NULL AND status IN ('active','conflict')",
    ) : undefined;
    const env = { db, store, engine, root: binding.root, workspaceId: binding.workspaceId, check };
    return {
      close,
      pages: () => family === "knowledge" ? knowledgePages(db, ctx.q)
        : memoryPages(db, binding, family === "workspace", searchTerms(ctx.q).phrases),
      read(id: string): LocalCandidate | undefined {
        const value = knowledge?.get(id);
        const row: KnowledgeRow | undefined = value && JSON.parse(value.payload);
        if (row && ![row.id, row.title, row.topic, row.content, row.updatedAt, row.source?.label]
          .every(field => typeof field === "string")) throw new Error("Invalid knowledge record");
        if (row && (row.id !== id || !validKnowledge(row, env))) return;
        const hit = row ? publicHit(row) : memory?.(id);
        if (!hit) return;
        // Include private version/dependency metadata and both registration identities in
        // the seal. Rechecking a same-number replacement must not bless the old text.
        const seal = digest(JSON.stringify([binding, id, hit.version, row ?? hit]));
        return { owner: binding.owner, identity: family + ":" + seal, hit };
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

// Bound the aggregate too: at most 1024 candidates or roughly 4M characters,
// even with hundreds of databases. Give every owner a turn before its next hit.
function retain(batch: LocalBatch, ctx: LocalContext) {
  const cost = ({ hit }: LocalCandidate) => 1 + Math.floor((hit.content.length + hit.title.length) / 4096);
  const budget = 1024;
  if (batch.items.reduce((sum, item) => sum + cost(item), 0) <= budget) return;
  batch.partial = true;
  const plan = queryTerms(ctx.q);
  const ranked = batch.items.map((item, index) => {
    if (index % pageSize === 0) ctx.check();
    return { item, rank: score(item.hit, ctx.q, plan), turn: 0 };
  }).sort((a, b) => b.rank - a.rank || b.item.hit.updatedAt.localeCompare(a.item.hit.updatedAt) ||
    a.item.identity.localeCompare(b.item.identity));
  const turns = new Map<string, number>();
  for (const entry of ranked) {
    const id = entry.item.owner.id;
    entry.turn = turns.get(id) ?? 0;
    turns.set(id, entry.turn + 1);
  }
  batch.items = [];
  let remaining = budget;
  for (const { item } of ranked.sort((a, b) => a.turn - b.turn)) {
    if (cost(item) > remaining) continue;
    batch.items.push(item);
    remaining -= cost(item);
  }
}

export async function readLocal(ctx: LocalContext): Promise<LocalBatch> {
  const batch: LocalBatch = { items: [], partial: false, completed: 0, failed: 0 };
  const limit = Math.min(120, ctx.limit);
  let stopped = false;
  function check() {
    try { ctx.check(); } catch (error) { stopped = true; throw error; }
  }
  const guarded = { ...ctx, check };
  check();
  const registered = bindings(ctx);
  // Only one live scan at a time. No row iterator or read transaction spans an await.
  for (const binding of registered.values()) {
    await yieldTurn();
    check();
    try { verifyBinding(binding); }
    catch { batch.failed++; continue; }
    for (const family of families(binding)) {
      check();
      try {
        const source = openSource(guarded, binding, family);
        if (!source) continue;
        const items = new Map<string, LocalCandidate>();
        let populated = false;
        try {
          scan: for (const page of source.pages()) {
            populated ||= page.some(row => row.enabled === 1);
            for (const { id } of page) {
              if (!id || items.has(id)) continue;
              check();
              const item = source.read(id);
              if (!item) continue;
              if (items.size >= limit) {
                batch.partial = true;
                break scan;
              }
              items.set(id, item);
            }
            await yieldTurn();
            check();
          }
        } finally { source.close(); }
        if (populated || family !== "workspace") batch.completed++;
        batch.items.push(...items.values());
      } catch (error) {
        if (stopped) throw error;
        batch.failed++;
      }
      retain(batch, ctx);
      await yieldTurn();
    }
  }
  check();
  batch.partial ||= !!batch.failed;
  return batch;
}

/** Re-resolve both registrations; never trust an old path, an index hit or just a revision counter. */
export function recheckLocal(ctx: LocalContext, items: LocalCandidate[]): boolean {
  if (items.length > 20) return false;
  try {
    ctx.check();
    const registered = bindings(ctx);
    for (const item of items) {
      ctx.check();
      const binding = registered.get(item.owner.id);
      if (!binding || !isDeepStrictEqual(item.owner, binding.owner)) return false;
      verifyBinding(binding);
      const family = families(binding).find(key => item.identity.startsWith(key + ":"));
      if (!family) return false;
      const source = openSource(ctx, binding, family);
      if (!source) return false;
      try {
        const current = source.read(item.hit.id);
        if (!current || current.identity !== item.identity || !isDeepStrictEqual(current.hit, item.hit)) return false;
      } finally { source.close(); }
    }
    ctx.check();
    return true;
  } catch { return false; }
}
