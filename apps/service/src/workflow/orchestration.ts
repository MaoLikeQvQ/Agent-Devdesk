import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { lstat } from "node:fs/promises";
import { workerResult } from "./worker-tools.js";
import { z } from "zod";
import type { TaskTeam, WorkerAssignment } from "@agent-devdesk/contracts";
import { AppError, errorMessage, RoleConfig } from "../domain/domain.js";
import { canonicalPath } from "../agent/agent-workspace.js";

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const outcomes = z.array(z.string().trim().min(1).max(1000)).min(1).max(12).optional();
const legacyWorker = z.strictObject({
  id: identifier,
  shell: z.boolean().optional(),
  thinkingLevel: RoleConfig.shape.thinkingLevel,
  acceptanceCriteria: outcomes,
  expectedArtifacts: outcomes,
  title: z.string().trim().min(1).max(120),
  goal: z.string().trim().min(1).max(4000),
  skillIds: z.array(z.string().min(1).max(200)).max(30).optional(),
  dependsOn: z.array(identifier).max(12),
  writePaths: z.array(z.string().trim().min(1).max(500)).max(32),
});
const assignments = z.array(legacyWorker).min(1).max(12);
const single = z.strictObject({
  name: z.string().trim().min(1).max(80),
  objective: z.string().trim().min(1).max(500).regex(/^[^\r\n]+$/),
  assignment: z.string().max(30_000).refine(value => !!value.trim()),
  thinkingLevel: z.enum(["auto", ...RoleConfig.shape.thinkingLevel.unwrap().options])
    .describe("默认填 auto，在 Worker 启动时按角色设置和分工选择档位。用户明确指定时填对应档位。"),
  skillIds: legacyWorker.shape.skillIds,
});
const item = single.extend({
  id: identifier, dependencies: legacyWorker.shape.dependsOn,
  acceptanceCriteria: outcomes.unwrap(), expectedArtifacts: outcomes.unwrap(),
  ownedPaths: legacyWorker.shape.writePaths,
});
const workItems = z.array(item).min(1).max(12);
const delegation = z.strictObject({ workItems });

export const delegationParameters = z.toJSONSchema(delegation);

export function prepareDelegation(value: unknown) {
  const parsed = delegation.safeParse(value);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map(issue => issue.path.join(".") || "顶层字段"))];
    throw new AppError(400, "INVALID_WORKERS", `只接受 { workItems: [...] }，请核对：${fields.join("、")}`);
  }
  return parsed.data;
}

function parseAssignments(input: unknown) {
  // Internal pool callers can provide normalized assignments directly.
  if (Array.isArray(input)) {
    const result = assignments.safeParse(input);
    if (!result.success) throw new AppError(400, "INVALID_WORKERS", "内部 Worker 分工字段无效");
    return result.data;
  }
  const { workItems: items } = prepareDelegation(input);
  return items.map(({ id, name, objective, assignment, dependencies, ownedPaths, thinkingLevel, ...rest }) => ({
    thinkingLevel: thinkingLevel === "auto" ? undefined : thinkingLevel,
    ...rest, id, title: name, goal: objective, assignment, dependsOn: dependencies, writePaths: ownedPaths,
  }));
}

const fold = (path: string) => path.normalize("NFC").toLowerCase();
function overlaps(a: Pick<WorkerAssignment, "writePaths">, b: Pick<WorkerAssignment, "writePaths">) {
  if (a.writePaths.includes(".") || b.writePaths.includes(".")) return true;
  return a.writePaths.some(left => b.writePaths.some(right => {
    const x = fold(left) + "/";
    const y = fold(right) + "/";
    return x.startsWith(y) || y.startsWith(x);
  }));
}

