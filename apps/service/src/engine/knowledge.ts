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
  WorkReviewInput,
} from "@agent-devdesk/contracts/engine/knowledge.js";
import type { AgentFactory } from "./agents.js";
import type { ServerConfig } from "./config.js";
import { AppError, type Store } from "./store.js";
import type { MemoryService } from "./memory.js";
import { KnowledgeDocuments } from "./knowledge-documents.js";
import { KnowledgeLearning } from "./knowledge-learning.js";
import { WorkReviews } from "./work-reviews.js";
import { KnowledgeModel } from "./knowledge-model.js";
import { KnowledgeIndex, digest, missing, publicHit, queryTerms, score, stale, terms } from "./knowledge-index.js";
import { bypassesControls, statementTopic } from "./knowledge-statements.js";
import { applicablePersonalTopics, isPreferenceCorrection, personalPreference } from "./knowledge-preferences.js";
import { awaitingReview, reviewKnowledge } from "./knowledge-lifecycle.js";
import { deliveredChecks, deliveryStillValid, sensitive } from "./knowledge-events.js";
import type { AgentReader, KnowledgeRow, Extraction } from "./knowledge-types.js";

const defaults: KnowledgeSettings = {
  enabled: false,
  recall: false,
  shareChecks: false,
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
  if (at < 0) {
    const { topics, original } = queryTerms(q);
    for (const word of [...topics, ...original]) {
      at = lower.indexOf(word);
      if (at >= 0) break;
    }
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
  private readonly reviews: WorkReviews;
  readonly model: KnowledgeModel;
  private readonly workspaceMessage: ServerConfig["workspaceMessage"];
  private settings: KnowledgeSettings;
  private policy = new AbortController();
  private readonly stop = new AbortController();
  private readonly reviewTimer: ReturnType<typeof setInterval>;
  private get db() {
    return this.index.db;
  }

  constructor(
    config: ServerConfig,
    private store: Store,
    factory: Pick<AgentFactory, "modelSettingsStore" | "modelTransport" | "config">,
    private memory: MemoryService,
  ) {
    this.workspaceMessage = config.workspaceMessage;
    const db = new Database(join(config.dataDir, "knowledge.sqlite"));
    try {
      db.pragma("journal_mode = WAL");
      this.index = new KnowledgeIndex(db);
      this.documents = new KnowledgeDocuments(this.index, config.project);
      this.model = new KnowledgeModel(db, factory);
      const saved = db.prepare("SELECT value FROM knowledge_state WHERE key='settings'").pluck().get();
      this.settings = typeof saved === "string" ? JSON.parse(saved) : { ...defaults };
      this.reviews = new WorkReviews(this.index, {
        knowledge: db, engine: store.raw, workspace: config.workspaceReview, message: config.workspaceMessage,
      }, this.model, () => this.settings);
      this.learning = new KnowledgeLearning(store, db, {
        settings: () => this.settings,
        usedTokens: () => this.model.learningBudgetUsed(),
        save: (item, source, roles) => this.save(item, source, roles),
        delivered: seq => this.learnDelivery(seq),
        extract: (text, signal) => this.model.extract(text, this.settings, signal),
        summarize: (topic, roles, taskId, signal) => this.summarize(topic, roles, taskId, signal),
      }, config.workspaceMessage, this.reviews, config.updates);
      this.reconcileLearnedStatements();
      this.pauseDue();
      this.learning.start();
      this.reviewTimer = setInterval(() => {
        try {
          this.pauseDue();
        } catch {
          console.error("无法检查知识期限，下次读取时重试");
        }
      }, 60_000);
      this.reviewTimer.unref();
    } catch (error) {
      db.close();
      throw error;
    }
  }

  // Also run at read and write boundaries. A sleeping computer, paused
  // learning queue or delayed timer must not extend a grant or a deadline.
  private pauseDue() {
    const due = this.index.due(new Date().toISOString());
    if (!due.length) return;
    this.db.transaction(() => {
      for (const row of due) {
        if (this.index.get(row.id)?.version !== row.version) continue;
        this.invalidate(row);
        this.index.put({ ...row, status: "pending", version: row.version + 1 });
      }
    })();
  }

  // Existing user-approved records keep their identity and permissions. For
  // automatically extracted rules, archive any correction under the same ID.
  private reconcileLearnedStatements() {
    const keys = ["statement-policy-v1", "statement-policy-v2"];
    if (keys.every(key => this.db.prepare("SELECT 1 FROM knowledge_state WHERE key=?").get(key))) return;
    this.db.transaction(() => {
      const records = this.db.prepare<[], { payload: string }>(`
        SELECT payload FROM knowledge k WHERE k.status='active' AND k.kind IN ('preference','fact','decision','procedure','case')
        AND json_extract(k.payload,'$.source.kind')='message'
        AND NOT EXISTS (SELECT 1 FROM knowledge_edits e WHERE e.id=k.id)
        ORDER BY updated, rowid
      `).all();
      for (const { payload } of records) {
        const old: KnowledgeRow = JSON.parse(payload);
        if (this.index.get(old.id)?.version !== old.version) continue;
        if (bypassesControls([old.content, old.title, old.topic, ...old.tags].join("\n"))) {
          this.invalidate(old);
          this.index.put({ ...old, status: "pending", version: old.version + 1 });
          continue;
        }
        if (old.kind === "case") continue;
        const topic = statementTopic(old.content);
        if (!topic || topic === old.topic || old.source.excerpt !== old.content || !this.valid(old)) continue;
        const row = { ...old, topic, title: topic, version: old.version + 1 };
        this.saveStatement(row, true);
      }
      for (const key of keys) this.db.prepare("INSERT OR IGNORE INTO knowledge_state VALUES(?, '1')").run(key);
    })();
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
    clearInterval(this.reviewTimer);
    this.learning.close();
  }
  close() {
    this.cancel();
    this.db.close();
  }

  status(): KnowledgeStatus {
    this.pauseDue();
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
    this.db.transaction(() => {
      if (settings.shareChecks && !this.settings.shareChecks) {
        // Jobs created before opt-in may still be waiting in the learning queue.
        this.db.prepare("INSERT OR REPLACE INTO knowledge_state VALUES('share-checks-after',?)").run(String(this.store.lastSeq));
      }
      this.db.prepare("INSERT OR REPLACE INTO knowledge_state VALUES('settings',?)").run(JSON.stringify(settings));
      this.index.changed();
    })();
    this.policy.abort();
    this.policy = new AbortController();
    this.settings = settings;
    this.learning.changed();
  }

  private valid(row: KnowledgeRow): boolean {
    if (row.kind === "document") return this.documents.valid(row);
    if (row.review) return this.reviews.valid(row.review, row.source.version);
    if (row.experience) {
      const parent = this.index.get(row.source.id);
      return !!parent && parent.kind === "case" && parent.status === "active"
        && (!row.autoCheck || parent.roles.includes("taskLead"))
        && parent.source.version === row.source.version && parent.outcome === row.outcome
        && (row.deliverySeq === undefined || deliveryStillValid(this.store.raw, row.deliverySeq, parent.source))
        && this.learning.valid(parent.source);
    }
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
    this.pauseDue();
    if (id.startsWith("M-")) {
      const m = this.memory.get(id);
      if ((reader && m.role !== reader.role) || sensitive(m.title + "\n" + m.content)) throw missing();
      return fromMemory(m);
    }
    const row = this.index.get(id);
    if (
      !row ||
      (reader &&
        ((row.autoCheck && !this.settings.shareChecks) ||
          !row.roles.includes(reader.role) ||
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
    const check = checkId ? this.store.deliveryCheck(taskId, checkId) : undefined;
    if (checkId && (!check || check.goalRevision !== goal || check.createdAt < received.firstAt)) throw stale();
    this.db.transaction(() => {
      this.db.prepare("INSERT OR IGNORE INTO knowledge_applications VALUES(?,?,?,?,?,?,?,?)")
        .run(id, version, taskId, goal, sessionId, received.id, new Date().toISOString(), checkId);
      const row = this.index.get(id);
      if (check && check.exitCode !== 0 && row?.experience) this.pauseExperience(row);
    })();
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

  review(scope: "workspace" | "engine", input: WorkReviewInput, cancel: AbortSignal) {
    return this.reviews.handle(scope, input, AbortSignal.any([cancel, this.policy.signal, this.stop.signal]));
  }

  detail(id: string, version: number): KnowledgeDetail {
    const entry = this.get(id);
    if (entry.version !== version) throw stale();
    const row = this.index.get(id);
    return {
      entry,
      applications: this.applications(id, version),
      history: this.index.history(id),
      evidence: row?.experience && !row.review ? [this.get(row.source.id)] : (row?.evidence ?? []).map((e) => this.get(e.id)),
    };
  }

  search(query: KnowledgeQuery, reader?: AgentReader, full = false): KnowledgeResults {
    this.pauseDue();
    const tokens = queryTerms(this.index.canonical(query.q));
    const rows: KnowledgeHit[] = this.index
      .candidates(query, reader, tokens, !!this.settings.shareChecks)
      .filter((r) => this.valid(r))
      .map(publicHit);
    // Original role memories remain in their own global/project databases.
    if (
      !query.view &&
      !query.tag &&
      !query.topic &&
      !query.taskId &&
      (!query.source || query.source === "memory") &&
      !query.module &&
      !query.applicableVersion
    ) {
      const roles: Role[] = reader ? [reader.role] : ["main", "taskLead", "worker"];
      for (const role of roles) {
        const phrases = [...new Set([query.q, ...tokens.original.slice(0, 4), ...tokens.topics])];
        const matches = new Map(phrases.flatMap((q) => this.memory.search({ role, q }, true)).map((m) => [m.id, m])).values();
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
    if (!q || sensitive(q) || query.view === "review") throw badInput();
    const { hits: results, revision } = this.search({ ...query, q, offset: 0 }, undefined, true);
    const active = results.filter((h) => (!h.autoCheck || this.settings.shareChecks) &&
      (h.status === "active" || h.status === "conflict"));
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
    this.pauseDue();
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
    this.pauseDue();
    const material = [item.title, item.content, item.topic, ...item.tags, item.quote].join("\n");
    if (!item.quote || sensitive(material) || (source.kind === "message" && bypassesControls(material))) return;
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
      if (item.kind === "case") {
        const group = this.index.group(row.topic, row.roles, source.taskId);
        const cases = group.filter((c) => c.kind === "case" && c.status === "active");
        const opposite = cases.some(
          (c) =>
            (c.outcome === "success" && row.outcome === "failure") ||
            (c.outcome === "failure" && row.outcome === "success"),
        );
        if (opposite || row.outcome === "failure") this.invalidate(row);
        this.index.put(row);
        this.shareCheck(row);
        if (opposite || (cases.length + 1) % 3 === 0) this.learning.enqueueSummary(row.topic, row.roles, source.taskId);
      } else {
        this.saveStatement(row);
      }
    })();
  }

  private supersedes(newer: KnowledgeRow, older: KnowledgeRow): boolean {
    if (
      newer.source.kind !== "message" ||
      older.source.kind !== "message" ||
      older.source.excerpt !== older.content ||
      newer.source.excerpt !== newer.content ||
      (older.kind !== newer.kind && newer.title !== "项目包管理器" && newer.title !== "项目数据库") ||
      (!/改用|改为|改成|迁移到|切换到/.test(newer.content) && !isPreferenceCorrection(newer.content)) ||
      /不要|不再|不应|不必|不能|禁止|并未|没有/.test(newer.content) ||
      this.index.edited(older.id) ||
      this.index.edited(newer.id)
    ) return false;
    if (newer.source.id.startsWith("workspace:") || older.source.id.startsWith("workspace:")) {
      const createdAt = (id: string) => id.startsWith("workspace:") ? this.workspaceMessage?.(id)?.createdAt
        : this.store.raw.prepare<[string], { createdAt: string }>("SELECT createdAt FROM messages WHERE id=?").get(id)?.createdAt;
      const a = createdAt(newer.source.id), b = createdAt(older.source.id);
      return !!a && !!b && a > b;
    }
    return !!this.store.raw
      .prepare(
        "SELECT 1 FROM messages older JOIN messages newer ON newer.rowid>older.rowid WHERE older.id=? AND newer.id=?",
      )
      .get(older.source.id, newer.source.id);
  }

  private saveStatement(row: KnowledgeRow, existing = false) {
    const comparable = this.index.group(row.topic, row.roles, row.source.taskId).filter(
      (old) =>
        old.id !== row.id &&
        old.kind !== "case" &&
        old.kind !== "summary" &&
        old.kind !== "document" && !old.experience &&
        old.module === row.module &&
        old.applicableVersion === row.applicableVersion &&
        old.status !== "disabled" &&
        old.status !== "pending" &&
        same(old.title, row.title) &&
        this.valid(old),
    );
    // A repeated statement is not another competing fact.
    const preference = row.kind === "preference" && personalPreference(row.content);
    if (comparable.some((old) => same(old.content, row.content) ||
      (preference && old.kind === "preference" && personalPreference(old.content)?.value === preference.value))) {
      if (existing) this.index.put({ ...row, status: "disabled" });
      return;
    }
    // A retry of an earlier message can finish after its explicit correction.
    // Order by original input, never by the background job's completion time.
    if (comparable.some((old) => old.status === "active" && this.supersedes(old, row))) {
      this.index.put({ ...row, status: "disabled" });
      return;
    }
    if (comparable.length && comparable.every((old) => this.supersedes(row, old))) {
      const previous = comparable[0];
      if (!existing && comparable.length === 1) {
        this.index.rememberFingerprint(previous.fingerprint);
        this.index.put({
          ...row, id: previous.id, version: previous.version + 1,
          reviewAt: previous.reviewAt, expiresAt: previous.expiresAt,
        });
      } else {
        // Multiple IDs may already be referenced by historical receipts.
        for (const old of comparable)
          this.index.put({ ...old, status: "disabled", version: old.version + 1 });
        this.index.put(row);
      }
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

  private pauseExperience(row: KnowledgeRow) {
    this.index.put({ ...row, status: "pending", reviewAt: new Date().toISOString(), version: row.version + 1 });
  }

  private learnDelivery(seq: number) {
    this.pauseDue();
    for (const { taskId, checkId } of deliveredChecks(this.store.raw, seq)) {
      const fingerprint = digest(JSON.stringify(["task", taskId, "check:" + checkId]));
      const value = this.db.prepare("SELECT payload FROM knowledge WHERE fingerprint=? AND status='active'").pluck().get(fingerprint);
      if (typeof value !== "string") continue;
      const parent: KnowledgeRow = JSON.parse(value);
      if (parent.outcome === "success" && !this.index.edited(parent.id) && this.valid(parent))
        this.shareCheck(parent, seq);
    }
  }

  private shareCheck(row: KnowledgeRow, deliverySeq?: number) {
    if (!this.settings.shareChecks || !this.settings.enabled || row.source.kind !== "task" ||
        !row.source.attemptId?.startsWith("check:") || !row.source.taskId ||
        !row.roles.includes("taskLead") || (row.outcome !== "success" && row.outcome !== "failure")) return;
    const after = this.db.prepare("SELECT value FROM knowledge_state WHERE key='share-checks-after'").pluck().get();
    const seq = Number(row.source.id.replace(/^event:/, ""));
    if (typeof after !== "string" || !(seq > Number(after))) return;
    const name = row.topic.replace(/^检查 /, "").trim();
    const checkId = row.source.attemptId.slice(6);
    if (!name || name.length > 100 || /[\n\r<>`$|;&/\\]/.test(name) || bypassesControls(name) ||
        name.includes(row.source.taskId) || name.includes(checkId)) return;
    const check = this.store.raw.prepare<[string, string, string], { phase: string | null }>(
      "SELECT phase FROM checks WHERE taskId=? AND id=? AND trim(command)<>?",
    ).get(row.source.taskId, checkId, name);
    if (!check) return;
    // A passing source/candidate check is private until the final version is proven.
    if (!deliverySeq && row.outcome === "success" && check.phase) return;
    if (row.outcome === "failure") {
      for (const prior of this.index.group(row.topic, ["taskLead"])) {
        if (prior.deliverySeq && prior.deliverySeq < seq && prior.status === "active") this.pauseExperience(prior);
      }
    }
    this.publishExperience(row, {
      action: "publishExperience", id: row.id, expectedVersion: row.version,
      title: row.title, topic: row.topic, tags: [deliverySeq ? "交付复验" : "检查历史"], roles: ["taskLead"],
      content: deliverySeq
        ? `「${name}」曾在正式合入后复验通过。涉及同一行为时，将它列入候选检查，并在合入后对照当前目标复测。`
        : "历史检查「" + name + "」" + (row.outcome === "success" ? "通过" : "失败") + "。",
    }, { deliverySeq });
  }

  private publishExperience(row: KnowledgeRow, input: Extract<KnowledgeMutation, { action: "publishExperience" }>, automatic?: { deliverySeq?: number }) {
    if (
      row.kind !== "case" || row.status !== "active" || row.source.kind !== "task" ||
      !row.source.taskId || !row.source.attemptId?.startsWith("check:") ||
      (row.outcome !== "success" && row.outcome !== "failure") || !this.valid(row)
    ) throw badInput();
    const { action, id, expectedVersion, ...fields } = input;
    if (bypassesControls([fields.title, fields.content, fields.topic, ...fields.tags].join("\n"))) throw badInput();
    // A separate entry grants access only to the lesson.
    // The original task, check, raw output and role grants never travel with it.
    const fingerprint = digest(JSON.stringify([automatic ? "check" : "experience", id, fields.title, fields.content]));
    if (this.index.seen(fingerprint)) {
      if (automatic) return;
      throw stale();
    }
    this.index.put({
      ...fields,
      id: "K-" + randomUUID(),
      fingerprint,
      version: 1,
      status: "active",
      updatedAt: "",
      experience: true,
      autoCheck: automatic ? true : undefined,
      deliverySeq: automatic?.deliverySeq,
      kind: "procedure",
      outcome: row.outcome,
      reviewAt: new Date(Date.now() + 90 * 86400_000).toISOString(),
      source: { id, kind: automatic ? "task" : "manual", label: automatic?.deliverySeq ? "正式交付复验" :
        automatic ? "自动提取的检查结果" : "用户提炼的检查经验", version: row.source.version },
    });
  }

  manage(input: KnowledgeMutation) {
    this.pauseDue();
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
      if (input.action === "publishExperience") return this.publishExperience(row, input);
      if (input.action === "summarize") {
        if (row.kind !== "case" || !this.settings.enabled || !this.valid(row)) throw badInput();
        this.learning.enqueueSummary(row.topic, row.roles, row.source.taskId);
        return;
      }
      this.invalidate(row);
      if (input.action === "forget") {
        if (row.kind === "case") {
          for (const derived of this.index.byOrigin(row.id)) {
            if (derived.experience) this.index.remove(derived, true);
          }
        }
        this.index.remove(row, true);
        return;
      }
      if (!this.valid(row)) throw stale();
      if (input.action === "schedule" || input.action === "verify") {
        const reviewed = reviewKnowledge(row, input, new Date().toISOString());
        if (input.action === "verify" && awaitingReview(row) && row.source.kind === "message" &&
            row.kind !== "case" && this.index.group(row.topic, row.roles, row.source.taskId).some(other =>
              other.status === "active" && other.module === row.module && other.applicableVersion === row.applicableVersion &&
              same(other.title, row.title) && this.valid(other))) {
          throw new AppError(409, "KNOWLEDGE_REVIEW_CONFLICT", "已有同主题的有效约定，请先核对现行版本");
        }
        if (input.action === "verify") this.index.markEdited(row.id);
        this.index.put(reviewed);
        return;
      }
      if (input.action === "restore" && row.status !== "disabled") throw badInput();
      this.index.markEdited(row.id);
      const next = { ...row, version: row.version + 1 };
      if (input.action === "edit") {
        if (row.autoCheck) throw badInput();
        const { action, id, expectedVersion, ...fields } = input;
        Object.assign(next, fields);
        delete next.lastVerifiedAt;
        if (row.status === "conflict" || (row.status === "pending" && !awaitingReview(row))) next.status = "active";
        if (row.kind === "case" && fields.content !== row.content) next.outcome = "unknown";
      } else {
        if (input.action === "disable" && awaitingReview(row)) throw badInput();
        next.status = input.action === "disable" ? "disabled" : "active";
      }
      if (next.kind === "case" && next.status === "active") this.invalidate(next);
      if (row.source.kind === "manual" && !row.experience) next.source = { ...row.source, version: String(next.version) };
      this.index.put(next);
    })();
  }

  private async summarize(topic: string, roles: Role[], taskId: string | undefined, signal: AbortSignal) {
    this.pauseDue();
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
    this.pauseDue();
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
      hit.autoCheck ? "仅供规划回归范围，须重新验证。"
      : hit.experience && hit.source.id.startsWith("review:") ? "历史复盘仅供排查，报告中的判断须按当前代码和检查重新核对。"
      : hit.experience
        ? "用户提炼的历史经验，原检查" + (hit.outcome === "success" ? "通过" : "失败") + "。需在当前版本重新验证。"
        : kind === "case" || kind === "summary"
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
    if (!this.recall || !q.trim()) return [];
    // TaskLead wakes on structured lifecycle events too. Their first 500
    // characters often contain IDs instead of the work to be verified.
    if (reader.role === "taskLead" && reader.taskId && q.trimStart().startsWith("{")) {
      const task = this.store.task(reader.taskId);
      if (task.deletedAt) return [];
      q = task.title + "\n" + task.confirmedGoal;
    }
    // Keywords alone must not pull personal details into unrelated tasks.
    // Direct authorised search remains available independently.
    const checks = new Set<string>();
    const text = q.toLowerCase();
    const queryTokens = new Set(terms(text.slice(0, 500)));
    const question = q.slice(0, 500);
    const tokens = queryTerms(this.index.canonical(question));
    const hits = this.search({ q: question }, reader, true).hits.filter(hit => {
      if (hit.kind === "preference" && personalPreference(hit.content)) return false;
      // Generated category labels are useful in manual searches, but aren't
      // evidence that two business rules concern the same subject.
      if (hit.source.kind === "message") {
        const tags = hit.tags.filter(t => !["用户约定", "项目事实", "个人偏好"].includes(t));
        if (tags.length !== hit.tags.length && score({ ...hit, tags }, question, tokens) <= 0) return false;
      }
      // A merge log may match another task's title. It has neither reusable
      // instructions nor a grant to inject its original identifiers.
      if (hit.source.attemptId?.startsWith("merge:") ||
          (hit.kind === "summary" && hit.topic === "项目合入")) return false;
      if (hit.experience && [hit.module, hit.applicableVersion].some(scope =>
        scope && !text.includes(scope.toLowerCase()))) return false;
      if (!hit.autoCheck) return true;
      // Keep one success and one counterexample per relevant check. Don't
      // spend the budget on every past run or on generic words like "检查".
      const name = hit.topic.replace(/^检查 /, "").toLowerCase();
      const key = JSON.stringify([name, hit.outcome]);
      const subject = name.replace(/检查|回归|验证|测试|正式|候选|复验|全量|通过|失败|\b(?:tests?|check|regression)\b/g, " ");
      if (checks.has(key) || !terms(subject).some(token => token.length > 1 && queryTokens.has(token))) return false;
      checks.add(key);
      return checks.size <= 4;
    });
    const entries = this.agentEntries(reader, hits);
    const { subject, topics } = tokens;
    const preferences = entries.filter(e => e.type === "preference");
    const preferred = subject && preferences.some(e => same(e.title, subject)) ? [subject] : topics;
    const matches = (entry: MemoryEntry) => preferred.includes(entry.title.trim().toLowerCase());
    const relevant = preferences.some(matches)
      ? entries.filter(e => e.type !== "preference" || matches(e)) : entries;

    const defaults: MemoryEntry[] = [];
    if (reader.role === "main") {
      const selected = new Set<string>();
      for (const row of this.index.personal(applicablePersonalTopics(q))) {
        const topic = personalPreference(row.content)?.topic;
        if (!topic || selected.has(topic) || row.module || row.applicableVersion || !this.valid(row)) continue;
        selected.add(topic);
        defaults.push(this.forAgent(row, reader.role));
      }
    }

    // Never keep a second unversioned profile in the prompt. Resolve project
    // facts from current grants only when the question calls for an overview.
    const overview = /项目(?:概况|概览|架构|画像|约定|规范|技术栈)|(?:介绍|熟悉)(?:一下)?(?:当前|这个|本)?项目/.test(q);
    const context = overview
      ? this.search({ q: "", view: "project" }, reader, true).hits
          .filter(hit => !hit.source.taskId).slice(0, 6).map(hit => this.forAgent(hit, reader.role))
      : [];
    const ordered = [...defaults, ...relevant, ...context];
    return [...new Map(ordered.map(entry => [entry.id, entry])).values()];
  }

  agentMatches(reader: AgentReader, q: string) {
    if (!this.recall) return [];
    const hits = this.search({ q: q.slice(0, 500) }, reader, true).hits;
    return this.agentEntries(reader, hits);
  }

  private agentEntries(reader: AgentReader, hits: KnowledgeHit[]) {
    const selected = this.observations(hits);
    return selected.map((h, i) => {
      const entry = this.forAgent(h, reader.role);
      if (selected !== hits && i < 2) entry.content = "同主题存在相反结果，请重新调查。\n" + entry.content;
      return entry;
    });
  }
}
