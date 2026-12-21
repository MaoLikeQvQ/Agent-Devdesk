import { z } from "zod";
import { tool } from "./agents.js";
import { sensitive } from "./knowledge-events.js";
import { AppError, newId } from "./store.js";

export interface InvestigationInput {
  id: string;
  name: string;
  goal: string;
  signal: AbortSignal;
  /** Report newly charged tokens once per model response, including cache usage. */
  reportTokens(delta: number): void;
  /** Consume supplements only when preparing another request for this child. */
  takeMessages(): string[];
}

const maxAgents = 3;
const id = z.string().regex(/^investigation-[a-f0-9]{12}$/);
const assignment = z.strictObject({
  name: z.string().trim().min(1).max(32).regex(/^[^\r\n]+$/)
    .describe("公开显示的调查对象短名，例如「退款金额换算」。禁止写入目标原文、个人信息、密钥或路径。"),
  goal: z.string().trim().min(1).max(4000),
});

interface Job {
  id: string;
  name: string;
  controller: AbortController;
  status: "running" | "completed" | "failed" | "cancelled";
  reason?: string;
  result?: string;
  tokens: number;
  messages: string[];
  sent: number;
  settled: PromiseWithResolvers<void>;
  cleanup?: Promise<void>;
}

// One pool per project, shared by all Main sessions. A cancelled actor may still
// be disposing its SDK resources. Keep its slot until the callback actually exits.
export class InvestigationPool {
  private active = 0;
  constructor(private readonly limit = maxAgents) {}

  reserve() {
    if (this.active >= this.limit)
      throw new AppError(409, "INVESTIGATION_BUSY", "当前工程调查并发已满，请等待或直接调查。");
    this.active++;
    return () => { this.active--; };
  }
}

interface Options {
  pool?: InvestigationPool;
  tokenBudget?: number;
  timeoutMs?: number;
}

