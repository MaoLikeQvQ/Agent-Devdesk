import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { KnowledgeHit, KnowledgeQuery } from "@agent-devdesk/contracts/engine/knowledge.js";
import type { AgentReader, KnowledgeRow } from "./knowledge-types.js";
import { AppError } from "./store.js";

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const stale = () => new AppError(409, "KNOWLEDGE_STALE", "资料或权限已变化，请重新查询");
export const missing = () => new AppError(404, "KNOWLEDGE_MISSING", "资料不存在或已不可见");
const now = () => new Date().toISOString();

export function publicHit(row: KnowledgeRow): KnowledgeHit {
  const { fingerprint, evidence, ...hit } = row;
  return hit;
}

const stop = new Set([
  "什么",
  "怎么",
  "怎样",
  "是否",
  "哪个",
  "如何",
  "我们",
  "可以",
  "需要",
  "为什么",
  "这个",
  "那个",
  "时候",
  "多少",
  "一下",
  "哪些",
  "能否",
  "问题",
  "项目",
]);

// FTS5 unicode61 treats unspaced Chinese as one token. Add overlapping
// pairs at ingestion time, keeping code identifiers as separate exact terms.
export function terms(text: string) {
  const tokens = new Set<string>();
  for (const word of text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{Script=Han}]+|[a-z0-9_]+/gu) ?? []) {
    if (/^[a-z0-9_]/.test(word)) tokens.add(word);
    else if (word.length === 1) tokens.add(word);
    else for (let i = 0; i < word.length - 1; i++) tokens.add(word.slice(i, i + 2));
  }
  return [...tokens];
}

// Expand only at query time. Matching several names of one concept counts once.
const synonyms = [
  ["断网", "离线", "无网络", "没有网络", "网络中断"],
  ["移除", "删除", "删掉"],
  ["项目", "工程"],
  ["以往", "历史"],
  ["编辑", "修改"],
  ["并发", "同时"],
  ["令牌", "token", "用量"],
  ["测试", "检查", "验证"],
  ["代码", "提交"],
  ["继续", "恢复"],
  ["文档", "资料"],
  ["重启", "重新启动"],
  ["中止", "取消"],
  ["回滚", "回退"],
];

export function queryTerms(q: string) {
  const cleaned = q
    .normalize("NFKC")
    .toLowerCase()
    .replace(/为什么|怎么样|怎么|如何|是什么|请问|是否|可以|哪个|有没有|哪些|能否/g, " ");
  const groups = synonyms.filter((group) => group.some((term) => cleaned.includes(term)));
  const original = terms(cleaned)
    .filter((t) => !stop.has(t) && (t.length > 1 || /[a-z0-9_]/.test(t)))
    .slice(0, 32);
  return { original, groups, fts: [...new Set([...original, ...groups.flatMap((group) => terms(group.join(" ")))])] };
}

export function score(hit: KnowledgeHit, q: string, tokens: ReturnType<typeof queryTerms>) {
  if (!q) return 0;
  const title = hit.title.toLowerCase();
  const query = q.toLowerCase();
  const header = [title, hit.topic, hit.module, hit.applicableVersion, ...hit.tags, hit.source.label]
    .join(" ")
    .toLowerCase();
  const text = hit.content.toLowerCase();
  let rank =
    title === query ? 1000 : title.includes(query) ? 200 : header.includes(query) ? 100 : text.includes(query) ? 50 : 0;
  if (/^[a-z0-9_]+$/.test(query) && terms(title).includes(query)) rank += 300;
  const literal = rank > 0;
  let covered = 0;
  for (const token of tokens.original) {
    if (header.includes(token)) rank += 8;
    else if (text.includes(token)) rank += 2;
    else continue;
    covered++;
  }
  for (const group of tokens.groups) {
    if (!group.some((t) => header.includes(t) || text.includes(t))) continue;
    if (group.some((t) => tokens.original.includes(t) && (header.includes(t) || text.includes(t)))) continue;
    covered++;
    rank += group.some((t) => header.includes(t)) ? 5 : 2;
  }
  // Don't answer a compatibility question from incidental mentions of its subject.
  const target = /(?:支持|兼容)([\p{Script=Han}a-z0-9_]{2,20}?)(?:吗|么)?[？?]?$/u.exec(query)?.[1];
  if (!literal && target && !terms(target).some((t) => header.includes(t) || text.includes(t))) return -1;
  if (!literal && tokens.original.length >= 5 && covered < 2 && /[？?]|是否|怎么|如何/.test(q)) return -1;
  return rank;
}

type Data = { payload: string };
const parse = (row: Data): KnowledgeRow => JSON.parse(row.payload);

