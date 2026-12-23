import { randomUUID } from "node:crypto";
import type { KnowledgeSettings, WorkReviewInput, WorkReviewResult } from "@agent-devdesk/contracts/engine/knowledge.js";
import { userTurn } from "./knowledge-events.js";
import { reviewIntent } from "./knowledge-intent.js";
import { digest, missing, stale, type KnowledgeIndex } from "./knowledge-index.js";
import type { KnowledgeModel } from "./knowledge-model.js";
import { AppError } from "./store.js";
import {
  prohibited, readWorkTask, workEvidence, type TaskRef, type WorkEvidence, type WorkRef, type WorkSources,
} from "./work-evidence.js";

type Scope = TaskRef["scope"];
type Decision = { enabled: boolean; anchor?: string; version?: string };
type Transition = { seq: number; id: string; status: string };
export type ReviewJob = { type: "review"; ref: WorkRef; automatic: boolean };
type Enqueue = (job: ReviewJob) => void;
const taskKey = (ref: TaskRef) => [ref.scope, ref.taskId, ref.goalRevision].join("/");
const pendingKey = (scope: Scope, session: string) => [scope, "pending", session].join("/");
const unavailable = () => new AppError(409, "REVIEW_UNAVAILABLE", "没有可复盘的有效结果，或原内容不允许学习");
const saved = { scheduled: false, saved: true };

export class WorkReviews {
  constructor(
    private readonly index: KnowledgeIndex,
    private readonly sources: WorkSources,
    private readonly model: KnowledgeModel,
    private readonly settings: () => KnowledgeSettings,
  ) {
    index.db.exec(`
      CREATE TABLE IF NOT EXISTS work_review_requests (key TEXT PRIMARY KEY, decision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_review_cursor (scope TEXT PRIMARY KEY, afterSeq INTEGER NOT NULL, autoAfter INTEGER);
    `);
  }

  private get db() { return this.index.db; }

  // A separate cursor lets an idle workspace hand over to the Git runtime.
  // Never backfill the interval before the project opted in.
  changed() {
    const { enabled, reviewWork } = this.settings();
    if (!enabled) {
      this.db.exec("DELETE FROM work_review_cursor; DELETE FROM work_review_requests; DELETE FROM learning_jobs WHERE type IN ('review','reviewTurn')");
      return;
    }
    if (!reviewWork) this.db.prepare("DELETE FROM learning_jobs WHERE type='review' AND json_extract(pointer,'$.automatic')=1").run();
    const prepare = this.db.prepare(`INSERT INTO work_review_cursor VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET
      autoAfter=CASE WHEN excluded.autoAfter IS NULL THEN NULL ELSE coalesce(autoAfter,excluded.autoAfter) END`);
    for (const scope of ["engine", "workspace"] as const) {
      const source = scope === "engine" ? this.sources.engine : this.sources.workspace?.db;
      if (!source) continue;
      const last = source.prepare(scope === "engine" ? "SELECT max(seq) FROM events" : "SELECT max(seq) FROM task_events").pluck().get() ?? 0;
      prepare.run(scope, last, reviewWork ? last : null);
    }
  }

  private decision(key: string): Decision | undefined {
    const raw = this.db.prepare("SELECT decision FROM work_review_requests WHERE key=?").pluck().get(key);
    return typeof raw === "string" ? JSON.parse(raw) : undefined;
  }

  private decide(key: string, value?: Decision) {
    if (value) this.db.prepare("INSERT OR REPLACE INTO work_review_requests VALUES(?,?)").run(key, JSON.stringify(value));
    else this.db.prepare("DELETE FROM work_review_requests WHERE key=?").run(key);
  }

  private validDecision(decision: Decision, session: string | null) {
    if (!decision.enabled) return false;
    if (!decision.anchor) return true;
    const user = userTurn(this.sources.engine, decision.anchor, this.sources.message);
    return user?.sessionId === session && digest(user.content) === decision.version;
  }

