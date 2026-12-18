import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Role } from "@agent-devdesk/contracts/engine/contracts.js";
import type { MemoryEntry } from "@agent-devdesk/contracts/engine/memory.js";
import type {
  KnowledgeApplication,
  KnowledgeAnswer,
  KnowledgeDetail,
  KnowledgeHit,
  KnowledgeMutation,
  KnowledgeQuery,
  KnowledgeResults,
  KnowledgeSettings,
  KnowledgeSource,
  KnowledgeStatus,
} from "@agent-devdesk/contracts/engine/knowledge.js";
import type { AgentFactory } from "./agents.js";
import type { ServerConfig } from "./config.js";
import { AppError, type Store } from "./store.js";
import type { MemoryService } from "./memory.js";
import { KnowledgeDocuments } from "./knowledge-documents.js";
import { KnowledgeLearning } from "./knowledge-learning.js";
import { KnowledgeModel } from "./knowledge-model.js";
import { KnowledgeIndex, digest, missing, publicHit, queryTerms, score, stale } from "./knowledge-index.js";
import { sensitive } from "./knowledge-events.js";
import type { AgentReader, KnowledgeRow, Extraction } from "./knowledge-types.js";

const defaults: KnowledgeSettings = {
  enabled: false,
  recall: false,
  modelPolicy: "off",
  learningModel: null,
  answerModel: null,
  dailyTokens: 30000,
  revision: 0,
};
const badInput = () => new AppError(400, "KNOWLEDGE_INVALID", "条目类型不支持此操作或内容可能包含凭据");
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const clip = (text: string, q: string) => {
  if (text.length <= 650) return text;
  const lower = text.toLowerCase();
  let at = lower.indexOf(q.toLowerCase());
  if (at < 0)
    for (const word of queryTerms(q).original) {
      at = lower.indexOf(word);
      if (at >= 0) break;
    }
  const start = Math.max(0, at - 120);
  return (start ? "…" : "") + text.slice(start, start + 640) + (start + 640 < text.length ? "…" : "");
};

function fromMemory(m: MemoryEntry): KnowledgeHit {
  return {
    id: m.id,
    version: m.version,
    title: m.title,
    content: m.content,
    topic: "",
    tags: [],
    roles: [m.role],
    status: "active",
    kind: m.type,
    updatedAt: m.updatedAt,
    source: {
      id: m.id,
      kind: "memory",
      label: (m.scope === "global" ? "全局" : "项目") + " · " + m.role,
      version: String(m.version),
    },
  };
}

export class KnowledgeService {
  readonly index: KnowledgeIndex;
  readonly documents: KnowledgeDocuments;
  readonly learning: KnowledgeLearning;
  readonly model: KnowledgeModel;
  private settings: KnowledgeSettings;
  private policy = new AbortController();
  private readonly stop = new AbortController();
  private get db() {
    return this.index.db;
  }