export class KnowledgeIndex {
  constructor(readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, topic TEXT NOT NULL,
        kind TEXT NOT NULL, status TEXT NOT NULL, task TEXT, roles TEXT NOT NULL,
        origin TEXT NOT NULL, updated TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS knowledge_topic ON knowledge(topic,task,roles);
      CREATE INDEX IF NOT EXISTS knowledge_origin ON knowledge(origin);
      CREATE INDEX IF NOT EXISTS knowledge_recent ON knowledge(updated DESC);
      CREATE TABLE IF NOT EXISTS knowledge_history (id TEXT, version INTEGER, payload TEXT, PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS knowledge_applications (
        id TEXT, version INTEGER, task TEXT, goal INTEGER, session TEXT, receipt TEXT, applied TEXT, checkId TEXT,
        PRIMARY KEY(id,version,task,goal,session,checkId)
      );
      CREATE TABLE IF NOT EXISTS knowledge_aliases (alias TEXT PRIMARY KEY, canonical TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS knowledge_edits (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS forgotten (fingerprint TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS knowledge_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT OR IGNORE INTO knowledge_state VALUES('revision','0');
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(title, terms);
    `);
    if (
      db.prepare("SELECT count(*) FROM knowledge").pluck().get() !==
      db.prepare("SELECT count(*) FROM knowledge_fts").pluck().get()
    ) {
      db.transaction(() => {
        db.exec("DELETE FROM knowledge_fts");
        const page = db.prepare<[number], Data & { rowid: number }>(
          "SELECT rowid,payload FROM knowledge WHERE rowid>? ORDER BY rowid LIMIT 256",
        );
        let last = 0;
        for (;;) {
          const batch = page.all(last);
          if (!batch.length) break;
          for (const row of batch) this.insertTerms(row.rowid, parse(row));
          last = batch[batch.length - 1].rowid;
        }
      })();
    }
  }

  get revision() {
    return this.db.prepare("SELECT value FROM knowledge_state WHERE key='revision'").pluck().get() as string;
  }

  changed() {
    this.db.prepare("UPDATE knowledge_state SET value=value+1 WHERE key='revision'").run();
  }

  get(id: string) {
    const row = this.db.prepare("SELECT payload FROM knowledge WHERE id=?").get(id) as Data | undefined;
    return row && parse(row);
  }

  canonical(tag: string): string {
    return (
      this.db.prepare<[string], { canonical: string }>("SELECT canonical FROM knowledge_aliases WHERE alias=?").get(tag)
        ?.canonical ?? tag
    );
  }

  // Alias redirects stay flat, including when reverting a previous rename.
  renameTag(from: string, to: string) {
    if (this.canonical(from) !== from || from === to) throw stale();
    const rows = this.db
      .prepare<[], Data>("SELECT payload FROM knowledge WHERE kind!='document'")
      .all()
      .map(parse)
      .filter((row) => row.tags.includes(from));
    if (!rows.length) throw missing();
    const target = this.canonical(to) === from ? to : this.canonical(to);
    this.db.prepare("DELETE FROM knowledge_aliases WHERE alias=?").run(target);
    this.db.prepare("UPDATE knowledge_aliases SET canonical=? WHERE canonical=?").run(target, from);
    this.db.prepare("INSERT INTO knowledge_aliases VALUES(?,?)").run(from, target);
    // The source, permission and evidence versions are unchanged by a label rename.
    for (const row of rows) {
      row.tags = [...new Set(row.tags.map((tag) => (tag === from ? target : tag)))];
      this.db.prepare("UPDATE knowledge SET payload=? WHERE id=?").run(JSON.stringify(row), row.id);
      this.reindex(row);
    }
    this.changed();
  }

  private reindex(row: KnowledgeRow) {
    const id = this.db.prepare("SELECT rowid FROM knowledge WHERE id=?").pluck().get(row.id);
    this.db.prepare("DELETE FROM knowledge_fts WHERE rowid=?").run(id);
    this.insertTerms(id, row);
  }

  private insertTerms(id: unknown, row: KnowledgeRow) {
    const title = [row.title, row.topic, row.module, row.applicableVersion, ...row.tags, row.source.label].join(" ");
    this.db
      .prepare("INSERT INTO knowledge_fts(rowid,title,terms) VALUES(?,?,?)")
      .run(id, terms(title).join(" "), terms(row.content).join(" "));
  }

  markEdited(id: string) {
    this.db.prepare("INSERT OR IGNORE INTO knowledge_edits VALUES(?)").run(id);
  }

  edited(id: string) {
    return !!this.db.prepare("SELECT 1 FROM knowledge_edits WHERE id=?").get(id);
  }

  rememberFingerprint(key: string) {
    this.db.prepare("INSERT OR IGNORE INTO forgotten VALUES(?)").run(key);
  }

  seen(key: string) {
    return !!this.db
      .prepare("SELECT 1 FROM forgotten WHERE fingerprint=? UNION ALL SELECT 1 FROM knowledge WHERE fingerprint=?")
      .get(key, key);
  }

  history(id: string) {
    return this.db
      .prepare<[string], Data>("SELECT payload FROM knowledge_history WHERE id=? ORDER BY version DESC")
      .all(id)
      .map((row) => publicHit(parse(row)));
  }

  // All writes run under the caller's transaction, including FTS and invalidation.
  put(row: KnowledgeRow, archive = true) {
    const previous = this.get(row.id);
    if (previous && archive) {
      this.db
        .prepare("INSERT INTO knowledge_history VALUES (?,?,?)")
        .run(row.id, previous.version, JSON.stringify(previous));
    }
    if (previous) this.erase(row.id);
    row.roles = [...new Set(row.roles)].sort();
    row.tags = [...new Set(row.tags.map((t) => this.canonical(t)))];
    row.updatedAt = now();
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO knowledge VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(
        row.id,
        row.fingerprint,
        row.topic,
        row.kind,
        row.status,
        row.source.taskId ?? null,
        JSON.stringify(row.roles),
        row.source.id,
        row.updatedAt,
        JSON.stringify(row),
      );
    this.insertTerms(lastInsertRowid, row);
    this.changed();
  }

  private erase(id: string) {
    this.db.prepare("DELETE FROM knowledge_fts WHERE rowid=(SELECT rowid FROM knowledge WHERE id=?)").run(id);
    this.db.prepare("DELETE FROM knowledge WHERE id=?").run(id);
  }

  remove(row: KnowledgeRow, forget = false) {
    if (forget) this.rememberFingerprint(row.fingerprint);
    this.erase(row.id);
    this.db.prepare("DELETE FROM knowledge_applications WHERE id=?").run(row.id);
    this.db.prepare("DELETE FROM knowledge_edits WHERE id=?").run(row.id);
    this.db.prepare("DELETE FROM knowledge_history WHERE id=?").run(row.id);
    this.changed();
  }

  byOrigin(origin: string) {
    return this.db.prepare<[string], Data>("SELECT payload FROM knowledge WHERE origin=?").all(origin).map(parse);
  }

  group(topic: string, roles: string[], taskId?: string) {
    return this.db
      .prepare<[string, string, string | null], Data>(
        "SELECT payload FROM knowledge WHERE topic=? AND roles=? AND task IS ? ORDER BY updated DESC,id",
      )
      .all(topic, JSON.stringify([...roles].sort()), taskId ?? null)
      .map(parse);
  }

  candidates(query: KnowledgeQuery, reader?: AgentReader) {
    const { q, kind, tag, topic, taskId, history, offset = 0 } = query;
    const tokens = queryTerms(this.canonical(q)).fts;
    const where: string[] = [];
    const args: (string | number)[] = [];
    const filter = (sql: string, value: string) => {
      where.push(sql);
      args.push(value);
    };
    if (reader) filter("instr(k.roles,?)>0", JSON.stringify(reader.role));
    if (reader?.taskId) filter("(k.task IS NULL OR k.task=?)", reader.taskId);
    else if (taskId && !reader) filter("k.task=?", taskId);
    else if (!history || reader) where.push("k.task IS NULL");
    if (!history || reader) where.push(reader ? "k.status='active'" : "k.status IN ('active','conflict')");
    if (kind) filter("k.kind=?", kind);
    if (query.source) filter("json_extract(k.payload,'$.source.kind')=?", query.source);
    if (query.module) filter("instr(lower(json_extract(k.payload,'$.module')),lower(?))>0", query.module);
    if (query.applicableVersion) filter("json_extract(k.payload,'$.applicableVersion')=?", query.applicableVersion);
    if (topic) filter("k.topic=?", topic);
    if (tag) filter("EXISTS(SELECT 1 FROM json_each(k.payload,'$.tags') WHERE value=?)", this.canonical(tag));
    let from = "knowledge k";
    let order = "k.updated DESC,k.id";
    if (tokens.length && (q.length > 1 || this.canonical(q) !== q)) {
      from += " JOIN knowledge_fts ON knowledge_fts.rowid=k.rowid";
      filter(
        "knowledge_fts MATCH ?",
        tokens.map((t) => '"' + t + '"' + (/^[a-z0-9_]+$/.test(t) ? "*" : "")).join(" OR "),
      );
      order = "bm25(knowledge_fts,5,1),k.updated DESC,k.id";
    } else if (q) {
      filter(
        "instr(lower(json_extract(k.payload,'$.title') || ' ' || json_extract(k.payload,'$.content')),?)>0",
        q.toLowerCase(),
      );
    }
    const clause = where.length ? " WHERE " + where.join(" AND ") : "";
    // Rank a bounded window instead of materialising the entire library per keystroke.
    const sql = "SELECT k.payload FROM " + from + clause + " ORDER BY " + order + " LIMIT ?";
    return this.db
      .prepare<(string | number)[], Data>(sql)
      .all(...args, offset + 120)
      .map(parse);
  }
}