async function boundedWait(pending: Promise<unknown>[], timeoutMs: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const stop = Promise.withResolvers<void>();
  const timer = setTimeout(stop.resolve, timeoutMs);
  const abort = () => stop.reject(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([Promise.all(pending), stop.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** A short-lived, non-recursive batch bound to one Main turn. */
export class InvestigationGroup {
  private readonly jobs = new Map<string, Job>();
  private readonly pool: InvestigationPool;
  private readonly tokenBudget: number;
  private readonly timeoutMs: number;
  private tokens = 0;
  private deadline?: ReturnType<typeof setTimeout>;
  private stopped?: string;
  private closing?: Promise<void>;

  constructor(private readonly run: (input: InvestigationInput) => Promise<string>, options: Options = {}) {
    this.pool = options.pool ?? new InvestigationPool();
    this.tokenBudget = options.tokenBudget ?? 120_000;
    this.timeoutMs = options.timeoutMs ?? 180_000;
  }

  tools() {
    return [
      tool("spawn_agent", "并行调查独立的只读问题，每轮最多 3 项。仅传必要目标与证据线索，禁止委派修改、执行命令或传入凭据。返回 id，答复前用 wait_agent 核对结果。",
        assignment, ({ name, goal }) => this.spawn(name, goal)),
      tool("list_agents", "查看本轮调查进度、未取走的补充数量与累计 Token 用量。",
        z.strictObject({}), () => this.snapshot([...this.jobs.values()], false)),
      tool("wait_agent", "按 id 等待调查并获取结果，省略 id 等待本轮全部。等待超时后调查仍可继续。返回的结论须核对证据。",
        z.strictObject({ id: id.optional(), timeoutMs: z.number().int().min(1).max(60_000).optional() }),
        async ({ id, timeoutMs }, signal) => {
          const jobs = id ? [this.find(id)] : [...this.jobs.values()];
          await boundedWait(jobs.map(job => job.settled.promise), timeoutMs ?? 30_000, signal);
          return { ...this.snapshot(jobs, true), timedOut: jobs.some(job => job.status === "running") };
        }),
      tool("cancel_agent", "按 id 取消本轮指定调查，丢弃迟到结果。",
        z.strictObject({ id }), ({ id }) => {
          const job = this.find(id);
          this.cancel(job, "Main 取消了本次调查");
          return this.view(job, false);
        }),
      tool("send_agent_message", "按 id 向进行中的调查定向补充信息。仅排队，下次模型请求取走，不能保证被采纳。",
        z.strictObject({ id, message: z.string().trim().min(1).max(1500) }), ({ id, message }) => {
          const job = this.find(id);
          if (job.status !== "running")
            throw new AppError(409, "INVESTIGATION_ENDED", "调查已经结束，不能再补充。");
          if (sensitive(message)) throw new AppError(400, "INVESTIGATION_PRIVATE", "补充内容含敏感资料");
          if (job.sent >= 8)
            throw new AppError(409, "INVESTIGATION_INBOX_FULL", "该调查已达到补充次数上限。");
          job.messages.push(message);
          job.sent++;
          return { id, queued: true, pendingMessages: job.messages.length };
        }),
    ];
  }

  private find(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new AppError(404, "INVESTIGATION_UNKNOWN", "本轮没有该调查。");
    return job;
  }

  private view(job: Job, result: boolean) {
    return { id: job.id, name: job.name, status: job.status, tokens: job.tokens,
      pendingMessages: job.messages.length, reason: job.reason, result: result ? job.result : undefined };
  }

  private snapshot(jobs: Job[], result: boolean) {
    return { agents: jobs.map(job => this.view(job, result)), tokens: this.tokens,
      tokenBudget: this.tokenBudget, stopped: this.stopped };
  }

  private spawn(name: string, goal: string) {
    if (this.stopped) throw new AppError(409, "INVESTIGATION_ENDED", this.stopped);
    if (this.jobs.size >= maxAgents)
      throw new AppError(409, "INVESTIGATION_LIMIT", "本轮最多发起 3 项调查，请汇总已有结果。");
    const release = this.pool.reserve();
    this.deadline ??= setTimeout(() => this.stop("本轮调查超时"), this.timeoutMs);
    const job: Job = { id: newId("investigation"), name, controller: new AbortController(),
      status: "running", tokens: 0, messages: [], sent: 0, settled: Promise.withResolvers<void>() };
    this.jobs.set(job.id, job);
    job.cleanup = this.execute(job, goal).finally(release);
    return this.view(job, false);
  }

  private async execute(job: Job, goal: string) {
    let acceptingUsage = true;
    try {
      const result = await this.run({
        id: job.id, name: job.name, goal, signal: job.controller.signal,
        reportTokens: delta => {
          // The provider may report already consumed tokens during abort cleanup.
          if (!acceptingUsage || !Number.isSafeInteger(delta) || delta <= 0) return;
          job.tokens += delta;
          this.tokens += delta;
          if (this.tokens >= this.tokenBudget) this.stop("本轮调查 Token 预算已用完");
        },
        takeMessages: () => job.status === "running" ? job.messages.splice(0) : [],
      });
      if (job.status !== "running") return;
      job.result = result.length > 4000 ? result.slice(0, 4000) + "…（调查结果已截断）" : result;
      job.status = "completed";
    } catch {
      // Provider errors can include request bodies and credentials.
      if (job.status === "running") {
        job.status = "failed";
        job.reason = "调查执行失败，请核对模型与工程配置。";
      }
    } finally {
      acceptingUsage = false;
      job.settled.resolve();
    }
  }

  private cancel(job: Job, reason: string) {
    if (job.status !== "running") return;
    job.status = "cancelled";
    job.reason = reason;
    job.controller.abort();
    job.settled.resolve();
  }

  private stop(reason: string) {
    this.stopped ??= reason;
    clearTimeout(this.deadline);
    for (const job of this.jobs.values()) this.cancel(job, reason);
  }

  close() {
    this.stop("主会话本轮调查已结束");
    return this.closing ??= boundedWait([...this.jobs.values()].map(job => job.cleanup!), 5000);
  }
}