  // Only a unique task from this chat may inherit a request. A follow-up
  // conversation must never bind an old instruction to unrelated work.
  private candidates(scope: Scope, session: string) {
    if (scope === "engine") return this.sources.engine!.prepare<[string], { id: string }>(`
      SELECT id FROM tasks WHERE originMainSessionId=? AND status<>'completed' AND deletedAt IS NULL LIMIT 32`).all(session);
    const { db, projectId } = this.sources.workspace!;
    return db.prepare<[string, string], { id: string }>(`SELECT id FROM records WHERE kind='task' AND owner=?
      AND json_extract(body,'$.originMainSessionId')=? AND json_extract(body,'$.status')<>'delivered'
      AND coalesce(json_extract(body,'$.plan.integration'),1)=1 LIMIT 32`).all(projectId, session);
  }

  turn(id: string, automatic: boolean, enqueue: Enqueue) {
    const scope = id.startsWith("workspace:") ? "workspace" : "engine";
    if (scope === "workspace" && !this.sources.workspace) return;
    const user = userTurn(this.sources.engine, id, this.sources.message);
    if (!user) return true;
    const intent = reviewIntent(user.content);
    if (automatic && scope === "engine" && !intent) {
      automatic = !!this.sources.engine!.prepare(`SELECT 1 FROM events
        WHERE seq>? AND kind='message' AND sessionId=? AND json_extract(data,'$.message.id')=? ORDER BY seq DESC LIMIT 1`)
        .get(this.db.prepare("SELECT autoAfter FROM work_review_cursor WHERE scope='engine'").pluck().get(), user.sessionId, id);
    }
    this.bind(id, scope, user, intent, automatic, enqueue);
    return !!intent;
  }

  private bind(id: string, scope: Scope, user: { content: string; sessionId: string },
    intent: ReturnType<typeof reviewIntent>, automatic: boolean, enqueue: Enqueue) {
    const pending = pendingKey(scope, user.sessionId);
    const waiting = this.decision(pending);
    if (waiting) this.decide(pending);
    const denied = intent === "deny";
    const requested = intent === "later";
    if (!denied && (requested || (automatic && this.settings().reviewWork))) {
      const edit = workEvidence(this.sources, { turn: id });
      if (edit) {
        if (edit.outcome !== "failure") enqueue({ type: "review", ref: { turn: id }, automatic: !requested });
        return;
      }
    }
    if (!intent || (!denied && prohibited(user.content))) return;
    const tasks = this.candidates(scope, user.sessionId);
    const named = tasks.filter(t => user.content.includes(t.id));
    const mentions = user.content.match(/\bT-[a-z0-9]+\b|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi);
    if (mentions && (new Set(mentions).size !== 1 || !named.some(t => t.id === mentions[0]))) return;
    if (denied && !named.length && !/任务|复盘|完成后|取消预约/.test(user.content)) return;
    const target = named.length === 1 ? named[0] : tasks.length === 1 ? tasks[0] : undefined;
    const decision = { enabled: !denied, anchor: id, version: digest(user.content) };
    if (!target) {
      if (!tasks.length && !denied) this.decide(pending, decision);
      return;
    }
    const task = readWorkTask(this.sources, scope, target.id);
    if (task) this.decide(taskKey({ scope, taskId: target.id, goalRevision: task.goalRevision }), decision);
  }

