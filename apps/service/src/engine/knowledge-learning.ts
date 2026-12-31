import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Role } from "@agent-devdesk/contracts/engine/contracts.js";
import type { KnowledgeSource } from "@agent-devdesk/contracts/engine/knowledge.js";
import { currentSource, readEvents, readLearningInput, sensitive, type InputRef } from "./knowledge-events.js";
import { bypassesControls, explicitStatements, statements, statementTopic } from "./knowledge-statements.js";
import { personalPreference } from "./knowledge-preferences.js";
import type { Extraction, LearningHooks } from "./knowledge-types.js";
import type { Store } from "./store.js";
import type { ReviewJob, WorkReviews } from "./work-reviews.js";

type SummaryRef = { type: "summary"; topic: string; roles: Role[]; taskId?: string };
type Job = { id: string; pointer: string; attempts: number };
type Cursor = { afterSeq: number; enabledAfter: number };

function failureReason(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "KNOWLEDGE_MODEL_MISSING") return "未配置学习模型，请检查知识库设置";
  if (code === "KNOWLEDGE_MODEL_FORMAT") return "学习模型未提供有效的原文依据";
  if (code === "KNOWLEDGE_MODEL_LOCAL") return "学习连接不符合本机模型限制";
  return "后台学习未完成，请检查资料来源和模型连接后重试";
}

/** Cursor + admission and save + completion each use a local transaction.
 * There is no open transaction across an asynchronous model request. */
export class KnowledgeLearning {
  private readonly unsubscribe: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private active?: AbortController;
  private closed = false;
  private paused = true;
  private interval = 0;
  private failure?: string;

