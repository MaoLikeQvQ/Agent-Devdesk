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
  thinkingLevel: RoleConfig.shape.thinkingLevel.unwrap(),
  skillIds: legacyWorker.shape.skillIds,
});
const item = single.extend({
  id: identifier, dependencies: legacyWorker.shape.dependsOn,
  acceptanceCriteria: outcomes.unwrap(), expectedArtifacts: outcomes.unwrap(),
  ownedPaths: legacyWorker.shape.writePaths,
});
const workItems = z.array(item).min(1).max(12);
const legacy = z.strictObject({ workers: assignments, background: z.boolean().optional() });
const delegation = z.union([single, z.strictObject({ workItems }), legacy]);

// Model providers expect a top-level object. Validate the mutually exclusive
// forms before SDK argument conversion, then again at the scheduler boundary.
export const delegationParameters = z.toJSONSchema(single.partial().extend({
  workItems: workItems.optional(), workers: assignments.optional(), background: legacy.shape.background,
}));

export function prepareDelegation(value: unknown) {
  const parsed = delegation.safeParse(value);
  if (!parsed.success) {
    throw new AppError(400, "INVALID_WORKERS", "请单独传 workItems、单项 name/objective/assignment/thinkingLevel 或兼容格式 workers，不能混传。请核对必填字段与思考强度");
  }
  return parsed.data;
}

function parseAssignments(input: unknown) {
  const request = prepareDelegation(Array.isArray(input) ? { workers: input } : input);
  if ("workers" in request) return request.workers;
  const items = "workItems" in request ? request.workItems : [{
    ...request, id: randomUUID(), ownedPaths: [], dependencies: [],
    acceptanceCriteria: undefined, expectedArtifacts: undefined,
  }];
  return items.map(({ id, name, objective, assignment, dependencies, ownedPaths, ...rest }) => ({
    ...rest, id, title: name, goal: objective, assignment, dependsOn: dependencies, writePaths: ownedPaths,
  }));
}

const fold = (path: string) => path.normalize("NFC").toLowerCase();
function overlaps(a: WorkerAssignment, b: WorkerAssignment) {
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
        for (const worker of workers) {
          if (worker.status !== "queued") continue;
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