  collect(enqueue: Enqueue) {
    let more = false;
    const cursors = this.db.prepare<[], { scope: Scope; afterSeq: number; autoAfter: number | null }>(
      "SELECT * FROM work_review_cursor").all();
    for (const { scope, afterSeq, autoAfter } of cursors) {
      const workspace = this.sources.workspace;
      if (scope === "workspace" && !workspace) continue;
      const source = scope === "workspace" ? workspace!.db : this.sources.engine!;
      const last = Number(source.prepare(scope === "engine" ? "SELECT max(seq) FROM events" : "SELECT max(seq) FROM task_events").pluck().get());
      if (last <= afterSeq) continue;
      const rows = scope === "engine"
        ? source.prepare<[number, number], Transition>(`
          SELECT seq,taskId id,json_extract(data,'$.task.status') status FROM events
          WHERE seq>? AND seq<=? AND kind='task' AND json_extract(data,'$.task.status') IN ('queued','completed')
            AND NOT EXISTS (SELECT 1 FROM events p WHERE p.taskId=events.taskId AND p.seq<events.seq AND p.kind='task'
              AND json_extract(p.data,'$.task.status')=json_extract(events.data,'$.task.status'))
          ORDER BY seq LIMIT 64`).all(afterSeq, last)
        : source.prepare<[number, number, string], Transition>(`
          SELECT e.seq,e.task_id id,coalesce(json_extract(e.body,'$.data.status'),'created') status FROM task_events e
          JOIN records t ON t.id=e.task_id AND t.kind='task'
          WHERE e.seq>? AND e.seq<=? AND t.owner=? AND (json_extract(e.body,'$.kind')='task.created' OR
            (json_extract(e.body,'$.kind')='task.status_changed' AND json_extract(e.body,'$.data.status')='delivered'))
          ORDER BY e.seq LIMIT 64`).all(afterSeq, last, workspace!.projectId);
      for (const row of rows) {
        const task = readWorkTask(this.sources, scope, row.id);
        if (!task) continue;
        const ref: TaskRef = { scope, taskId: row.id, goalRevision: task.goalRevision };
        const key = taskKey(ref);
        const finished = row.status === "completed" || row.status === "delivered";
        if (!finished && task.sessionId && (!task.workspace?.plan || task.workspace.plan.integration)) {
          const pending = pendingKey(scope, task.sessionId);
          const waiting = this.decision(pending);
          if (waiting) {
            this.decide(pending);
            const others = this.candidates(scope, task.sessionId).some(candidate => candidate.id !== row.id);
            if (!others && !this.decision(key) && this.validDecision(waiting, task.sessionId))
              this.decide(key, waiting);
          }
        }
        if (!finished) continue;
        const decision = this.decision(key);
        if (decision ? this.validDecision(decision, task.sessionId) : autoAfter !== null && row.seq > autoAfter)
          enqueue({ type: "review", ref, automatic: !decision });
      }
      const next = rows.length === 64 ? rows.at(-1)!.seq : last;
      this.db.prepare("UPDATE work_review_cursor SET afterSeq=? WHERE scope=?").run(next, scope);
      if (next < last) more = true;
    }
    return more;
  }

  private fingerprint(ref: WorkRef, evidence: WorkEvidence) {
    return digest(JSON.stringify(["review", ref, evidence.version]));
  }

  private async draft(work: WorkEvidence, signal: AbortSignal) {
    const settings = this.settings();
    let lines: string[];
    if (settings.enabled && settings.modelPolicy !== "off") {
      const parts = await this.model.review(work, settings, signal);
      const labels = [...work.facts.map(item => item.title), "服务端验证记录"];
      lines = parts.map(part => part.text + "（依据 " +
        [...new Set(part.citations.map(id => labels[Number(id) - 1]))].join("、") + "）");
    } else {
      lines = work.facts.slice(1).map(fact => fact.title + " · " + fact.content);
    }
    signal.throwIfAborted();
    if (!lines.length) return;
    const content = [...lines, work.verification].join("\n");
    if (content.length > 12000 || prohibited(content)) throw unavailable();
    return { version: work.version, title: work.title, content };
  }

