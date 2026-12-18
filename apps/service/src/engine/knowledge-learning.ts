import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Role } from "@agent-devdesk/contracts/engine/contracts.js";
import type { KnowledgeSource } from "@agent-devdesk/contracts/engine/knowledge.js";
import { currentSource, readEvents, readLearningInput, sensitive, type InputRef } from "./knowledge-events.js";
import type { Extraction, LearningHooks } from "./knowledge-types.js";
import type { Store } from "./store.js";

type SummaryRef = { type: "summary"; topic: string; roles: Role[]; taskId?: string };
type Job = { id: string; pointer: string; attempts: number };
type Cursor = { afterSeq: number; enabledAfter: number };
const transient =
  /这次|本次|这一次|此次|今天|暂[时且]|临时|先用|先试|暂不|看看|试试|建议|假设|也许|如果|例如|比如|[？?]|\b(?:for now|this time|maybe|temporar(?:y|ily))\b/i;
const preference =
  /以后|今后|始终|一直|默认|务必|记住|请记|偏好|统一|每次|一律|不再|必须|禁止|不得|\b(?:always|never|remember|prefer)\b/i;
const configured = /(?:这个|本|当前)项目(?:已经|已|现在)?(?:改为|改用|改成|采用|使用|基于|迁移到)|之前说的.+(?:改为|改用|改成|迁移到)/;

// Offline extraction is deliberately narrow. Preserve the complete sentence,
// so negation, constraints and qualifications cannot be lost in a paraphrase.
function explicitStatements(text: string): Extraction[] {
  const output: Extraction[] = [];
  if (text.includes("```") || transient.test(text) || text.length > 2000) return output;
  for (const line of text.split(/[。！\n]/).map((s) => s.trim())) {
    if (line.length < 5 || line.length > 400) continue;
    const kind = preference.test(line) ? "preference" : configured.test(line) ? "fact" : undefined;
    if (!kind) continue;
    const tag = kind === "preference" ? "用户约定" : "项目事实";
    const title =
      /\b(?:npm|pnpm|yarn|bun)\b/i.test(line) && /切换到|使用|采用|改用|改为|改成|迁移到/.test(line)
        ? "项目包管理器"
        : line.slice(0, 80);
    output.push({ kind, title, topic: title, tags: [tag], quote: line, content: line });
    if (output.length === 6) break;
  }
  return output;
}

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
  private failure?: string;

  constructor(
    private readonly store: Store,
    private readonly db: Database.Database,
    private readonly hooks: LearningHooks,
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
    if (this.paused) {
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
    return currentSource(this.store, source);
  }

  close() {
    this.closed = true;
    this.unsubscribe();
    clearTimeout(this.timer);
    this.active?.abort();
  }

  private enqueue(ref: InputRef | SummaryRef) {
    const pointer = JSON.stringify(ref);
    const id = createHash("sha256").update(pointer).digest("hex");
    this.db.prepare("INSERT OR IGNORE INTO learning_jobs(id,pointer,type) VALUES(?,?,?)").run(id, pointer, ref.type);
  }

  private collect() {
    const cursor = this.db.prepare<[], Cursor>("SELECT afterSeq, enabledAfter FROM learning_cursor").get();
    if (!cursor || cursor.afterSeq >= this.store.lastSeq) return false;
    const batch = readEvents(this.store, cursor.afterSeq, cursor.enabledAfter);
    this.db.transaction(() => {
      for (const ref of batch.refs) this.enqueue(ref);
      this.db.prepare("UPDATE learning_cursor SET afterSeq=?").run(batch.next);
    })();
    return batch.more;
  }

  private wake(delay = 5) {
    if (this.closed || this.paused || this.active) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref();
  }

  private async tick() {
    if (this.closed || this.paused || this.active || !this.db.open || !this.store.raw.open) return;
    const controller = (this.active = new AbortController());
    let delay: number | undefined;
    try {
      const more = this.collect();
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
      if (controller.signal.aborted || delay !== undefined) this.wake(delay);
    }
  }

  private async perform(job: Job, signal: AbortSignal) {
    const ref = JSON.parse(job.pointer) as InputRef | SummaryRef;
    const remove = this.db.prepare("DELETE FROM learning_jobs WHERE id=?");
    if (ref.type === "summary") {
      await this.hooks.summarize(ref.topic, ref.roles, ref.taskId, signal);
      signal.throwIfAborted();
      remove.run(job.id);
      return;
    }
    const input = readLearningInput(this.store, ref);
    if (!input) {
      remove.run(job.id);
      return;
    }
    const { source, roles, text, item } = input;
    let items: Extraction[];
    if (item) items = [item];
    else if (this.hooks.settings().modelPolicy === "off") items = explicitStatements(text);
    else items = await this.hooks.extract(text, signal);
    signal.throwIfAborted();
    this.db.transaction(() => {
      if (this.valid(source)) {
        for (const result of items) {
          if (!result.quote.trim() || !text.includes(result.quote) || sensitive(JSON.stringify(result))) continue;
          if (source.kind === "message") {
            if (transient.test(result.quote) || transient.test(text)) continue;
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