export async function validateAssignments(cwd: string, input: unknown, completed: WorkerAssignment[] = [],
  pending: WorkerAssignment[] = []): Promise<WorkerAssignment[]> {
  const workers = parseAssignments(input);
  validatePoolEntries(workers, pending);
  for (const worker of workers) {
    if (completed.some(item => item.status === "completed" && item.id === worker.id &&
        item.goal === worker.goal && item.assignment === ("assignment" in worker ? worker.assignment : undefined))) {
      throw new AppError(409, "WORKER_COMPLETED", "该分工已有完成回报。先用 read_scope 核对产物，确需修复请另用新编号并引用前置分工");
    }
  }
  const ids = new Set(workers.map(worker => worker.id));
  const available = new Set(completed.filter(item => item.status === "completed").map(item => item.id));
  for (const item of pending) {
    if (["failed", "blocked", "cancelled"].includes(item.status)) available.delete(item.id);
    else available.add(item.id);
  }
  while (ids.size) {
    const next = workers.find(worker => ids.has(worker.id) && worker.dependsOn.every(id =>
      !ids.has(id) && available.has(id)));
    if (!next) throw new AppError(400, "WORKER_DEPENDENCY", "依赖需指向本轮或当前目标与提案下已完成的工作，且不能形成循环");
    ids.delete(next.id);
    available.add(next.id);
  }
  for (const worker of workers) {
    for (const path of worker.writePaths) {
      const parts = fold(path).split("/");
      if (/[\\:*?\[\]\x00-\x1f]/.test(path) || parts.some(part => ["", ".", "..", ".git"].includes(part)) || parts[0] === "openspec") {
        throw new AppError(400, "WORKER_PATH", "请使用仓库相对路径，不能包含通配符、Git 元数据或 OpenSpec");
      }
      const target = resolve(cwd, path);
      const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (await canonicalPath(target) !== target || (info?.isFile() && info.nlink > 1)) {
        throw new AppError(400, "WORKER_LINK", "写入路径不能经过链接或别名");
      }
    }
  }
  // Only the new protocol can mint this scope. A caller-supplied "." was rejected above.
  return workers.map(worker => ({
    ...worker, assignmentId: randomUUID(), status: "queued",
    writePaths: "assignment" in worker && !worker.writePaths.length ? ["."] : worker.writePaths,
  }));
}

function validatePoolEntries(workers: Pick<WorkerAssignment, "id" | "shell" | "writePaths">[], pending: WorkerAssignment[]) {
  const ids = new Set(pending.map(worker => worker.id));
  for (const worker of workers) {
    if (ids.has(worker.id)) throw new AppError(400, "DUPLICATE_WORKER", "本轮 Worker 编号必须唯一");
    if (worker.shell && !worker.writePaths.length) throw new AppError(400, "WORKER_SHELL", "命令执行需要明确的写入范围");
    ids.add(worker.id);
  }
}

type RunWorker = (worker: WorkerAssignment, dependencies: WorkerAssignment[], signal: AbortSignal) => Promise<string>;

// Prefer the longest remaining chain when durations are unknown. Only move
// a job ahead of independent writes, leaving the persisted team untouched.
function schedulingOrder(workers: WorkerAssignment[]) {
  const queued = workers.filter(worker => worker.status === "queued");
  const dependents = new Map<string, WorkerAssignment[]>();
  for (const worker of queued) {
    for (const id of worker.dependsOn) {
      const children = dependents.get(id) ?? [];
      children.push(worker);
      dependents.set(id, children);
    }
  }
  const depths = new Map<string, number>();
  function depth(worker: WorkerAssignment): number {
    const known = depths.get(worker.id);
    if (known !== undefined) return known;
    // A malformed internal cycle is handled by the pool's dependency check.
    depths.set(worker.id, 0);
    let longest = 0;
    for (const child of dependents.get(worker.id) ?? []) longest = Math.max(longest, 1 + depth(child));
    depths.set(worker.id, longest);
    return longest;
  }
  for (let i = 1; i < queued.length; i++) {
    const job = queued[i];
    let index = i;
    while (index > 0 && depth(job) > depth(queued[index - 1]) && !overlaps(job, queued[index - 1])) {
      queued[index] = queued[index - 1];
      index--;
    }
    queued[index] = job;
  }
  return queued;
}

export class WorkerPool {
  private readonly shutdown = new AbortController();
  private settlement?: Promise<TaskTeam>;
  private accepting = false;
  private wake = Promise.withResolvers<void>();
  private failure?: { error: unknown };
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();

  constructor(
    readonly team: TaskTeam,
    private readonly save: (worker?: WorkerAssignment) => void,
    private readonly redact: (text: string) => string,
    private readonly completed: WorkerAssignment[] = [],
    private readonly slots: 3 | 8 = 3,
  ) {}

  get busy() {
    return this.accepting || this.active.size > 0;
  }

  assertLeadWrite(path: string, directory = false) {
    const conflict = this.team.workers.find(worker =>
      (worker.status === "queued" || worker.status === "running" || this.active.has(worker.id)) &&
      (directory
        ? worker.writePaths.some(scope => scope === "." || (fold(path) + "/").startsWith(fold(scope) + "/"))
        : overlaps(worker, { writePaths: [path] })));
    if (conflict) {
      throw new AppError(409, "WORKER_PATH_BUSY", "路径由分工 " + conflict.id + " 占用，请先处理独立文件或调用 wait_workers");
    }
  }