  private save(ref: WorkRef, work: WorkEvidence, draft: { title: string; content: string }) {
    if (prohibited(draft.title + "\n" + draft.content)) throw unavailable();
    const fingerprint = this.fingerprint(ref, work);
    if (this.index.seen(fingerprint)) return;
    const edit = "turn" in ref;
    this.index.put({
      id: "K-" + randomUUID(), version: 1, fingerprint, kind: "procedure", status: "active",
      title: draft.title, content: draft.content, topic: draft.title, tags: [], roles: ["main"],
      experience: true, outcome: work.outcome, review: ref, updatedAt: "",
      reviewAt: new Date(Date.now() + 90 * 86400_000).toISOString(),
      source: { id: "review:" + fingerprint, kind: edit ? "message" : "task", version: work.version,
        label: (edit ? "会话修改 · " : "任务 · ") + work.title, sessionId: work.sessionId },
    });
  }

  async perform(job: ReviewJob, signal: AbortSignal) {
    const { ref, automatic } = job;
    const work = workEvidence(this.sources, ref);
    if (!work || work.outcome === "failure" || this.index.seen(this.fingerprint(ref, work))) return;
    const allowed = () => {
      const settings = this.settings();
      if (!settings.enabled || (automatic && !settings.reviewWork)) return false;
      if ("turn" in ref) return true;
      const decision = this.decision(taskKey(ref));
      return decision ? this.validDecision(decision, work.sessionId ?? null) : automatic;
    };
    if (!allowed()) return;
    const draft = await this.draft(work, signal);
    signal.throwIfAborted();
    if (!draft || !allowed() || workEvidence(this.sources, ref)?.version !== draft.version) return;
    this.db.transaction(() => this.save(ref, work, draft))();
  }

  valid(ref: WorkRef, version: string) {
    return workEvidence(this.sources, ref)?.version === version;
  }

  async handle(scope: Scope, input: WorkReviewInput, signal: AbortSignal): Promise<WorkReviewResult> {
    const task = readWorkTask(this.sources, scope, input.taskId);
    if (!task) throw missing();
    if (task.goalRevision !== input.goalRevision) throw stale();
    const ref: TaskRef = { scope, taskId: input.taskId, goalRevision: task.goalRevision };
    const key = taskKey(ref);
    const settings = this.settings();
    const decision = this.decision(key);
    const completed = ["completed", "delivered"].includes(task.status);
    if (input.action === "status") {
      const scheduled = settings.enabled && (decision ? this.validDecision(decision, task.sessionId) : !!settings.reviewWork);
      return { scheduled: !completed && scheduled };
    }
    if (input.action === "schedule") {
      if (completed) throw stale();
      if (input.enabled && !settings.enabled)
        throw new AppError(409, "LEARNING_DISABLED", "请先在知识库设置中开启自动学习");
      if (input.enabled && prohibited(task.title + "\n" + task.goal)) throw unavailable();
      this.decide(key, { enabled: input.enabled });
      return { scheduled: input.enabled };
    }
    const work = workEvidence(this.sources, ref);
    if (!work) throw unavailable();
    const fingerprint = this.fingerprint(ref, work);
    if (input.action === "save" && input.version !== work.version) throw stale();
    const existing = this.db.prepare("SELECT payload FROM knowledge WHERE fingerprint=?").pluck().get(fingerprint);
    if (typeof existing === "string") {
      const row = JSON.parse(existing);
      if (row.status !== "active") throw new AppError(409, "REVIEW_INACTIVE", "已有记忆未启用，请在全部记忆中查看");
      if (input.action === "save" && (input.title !== row.title || input.content !== row.content)) throw stale();
      return saved;
    }
    if (this.index.seen(fingerprint)) throw new AppError(409, "REVIEW_FORGOTTEN", "此版本的复盘已遗忘，不会再次生成");
    if (input.action === "save") {
      this.db.transaction(() => this.save(ref, work, input))();
      return saved;
    }
    const draft = await this.draft(work, signal);
    if (!draft) throw unavailable();
    if (workEvidence(this.sources, ref)?.version !== draft.version || this.settings().revision !== settings.revision) throw stale();
    return { scheduled: false, draft };
  }
}