  constructor(
    config: ServerConfig,
    private store: Store,
    factory: AgentFactory,
    private memory: MemoryService,
  ) {
    const db = new Database(join(config.dataDir, "knowledge.sqlite"));
    try {
      db.pragma("journal_mode = WAL");
      this.index = new KnowledgeIndex(db);
      this.documents = new KnowledgeDocuments(this.index, config.project);
      this.model = new KnowledgeModel(db, factory);
      const saved = db.prepare("SELECT value FROM knowledge_state WHERE key='settings'").pluck().get();
      this.settings = typeof saved === "string" ? JSON.parse(saved) : { ...defaults };
      this.learning = new KnowledgeLearning(store, db, {
        settings: () => this.settings,
        usedTokens: () => this.model.learningBudgetUsed(),
        save: (item, source, roles) => this.save(item, source, roles),
        extract: (text, signal) => this.model.extract(text, this.settings, signal),
        summarize: (topic, roles, taskId, signal) => this.summarize(topic, roles, taskId, signal),
      });
      this.learning.start();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private get revision() {
    return this.index.revision + "." + this.memory.revision;
  }
  get recall() {
    return this.settings.recall && !this.stop.signal.aborted;
  }
  cancel() {
    if (this.stop.signal.aborted) return;
    this.stop.abort();
    this.learning.close();
  }
  close() {
    this.cancel();
    this.db.close();
  }

  status(): KnowledgeStatus {
    this.documents.refresh();
    const activeTags = new Set<string>();
    const entries = this.db.prepare<[], { payload: string }>(
      "SELECT payload FROM knowledge WHERE status='active' AND task IS NULL AND kind!='document' ORDER BY updated DESC",
    );
    for (const { payload } of entries.iterate()) {
      const row: KnowledgeRow = JSON.parse(payload);
      if (row.tags.every((t) => activeTags.has(t)) || !this.valid(row)) continue;
      for (const tag of row.tags) activeTags.add(tag);
      if (activeTags.size >= 200) break;
    }
    const tags = [...activeTags].sort().slice(0, 200);
    return {
      ...this.learning.status(),
      settings: this.settings,
      usage: this.model.usage(),
      documents: this.documents.list(),
      revision: this.revision,
      tags,
    };
  }
  configure(input: KnowledgeSettings) {
    if (input.revision !== this.settings.revision) throw stale();
    const settings = { ...input, revision: input.revision + 1 };
    this.db.prepare("INSERT OR REPLACE INTO knowledge_state VALUES('settings',?)").run(JSON.stringify(settings));
    this.policy.abort();
    this.policy = new AbortController();
    this.settings = settings;
    this.index.changed();
    this.learning.changed();
  }

  private valid(row: KnowledgeRow): boolean {
    if (row.kind === "document") return this.documents.valid(row);
    if (row.kind === "summary")
      return (
        !!row.evidence?.length &&
        row.evidence.every((e) => {
          const c = this.index.get(e.id);
          return (
            c?.kind === "case" && c.version === e.version && c.status === "active" && this.learning.valid(c.source)
          );
        })
      );
    return this.learning.valid(row.source);
  }

  private get(id: string, reader?: AgentReader): KnowledgeHit {
    if (id.startsWith("M-")) {
      const m = this.memory.get(id);
      if ((reader && m.role !== reader.role) || sensitive(m.title + "\n" + m.content)) throw missing();
      return fromMemory(m);
    }
    const row = this.index.get(id);
    if (
      !row ||
      (reader &&
        (!row.roles.includes(reader.role) ||
          row.status !== "active" ||
          (row.source.taskId && row.source.taskId !== reader.taskId))) ||
      !this.valid(row)
    )
      throw missing();
    return publicHit(row);
  }

  // A TaskLead can attest to applying something it actually received. Only
  // the check record supplies an observed result. Neither implies causation.
  reportApplication(taskId: string, sessionId: string, id: string, version: number, checkId = "") {
    const task = this.store.task(taskId);
    if (task.deletedAt || !id.startsWith("K")) throw missing();
    this.readForAgent({ taskId, role: "taskLead" }, id, version);
    const received = this.store.memoryHistory
      .query({ taskId }, this.memory)
      .records.find(
        (r) =>
          r.role === "taskLead" &&
          r.sessionId === sessionId &&
          r.source !== "index" &&
          r.available &&
          r.entry.id === id &&
          r.entry.version === version,
      );
    if (!received) throw missing();
    const goal = task.goalRevision;
    if (checkId) {
      const check = this.store.deliveryCheck(taskId, checkId);
      if (!check || check.goalRevision !== goal || check.createdAt < received.firstAt) throw stale();
    }
    this.db
      .prepare("INSERT OR IGNORE INTO knowledge_applications VALUES(?,?,?,?,?,?,?,?)")
      .run(id, version, taskId, goal, sessionId, received.id, new Date().toISOString(), checkId);
    return { recorded: true };
  }

  private applications(id: string, version: number): KnowledgeApplication[] {
    const rows = this.db
      .prepare<[string, number], { task: string; goal: number; session: string; applied: string; checkId: string }>(
        "SELECT task,goal,session,applied,checkId FROM knowledge_applications WHERE id=? AND version=? ORDER BY applied DESC LIMIT 50",
      )
      .all(id, version);
    const applications: KnowledgeApplication[] = [];
    for (const row of rows) {
      const live = this.store.raw
        .prepare(
          "SELECT 1 FROM tasks t JOIN sessions s ON s.taskId=t.id WHERE t.id=? AND t.deletedAt IS NULL AND s.id=?",
        )
        .get(row.task, row.session);
      if (!live) continue;
      const result = row.checkId && this.store.deliveryCheck(row.task, row.checkId);
      applications.push({
        taskId: row.task,
        goalRevision: row.goal,
        appliedAt: row.applied,
        check:
          result && result.goalRevision === row.goal
            ? { id: result.id, exitCode: result.exitCode, codeSha: result.codeSha, candidateId: result.candidateId }
            : undefined,
      });
    }
    return applications;
  }

  hasSource(id: string, version: number) {
    try {
      return this.get(id).version === version;
    } catch {
      return false;
    }
  }

  detail(id: string, version: number): KnowledgeDetail {
    const entry = this.get(id);
    if (entry.version !== version) throw stale();
    const row = this.index.get(id);
    return {
      entry,
      applications: this.applications(id, version),
      history: this.index.history(id),
      evidence: (row?.evidence ?? []).map((e) => this.get(e.id)),
    };
  }

  search(query: KnowledgeQuery, reader?: AgentReader, full = false): KnowledgeResults {
    const tokens = queryTerms(this.index.canonical(query.q));
    const rows: KnowledgeHit[] = this.index
      .candidates(query, reader)
      .filter((r) => this.valid(r))
      .map(publicHit);
    // Original role memories remain in their own global/project databases.
    if (
      !query.tag &&
      !query.topic &&
      !query.taskId &&
      (!query.source || query.source === "memory") &&
      !query.module &&
      !query.applicableVersion
    ) {
      const roles: Role[] = reader ? [reader.role] : ["main", "taskLead", "worker"];
      for (const role of roles) {
        const phrases = [...new Set([query.q, ...tokens.original.slice(0, 4)])];
        const matches = new Map(phrases.flatMap((q) => this.memory.search({ role, q })).map((m) => [m.id, m])).values();
        for (const match of matches) {
          if (query.kind && query.kind !== match.type) continue;
          const entry = this.memory.get(match.id);
          if (!sensitive(entry.title + "\n" + entry.content)) rows.push(fromMemory(entry));
        }
      }
    }
    const ranked = rows
      .map((hit) => ({ hit, rank: score(hit, query.q, tokens) }))
      .filter((entry) => entry.rank >= 0)
      .sort(
        (a, b) => b.rank - a.rank || b.hit.updatedAt.localeCompare(a.hit.updatedAt) || a.hit.id.localeCompare(b.hit.id),
      );
    const start = query.offset ?? 0;
    const hits = ranked.slice(start, start + 20).map(({ hit }) =>
      full
        ? hit
        : {
            ...hit,
            content: clip(hit.content, query.q),
            source: { ...hit.source, excerpt: undefined },
          },
    );
    return { hits, more: ranked.length > start + 20, revision: this.revision };
  }

  // Pair conflicting observations before truncating the answer or agent context.
  // This is synchronous even when a summary is queued or learning is paused.
  private observations(matches: KnowledgeHit[]) {
    const checked = new Set<string>();
    for (const hit of matches) {
      if (hit.kind !== "case" || !hit.topic) continue;
      const key = JSON.stringify([hit.topic, hit.roles, hit.source.taskId, hit.module, hit.applicableVersion]);
      if (checked.has(key)) continue;
      checked.add(key);
      const group = this.index.group(hit.topic, hit.roles, hit.source.taskId);
      const find = (outcome: string) =>
        group.find(
          (c) =>
            c.kind === "case" &&
            c.status === "active" &&
            c.module === hit.module &&
            c.applicableVersion === hit.applicableVersion &&
            c.outcome === outcome &&
            this.valid(c),
        );
      const failure = find("failure"),
        success = find("success");
      if (failure && success) {
        return [
          publicHit(failure),
          publicHit(success),
          ...matches.filter((h) => h.id !== failure.id && h.id !== success.id),
        ];
      }
    }
    return matches;
  }

  async ask(query: KnowledgeQuery, signal: AbortSignal): Promise<KnowledgeAnswer> {
    const q = query.q.trim();
    if (!q || sensitive(q)) throw badInput();
    const { hits: results, revision } = this.search({ ...query, q, offset: 0 }, undefined, true);
    const active = results.filter((h) => h.status === "active" || h.status === "conflict");
    const matches = this.observations(active);
    const hits = matches
      .slice(0, 8)
      .map((h) => ({ ...h, content: clip(h.content, q), source: { ...h.source, excerpt: undefined } }));
    const fallback = (mode: KnowledgeAnswer["mode"], notice: string): KnowledgeAnswer => ({
      mode,
      notice,
      hits,
      parts: [],
    });
    if (!hits.length) return fallback("empty", "没有找到可用依据，请调整关键词或检查资料范围。");
    const answers = matches.filter((h) => h.kind === "qa" && same(h.title, q));
    if (
      matches !== active ||
      matches.some((h) => h.status === "conflict") ||
      new Set(answers.map((h) => h.content)).size > 1
    )
      return fallback("conflict", "找到了不同结论，请核对各条记录的适用条件和版本。");
    if (answers.length) {
      const answer = answers[0];
      return { mode: "direct", parts: [{ text: answer.content, citations: [answer.id] }], hits: [answer] };
    }
    if (this.settings.modelPolicy === "off") return fallback("extracts", "未启用问答模型，以下为本地原文。");
    const allowedDocs = new Set(
      this.documents
        .list()
        .filter((doc) => doc.allowAnswer)
        .map((doc) => doc.path),
    );
    const evidence = hits.filter((hit) => hit.kind !== "document" || allowedDocs.has(hit.source.id));
    if (!evidence.length) return fallback("extracts", "资料源未授权问答模型读取，以下为本地原文。");
    const combined = AbortSignal.any([signal, this.stop.signal, this.policy.signal]);
    let answer: KnowledgeAnswer;
    try {
      const parts = await this.model.answer(q, evidence, this.settings, combined);
      answer = parts.length ? { mode: "model", parts, hits } : fallback("extracts", "证据不足，请查阅原文。");
    } catch (error) {
      answer = fallback("extracts", error instanceof AppError ? error.message : "综合回答失败，请查阅原文或重试。");
    }
    combined.throwIfAborted();
    if (revision !== this.revision || hits.some((hit) => this.get(hit.id).version !== hit.version)) throw stale();
    return answer;
  }

  // A change to a case invalidates every dependent summary synchronously.
  private invalidate(row: KnowledgeRow) {
    if (row.kind !== "case") return;
    for (const summary of this.index.group(row.topic, row.roles, row.source.taskId)) {
      if (summary.kind === "summary") this.index.remove(summary);
    }
  }

  save(item: Extraction, source: KnowledgeSource, roles: Role[]) {
    if (!item.quote || sensitive([item.title, item.content, item.topic, ...item.tags, item.quote].join("\n"))) return;
    const fingerprint =
      source.kind === "task" && source.attemptId
        ? digest(JSON.stringify([source.kind, source.taskId, source.attemptId]))
        : digest(JSON.stringify([source.kind, source.id, source.version, item.quote]));
    this.db.transaction(() => {
      if (this.index.seen(fingerprint)) return;
      const { quote, ...fields } = item;
      const row: KnowledgeRow = {
        ...fields,
        roles: [...new Set(roles)].sort(),
        fingerprint,
        id: "K-" + randomUUID(),
        version: 1,
        source: { ...source, excerpt: quote },
        status: "active",
        updatedAt: "",
      };
      const group = this.index.group(row.topic, row.roles, source.taskId);
      if (item.kind === "case") {
        const cases = group.filter((c) => c.kind === "case" && c.status === "active");
        const opposite = cases.some(
          (c) =>
            (c.outcome === "success" && row.outcome === "failure") ||
            (c.outcome === "failure" && row.outcome === "success"),
        );
        if (opposite || row.outcome === "failure") this.invalidate(row);
        this.index.put(row);
        if (opposite || (cases.length + 1) % 3 === 0) this.learning.enqueueSummary(row.topic, row.roles, source.taskId);
      } else {
        const comparable = group.filter(
          (old) =>
            old.kind !== "case" &&
            old.kind !== "summary" &&
            old.kind !== "document" &&
            old.status !== "disabled" &&
            same(old.title, row.title) &&
            this.valid(old),
        );
        // A repeated statement is not another competing fact.
        if (comparable.some((old) => same(old.content, row.content))) return;
        const previous = comparable.length === 1 ? comparable[0] : undefined;
        if (
          previous &&
          previous.status === "active" &&
          previous.source.kind === "message" &&
          source.kind === "message" &&
          this.store.raw
            .prepare(
              "SELECT 1 FROM messages older JOIN messages newer ON newer.rowid>older.rowid WHERE older.id=? AND newer.id=?",
            )
            .get(previous.source.id, source.id) &&
          previous.source.excerpt === previous.content &&
          !same(previous.content, row.content) &&
          /改用|改为|改成|迁移到|切换到/.test(quote) &&
          !/不要|不再|不应|不必|不能|禁止|并未|没有/.test(quote) &&
          (previous.kind === row.kind || row.title === "项目包管理器") &&
          !this.index.edited(previous.id)
        ) {
          this.index.rememberFingerprint(previous.fingerprint);
          this.index.put({ ...row, id: previous.id, version: previous.version + 1 });
          return;
        }
        for (const old of comparable) {
          // No silent supersession of a confirmed or user-edited fact.
          if (old.source.kind !== "manual" && !this.index.edited(old.id) && old.status === "active")
            this.index.put({ ...old, status: "conflict", version: old.version + 1 });
          row.status = "conflict";
        }
        this.index.put(row);
      }
    })();
  }

  manage(input: KnowledgeMutation) {
    if (
      "content" in input &&
      sensitive(
        [input.title, input.topic, input.module, input.applicableVersion, ...input.tags, input.content].join("\n"),
      )
    )
      throw badInput();
    this.db.transaction(() => {
      if (input.action === "renameTag") {
        if (input.revision !== this.revision) throw stale();
        if (sensitive(input.from + "\n" + input.to)) throw badInput();
        this.index.renameTag(input.from, input.to);
        return;
      }
      if (input.action === "create") {
        const { action, ...fields } = input;
        const id = "K-" + randomUUID();
        this.index.put({
          ...fields,
          id,
          version: 1,
          fingerprint: id,
          updatedAt: "",
          status: "active",
          source: { id, kind: "manual", label: "手动创建", version: "1" },
        });
        return;
      }
      const row = this.index.get(input.id);
      if (!row || row.kind === "document" || row.kind === "summary") throw missing();
      if (row.version !== input.expectedVersion) throw stale();
      if (input.action === "summarize") {
        if (row.kind !== "case" || !this.settings.enabled || !this.valid(row)) throw badInput();
        this.learning.enqueueSummary(row.topic, row.roles, row.source.taskId);
        return;
      }
      this.invalidate(row);
      if (input.action === "forget") {
        this.index.remove(row, true);
        return;
      }
      if (!this.valid(row)) throw stale();
      this.index.markEdited(row.id);
      const next = { ...row, version: row.version + 1 };
      if (input.action === "edit") {
        const { action, id, expectedVersion, ...fields } = input;
        Object.assign(next, fields);
        if (row.status === "conflict" || row.status === "pending") next.status = "active";
        if (row.kind === "case" && fields.content !== row.content) next.outcome = "unknown";
      } else next.status = input.action === "disable" ? "disabled" : "active";
      if (next.kind === "case" && next.status === "active") this.invalidate(next);
      if (row.source.kind === "manual") next.source = { ...row.source, version: String(next.version) };
      this.index.put(next);
    })();
  }

  private async summarize(topic: string, roles: Role[], taskId: string | undefined, signal: AbortSignal) {
    const group = this.index.group(topic, roles, taskId);
    const cases = group.filter((c) => c.kind === "case" && c.status === "active" && this.valid(c));
    if (!cases.length) return;
    const success = cases.find((c) => c.outcome === "success");
    const failure = cases.find((c) => c.outcome === "failure");
    const selected = [...new Set([failure, success, ...cases].filter((c): c is KnowledgeRow => !!c))].slice(0, 20);
    const revision = this.index.revision;
    const conflict = !!success && !!failure;
    let content: string;
    if (this.settings.modelPolicy === "off") {
      content =
        "案例摘录（未推断原因）\n" +
        selected
          .slice(0, 5)
          .map((c, i) => `[${i + 1}] ${c.content.slice(0, 320)}`)
          .join("\n");
    } else {
      const parts = await this.model.summarize(selected, this.settings, signal);
      if (!parts.length) return;
      content = parts
        .map(
          (p) =>
            p.text + " " + p.citations.map((id) => "[" + (selected.findIndex((c) => c.id === id) + 1) + "]").join(""),
        )
        .join("\n");
    }
    signal.throwIfAborted();
    if (sensitive(content)) throw badInput();
    if (revision !== this.index.revision || selected.some((c) => !this.valid(c))) throw stale();
    const id = "KS-" + randomUUID();
    this.db.transaction(() => {
      for (const old of group) if (old.kind === "summary") this.index.remove(old);
      this.index.put({
        id,
        fingerprint: id,
        version: 1,
        topic,
        roles,
        kind: "summary",
        title: "经验归纳 · " + topic,
        content: (conflict ? "结果存在差异，先核对条件和反例。\n" : "") + content,
        status: conflict ? "conflict" : "active",
        updatedAt: "",
        tags: [...new Set(selected.flatMap((c) => c.tags))].slice(0, 30),
        source: { id, version: "1", kind: "summary", taskId, label: "依据 " + selected.length + " 条案例" },
        evidence: selected.map(({ id, version }) => ({ id, version })),
      });
    })();
  }

  // Role tools deliberately exclude private message references and producer IDs.
  forAgent(hit: KnowledgeHit, role: Role): MemoryEntry {
    const { kind } = hit;
    if (hit.source.kind === "memory") return this.memory.get(hit.id);
    const scope = [hit.module, hit.applicableVersion].filter(Boolean).join(" · ");
    const context =
      kind === "case" || kind === "summary"
        ? "历史经验，须按本次条件重新验证。" +
          (kind === "case" ? { success: "成功", failure: "失败", unknown: "未验证" }[hit.outcome ?? "unknown"] : "")
        : "";
    return {
      id: hit.id,
      version: hit.version,
      title: hit.title,
      role,
      scope: "project",
      type: kind === "preference" || kind === "decision" || kind === "procedure" ? kind : "fact",
      content: [scope, context, hit.content].filter(Boolean).join("\n"),
      createdAt: hit.updatedAt,
      updatedAt: hit.updatedAt,
    };
  }
  readForAgent(reader: AgentReader, id: string, version: number) {
    if (!this.recall) throw missing();
    const hit = this.get(id, reader);
    if (hit.version !== version) throw stale();
    const entry = this.forAgent(hit, reader.role);
    const single = [hit];
    if (this.observations(single) !== single) entry.content = "同主题存在相反结果，请重新调查。\n" + entry.content;
    return entry;
  }
  contextForAgent(reader: AgentReader, q: string) {
    if (!this.recall) return [];
    // Preserve a few explicit preferences even when the new task uses
    // different vocabulary. Tool searches stay restricted to matching rows.
    const preferences = this.index
      .candidates({ q: "", kind: "preference" }, reader)
      .filter((row) => this.valid(row))
      .slice(0, 3)
      .map((row) => this.forAgent(row, reader.role));
    return [...preferences, ...this.agentMatches(reader, q)];
  }

  agentMatches(reader: AgentReader, q: string) {
    if (!this.recall) return [];
    const hits = this.search({ q: q.slice(0, 500) }, reader, true).hits;
    const selected = this.observations(hits);
    return selected.map((h, i) => {
      const entry = this.forAgent(h, reader.role);
      if (selected !== hits && i < 2) entry.content = "同主题存在相反结果，请重新调查。\n" + entry.content;
      return entry;
    });
  }
}