  constructor(
    private readonly store: Store,
    private readonly db: Database.Database,
    private readonly hooks: LearningHooks,
    private readonly workspace?: import("./knowledge-events.js").WorkspaceMessage,
    private readonly reviews?: WorkReviews,
    private readonly updates?: import("../update-gate.js").UpdateGate,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS learning_cursor (
        id INTEGER PRIMARY KEY CHECK(id=1), afterSeq INTEGER NOT NULL, enabledAfter INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS learning_jobs (
        id TEXT PRIMARY KEY, pointer TEXT NOT NULL, type TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, nextAt INTEGER NOT NULL DEFAULT 0, error TEXT
      );
      CREATE INDEX IF NOT EXISTS learning_pending ON learning_jobs(nextAt);
    `);
    this.unsubscribe = store.onEvent((event) => {
      if (
        event.kind === "test" ||
        event.kind === "delivery" ||
        event.kind === "task" ||
        event.kind === "agent" ||
        (event.kind === "message" && event.data.message)
      )
        this.wake();
    });
  }

  start() {
    this.changed();
  }

  changed() {
    if (this.closed) return;
    this.paused = !this.hooks.settings().enabled;
    this.active?.abort();
    clearTimeout(this.timer);
    this.reviews?.changed();
    if (this.paused) {
      this.interval++;
      // Pausing keeps already admitted jobs, but never indexes the disabled interval.
      this.db.prepare("DELETE FROM learning_cursor").run();
      return;
    }
    const through = this.store.lastSeq;
    this.db.prepare("INSERT OR IGNORE INTO learning_cursor VALUES(1,?,?)").run(through, through);
    this.wake();
  }

  retry() {
    this.db.prepare("UPDATE learning_jobs SET attempts=0, nextAt=0, error=NULL WHERE attempts>0").run();
    this.failure = undefined;
    this.wake();
  }

  // Capture consent before dispatch. Only a successfully saved reply may
  // admit its matching turn, and pausing learning invalidates in-flight turns.
  admission() {
    if (this.closed || this.paused || !this.workspace) return;
    const interval = this.interval;
    const automatic = !!this.hooks.settings().reviewWork;
    return (userId: string, replyId: string) => {
      if (this.closed || this.paused || this.interval !== interval) return;
      try {
        this.db.transaction(() => this.admit({ type: "message", id: "workspace:" + userId + ":" + replyId }, automatic))();
        this.wake();
      } catch {
        this.failure = "未能加入会话学习队列";
      }
    };
  }

  enqueueSummary(topic: string, roles: Role[], taskId?: string) {
    this.enqueue({ type: "summary", topic, roles: [...roles].sort(), taskId });
    this.wake();
  }

  status() {
    const counts = this.db
      .prepare<[], { pending: number; failed: number; error: string | null }>(
        `
      SELECT count(*) FILTER (WHERE attempts<3) pending, count(*) FILTER (WHERE attempts>=3) failed,
        max(error) error FROM learning_jobs
    `,
      )
      .get()!;
    return {
      pending: counts.pending,
      failed: counts.failed,
      running: !!this.active,
      error: this.failure ?? counts.error ?? undefined,
    };
  }

  valid(source: KnowledgeSource) {
    return currentSource(this.store, source, this.workspace);
  }

  close() {
    this.closed = true;
    this.unsubscribe();
    clearTimeout(this.timer);
    this.active?.abort();
  }

  private admit(ref: InputRef, automatic = !!this.hooks.settings().reviewWork) {
    if (ref.type === "message") {
      if (this.reviews?.turn(ref.id, automatic, job => this.enqueue(job))) return;
    }
    this.enqueue(ref);
  }

  private enqueue(ref: InputRef | SummaryRef | ReviewJob) {
    const pointer = JSON.stringify(ref);
    const id = createHash("sha256").update(pointer).digest("hex");
    this.db.prepare("INSERT OR IGNORE INTO learning_jobs(id,pointer,type) VALUES(?,?,?)").run(id, pointer, ref.type);
  }

  private collect() {
    const cursor = this.db.prepare<[], Cursor>("SELECT afterSeq, enabledAfter FROM learning_cursor").get();
    if (!cursor || cursor.afterSeq >= this.store.lastSeq) return false;
    const batch = readEvents(this.store, cursor.afterSeq, cursor.enabledAfter);
    this.db.transaction(() => {
      for (const ref of batch.refs) this.admit(ref);
      this.db.prepare("UPDATE learning_cursor SET afterSeq=?").run(batch.next);
    })();
    return batch.more;
  }

  workspaceChanged() {
    this.wake();
  }

  private wake(delay = 5) {
    if (this.closed || this.paused || this.active) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref();
  }

  private async tick() {
    if (this.closed || this.paused || this.active || !this.db.open || !this.store.raw.open) return;
    // Keep the durable cursor untouched while a desktop update is reserved.
    if (this.updates?.frozen) return this.wake(1000);
    const release = this.updates?.enter();
    const controller = (this.active = new AbortController());
    let delay: number | undefined;
    try {
      const more = this.collect() || this.db.transaction(() => this.reviews?.collect(job => this.enqueue(job)))();
      const settings = this.hooks.settings();
      const exhausted = settings.modelPolicy !== "off" && this.hooks.usedTokens() >= settings.dailyTokens;
      // Local structured events can still be processed after the daily limit.
      const job = this.db
        .prepare<[number, number], Job>(
          `
        SELECT id,pointer,attempts FROM learning_jobs WHERE attempts<3 AND nextAt<=?
        AND (?=0 OR type='task') ORDER BY type='task' DESC, rowid LIMIT 1
      `,
        )
        .get(Date.now(), Number(exhausted));
      this.failure = undefined;
      if (!job) {
        const next = this.db.prepare("SELECT min(nextAt) FROM learning_jobs WHERE attempts<3").pluck().get() as
          | number
          | null;
        if (more) delay = 0;
        else if (next !== null) {
          if (exhausted) this.failure = "今日学习预算已用尽，未处理的资料已保留";
          delay = exhausted ? 60_000 : Math.max(0, next - Date.now());
        }
        return;
      }
      delay = 1;
      try {
        await this.perform(job, controller.signal);
      } catch (error) {
        if (controller.signal.aborted || !this.db.open) return;
        this.db
          .prepare(`UPDATE learning_jobs SET attempts=attempts+1,nextAt=?,error=? WHERE id=?`)
          .run(Date.now() + 5000 * (job.attempts + 1), failureReason(error), job.id);
      }
    } catch {
      this.failure = "无法读取学习队列，请重试";
    } finally {
      this.active = undefined;
      release?.();
      if (controller.signal.aborted || delay !== undefined) this.wake(delay);
    }
  }

  private async perform(job: Job, signal: AbortSignal) {
    const ref = JSON.parse(job.pointer) as InputRef | SummaryRef | ReviewJob;
    const remove = this.db.prepare("DELETE FROM learning_jobs WHERE id=?");
    if (ref.type === "review") {
      await this.reviews?.perform(ref, signal);
      signal.throwIfAborted();
      remove.run(job.id);
      return;
    }
    if (ref.type === "task" && ref.delivery) {
      this.db.transaction(() => {
        if (this.hooks.settings().shareChecks) this.hooks.delivered(ref.seq);
        remove.run(job.id);
      })();
      return;
    }
    if (ref.type === "summary") {
      await this.hooks.summarize(ref.topic, ref.roles, ref.taskId, signal);
      signal.throwIfAborted();
      remove.run(job.id);
      return;
    }
    const input = readLearningInput(this.store, ref, this.workspace);
    if (!input) {
      remove.run(job.id);
      return;
    }
    const { source, roles, text, item } = input;
    const lines = source.kind === "message" && !bypassesControls(text) ? statements(text) : [];
    let items: Extraction[];
    if (item) items = [item];
    else if (!lines.length) items = [];
    else if (this.hooks.settings().modelPolicy === "off") items = text.length <= 2000 ? explicitStatements(lines) : [];
    else items = await this.hooks.extract(text, signal);
    signal.throwIfAborted();
    this.db.transaction(() => {
      if (this.valid(source)) {
        for (const result of items) {
          if (!result.quote.trim() || !text.includes(result.quote) || sensitive(JSON.stringify(result))) continue;
          if (source.kind === "message") {
            const quote = result.quote.trim().replace(/[。！]$/, "");
            if (!lines.includes(quote) || bypassesControls(JSON.stringify(result))) continue;
            if (this.hooks.settings().modelPolicy !== "off") {
              // A user's explicit preference wins over a model-guessed label.
              if (personalPreference(quote)) {
                result.kind = "preference";
                result.tags = ["个人偏好"];
                delete result.outcome;
              }
              const key = statementTopic(quote);
              if (key && result.kind !== "case") result.title = result.topic = key;
            }
            // A quote proves who said it. Model prose and reported outcomes
            // cannot replace the user's statement or a recorded check.
            result.content = result.quote;
            if (result.kind === "case") result.outcome = "unknown";
          }
          this.hooks.save(result, { ...source, excerpt: result.quote }, roles);
        }
      }
      remove.run(job.id);
    })();
  }
}