  enqueue(workers: WorkerAssignment[]) {
    if (!this.accepting || this.shutdown.signal.aborted || workers.some(worker => worker.status !== "queued")) {
      throw new AppError(409, "WORKER_CHANGED", "本轮分工已结束或发生变化");
    }
    validatePoolEntries(workers, this.team.workers);
    for (const worker of workers) worker.assignmentId ??= randomUUID();
    this.team.workers.push(...workers);
    this.wake.resolve();
    for (const worker of workers) this.save(worker);
  }

  stop() {
    this.accepting = false;
    this.shutdown.abort();
    this.wake.resolve();
  }

  wait(): Promise<TaskTeam> {
    return this.settlement ?? Promise.resolve(this.team);
  }

  run(signal: AbortSignal, execute: RunWorker): Promise<TaskTeam> {
    if (this.settlement) return this.settlement;
    this.accepting = true;
    this.settlement = this.pump(AbortSignal.any([signal, this.shutdown.signal]), execute);
    // Dispatch may return before TaskLead explicitly waits for the pool.
    void this.settlement.catch(() => {});
    return this.settlement;
  }

  cancel(id: string, round: number) {
    const worker = this.team.workers.find(item => item.id === id);
    if (!worker || round !== this.team.round || !["queued", "running"].includes(worker.status)) {
      throw new AppError(409, "WORKER_CHANGED", "本轮分工已结束或发生变化");
    }
    const active = this.active.get(id);
    if (active) active.controller.abort();
    else this.skip(worker, "用户撤销了分工");
    this.wake.resolve();
  }

  private skip(worker: WorkerAssignment, reason: string) {
    worker.status = "cancelled";
    worker.evidence = reason;
    this.save(worker);
  }

  private async pump(signal: AbortSignal, execute: RunWorker) {
    const workers = this.team.workers;
    try {
      validatePoolEntries(workers, []);
      for (const worker of workers) worker.assignmentId ??= randomUUID();
      this.save();
      while (workers.some(worker => worker.status === "queued") || this.active.size) {
        signal.throwIfAborted();
        if (this.failure) throw this.failure.error;
        const byId = new Map([...this.completed, ...workers].map(item => [item.id, item]));
        this.wake = Promise.withResolvers<void>();
        let skipped = false;
        for (const worker of schedulingOrder(workers)) {
          const dependencies = worker.dependsOn.map(id => {
            const dependency = byId.get(id);
            if (!dependency) throw new AppError(409, "WORKER_DEPENDENCY", "前置工作已失效");
            return dependency;
          });
          const unavailable = dependencies.find(item => ["failed", "blocked", "cancelled"].includes(item.status));
          if (unavailable) {
            this.skip(worker, "前置工作「" + unavailable.title + "」没有完成，已跳过");
            skipped = true;
            continue;
          }
          if (this.active.size >= this.slots || dependencies.some(item => item.status !== "completed")
            || workers.some(other => other.status === "running" && overlaps(other, worker))) continue;
          const controller = new AbortController();
          const child = AbortSignal.any([signal, controller.signal]);
          worker.status = "running";
          this.save(worker);
          const done = Promise.resolve().then(async () => {
            try {
              child.throwIfAborted();
              const output = await execute(worker, dependencies, child);
              child.throwIfAborted();
              const result = workerResult(output);
              worker.evidence = this.redact(result.summary).slice(0, 4000);
              worker.status = result.status;
            } catch (error) {
              worker.status = child.aborted ? "cancelled" : "failed";
              worker.evidence = child.aborted ? "已停止，请核对保留的文件改动" : this.redact(errorMessage(error)).slice(-2000);
            }
            this.save(worker);
          }).catch(error => {
            this.failure ??= { error };
          }).finally(() => {
            this.active.delete(worker.id);
            this.wake.resolve();
          });
          this.active.set(worker.id, { controller, done });
        }
        if (skipped) continue;
        if (this.active.size) await this.wake.promise;
        else if (workers.some(worker => worker.status === "queued")) {
          throw new AppError(409, "WORKER_DEPENDENCY", "前置工作无法完成");
        }
      }
      signal.throwIfAborted();
      if (this.failure) throw this.failure.error;
      return this.team;
    } finally {
      this.accepting = false;
      const running = [...this.active.values()];
      for (const item of running) item.controller.abort();
      await Promise.allSettled(running.map(item => item.done));
      for (const worker of workers) if (worker.status === "queued") this.skip(worker, "任务已停止");
    }
  }
}
