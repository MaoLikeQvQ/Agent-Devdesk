import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { EditAction, EditMode, EditRun, EditStatus, SessionEdits, WorkspaceMode, WorkspaceWorker } from "@agent-devdesk/contracts/engine/session-edits.js";
import { AppError, now } from "../domain/domain.js";
import { tool } from "../engine/agents.js";
import { sensitive } from "../engine/knowledge-events.js";
import { SessionFiles } from "./session-files.js";
import { gitWorkspace, gitWorkspaceDiff } from "./git-view.js";
import type { GitLayer } from "@agent-devdesk/contracts/engine/session-edits.js";
import { digest } from "./files.js";
import { checkout, requireCheckout, WorkspaceWrites } from "./shared-workspace.js";
import { checkProject, editApproval, needsCommandApproval, sessionCommand, sessionCommandTimeout, sessionScope } from "./session-policy.js";
import { CheckPlans } from "./check-plans.js";
import { graphSchema } from "./check-graph.js";

type Access = { root: string; archived?: boolean; busy: boolean; planning?: boolean; project?: string; grants?: readonly string[] };
type Pending = NonNullable<SessionEdits["pending"]>;
type Turn = {
  messageId: string; root: string; mode: EditMode; controller: AbortController;
  workspaceMode: WorkspaceMode; checkout?: ReturnType<typeof checkout>; writes: WorkspaceWrites;
  workers: WorkspaceWorker[]; delegating?: boolean;
  failedChecks: Set<string>; planId?: string;
  runId?: string; pending?: { request: Pending; decide: (allow: boolean) => void };
  working?: boolean; reviewed?: boolean; blocked?: boolean; failed?: boolean;
};
type WorkspaceRecord = { identity: string; branch: string | null; workers: string; proof: string | null };
type Operation = { path: string; oldText: string; newText: string } | { path: string; content: string } | { command: string };
const stale = () => new AppError(409, "SESSION_EDIT_STALE", "本次操作已失效，请刷新会话后重试");
const path = z.string().min(1).max(4096);
const text = z.string().max(512 * 1024);
const activeWorkers = new Map<string, number>();

function hasUnresolvedWork(turn: Turn) {
  return turn.failed || turn.blocked || turn.failedChecks.size > 0 || turn.workers.some(worker => worker.status !== "completed");
}

export class SessionEditing {
  readonly plans: CheckPlans;
  private files: SessionFiles;
  private active = new Map<string, Turn>();
  constructor(private db: Database.Database, private readonly protectedRoots: string[], private access: (id: string) => Access,
    private commands: import("../local-commands.js").LocalCommands, updates?: import("../update-gate.js").UpdateGate) {
    this.files = new SessionFiles(db, protectedRoots);
    db.exec(`CREATE TABLE IF NOT EXISTS session_edit_modes(
      root TEXT NOT NULL, session TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY(root,session));
      CREATE TABLE IF NOT EXISTS session_edit_runs(
        id TEXT PRIMARY KEY, root TEXT NOT NULL, session TEXT NOT NULL, messageId TEXT NOT NULL,
        startedAt TEXT NOT NULL, endedAt TEXT, status TEXT NOT NULL, checks TEXT NOT NULL DEFAULT '[]');
      CREATE INDEX IF NOT EXISTS session_edit_history ON session_edit_runs(root,session);
      CREATE TABLE IF NOT EXISTS session_workspace_modes(
        root TEXT NOT NULL, session TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY(root,session));
      CREATE TABLE IF NOT EXISTS session_workspace_runs(
        id TEXT PRIMARY KEY REFERENCES session_edit_runs(id) ON DELETE CASCADE, identity TEXT NOT NULL,
        branch TEXT, workers TEXT NOT NULL DEFAULT '[]', proof TEXT)`);
    db.prepare("UPDATE session_edit_runs SET status='interrupted', endedAt=? WHERE status='running'").run(now());
    db.prepare("DELETE FROM session_edit_runs WHERE endedAt < ?").run(new Date(Date.now() - 30 * 86400_000).toISOString());
    this.plans = new CheckPlans(db, commands, id => {
      const context = this.access(id);
      return { ...context, mode: this.mode(context.root, id), workspaceMode: this.workspaceMode(context.root, id) };
    }, updates);
  }

  get hasActivity() { return this.active.size > 0 || this.plans.hasActivity; }

  private mode(root: string, id: string) {
    const row = this.db.prepare("SELECT mode FROM session_edit_modes WHERE root=? AND session=?").get(root, id) as { mode: EditMode } | undefined;
    return row?.mode ?? "ask";
  }
  private workspaceMode(root: string, id: string): WorkspaceMode {
    const row = this.db.prepare("SELECT mode FROM session_workspace_modes WHERE root=? AND session=?").get(root, id) as { mode: WorkspaceMode } | undefined;
    return row?.mode ?? "shared";
  }
  prompt(id: string) {
    const { root, archived } = this.access(id);
    if (archived) return "";
    const mode = this.mode(root, id);
    const latest = this.db.prepare(`SELECT id, status, checks FROM session_edit_runs
      WHERE root=? AND session=? ORDER BY rowid DESC LIMIT 1`).get(root, id) as { id: string; status: EditStatus; checks: string } | undefined;
    const permission = mode === "full" ? "完全访问权限，按用户要求直接编辑和执行命令，无需另行批准"
      : mode === "smart" ? "智能批准，服务按风险请求授权" : "逐次批准，由工具发起授权";
    if (this.workspaceMode(root, id) === "isolated")
      return "用户已选择隔离工作区。开发请求走正式提案和独立工作树流程，不直接修改当前目录。用户只咨询时不改文件。";
    // The default is already in the Main harness. Keep the initial user input
    // intact for role packages that consume it as structured text.
    if (!latest && mode === "ask") return "";
    const lines = ["当前会话工具权限为" + permission + "。用户只咨询时不改文件。",
      "当前为共享工作区。普通开发在当前分支完成，工具可用时按需用 delegate_workspace_worker 分派不同文件，汇总后统一检查。不要自动创建工作树、切换分支、暂存、提交、合入或清理。需要隔离时先说明原因并让用户选择隔离模式。"];
    if (latest && ["stopped", "interrupted", "failed"].includes(latest.status)) {
      const files = this.files.list(root, id, latest.id).filter(file => !file.undone).map(file => file.path);
      const checks = JSON.parse(latest.checks) as EditRun["checks"];
      // Keep earlier failure receipts visible even after several unrelated probes.
      const earlierFailures = checks.slice(0, -5).filter(check => !check.success).slice(-5);
      lines.push("上轮未完成，以下记录仅供核对，用户明确要求后才继续。", JSON.stringify({
        checks: [...earlierFailures, ...checks.slice(-5)].map(({ command, success, exitCode }) => ({ command, success, exitCode })),
        files: files.slice(0, 30), total: files.length,
      }).slice(0, 3000));
    }
    return lines.join("\n");
  }
  state(id: string): SessionEdits {
    const { root } = this.access(id);
    const active = this.active.get(id);
    const byRun = this.files.byRun(root, id);
    const rows = this.db.prepare(`SELECT r.id, messageId, startedAt, endedAt, status, checks, w.identity, w.branch, w.workers, w.proof
      FROM session_edit_runs r LEFT JOIN session_workspace_runs w ON r.id=w.id
      WHERE root=? AND session=? ORDER BY r.rowid DESC LIMIT 100`).all(root, id) as
      (Omit<EditRun, "files" | "checks" | "workers" | "branch"> & { checks: string } & WorkspaceRecord)[];
    return {
      mode: this.mode(root, id), workspaceMode: this.workspaceMode(root, id), pending: active?.pending?.request,
      runs: rows.reverse().map(({ identity, branch, workers, proof, ...row }): EditRun => {
        const files = byRun.get(row.id) ?? [];
        const scope = sessionScope(files.filter(file => !file.undone));
        const reason = scope.broad ? `本轮涉及 ${scope.files} 个文件，共增删 ${scope.lines} 行。` : undefined;
        const team: WorkspaceWorker[] = JSON.parse(workers ?? "[]");
        for (const worker of team) {
          if (worker.status === "running" && row.status !== "running") worker.status = "interrupted";
        }
        const canVerify = row.status === "completed" || (active?.runId === row.id && !hasUnresolvedWork(active));
        return { ...row, endedAt: row.endedAt ?? undefined, checks: JSON.parse(row.checks), files, reason,
          branch: branch ?? undefined, workers: team.length ? team : undefined,
          verification: !identity || !files.length ? undefined : !proof || !canVerify ? "unchecked"
            : proof === this.proof(root, id, row.id, identity) ? "current" : "stale" };
      }),
      files: this.files.list(root, id),
    };
  }
  diff(id: string, file: string, runId?: string) {
    return this.files.diff(this.access(id).root, id, file, runId);
  }
  private async readGit<T>(id: string, read: (root: string) => Promise<T>) {
    const owner = this.access(id);
    if (owner.archived) throw stale();
    const result = await read(owner.root);
    const current = this.access(id);
    if (current.archived || current.project !== owner.project || current.root !== owner.root) throw stale();
    return result;
  }
  gitView(id: string, signal: AbortSignal) {
    return this.readGit(id, root => gitWorkspace(root, this.protectedRoots, signal));
  }
  gitDiff(id: string, path: string, layer: GitLayer, branch: string | null, head: string | null, signal: AbortSignal) {
    return this.readGit(id, root => gitWorkspaceDiff(root, this.protectedRoots, path, layer, branch, head, signal));
  }
  async act(id: string, action: EditAction) {
    const { root, archived, busy } = this.access(id);
    if (archived) throw stale();
    const turn = this.active.get(id);
    if (action.action === "decide") {
      if (!turn || turn.root !== root || turn.pending?.request.id !== action.id) throw stale();
      turn.pending.decide(action.allow);
    } else {
      if (busy || turn) throw new AppError(409, "DISCUSSION_BUSY", "请等待本轮结束或先停止会话");
      if ((action.action === "mode" && this.mode(root, id) !== action.mode) ||
          (action.action === "workspace" && this.workspaceMode(root, id) !== action.workspaceMode)) this.plans.revoke(id);
      if (action.action === "mode") {
        this.db.prepare(`INSERT INTO session_edit_modes(root,session,mode) VALUES(?,?,?)
          ON CONFLICT(root,session) DO UPDATE SET mode=excluded.mode`).run(root, id, action.mode);
      } else if (action.action === "workspace") {
        this.db.prepare(`INSERT INTO session_workspace_modes(root,session,mode) VALUES(?,?,?)
          ON CONFLICT(root,session) DO UPDATE SET mode=excluded.mode`).run(root, id, action.workspaceMode);
      } else {
        const recorded = this.db.prepare(`SELECT w.identity FROM session_workspace_runs w JOIN session_edit_runs r ON r.id=w.id
          WHERE r.root=? AND r.session=? AND r.id=?`).get(root, id, action.runId) as { identity: string } | undefined;
        if (recorded) requireCheckout(root, recorded.identity);
        const writes = new WorkspaceWrites(root, this.db);
        try {
          writes.claim(this.files.list(root, id, action.runId).filter(f => !f.undone && (!action.path || f.path === action.path)).map(f => f.path));
          await this.files.undo(root, id, action.runId, action.path);
        } finally { writes.release(); }
      }
    }
    return this.state(id);
  }

  // Bind to a real user message only. Main actors can outlive many SDK turns and
  // also receive automatic task notifications without any user authorization.
  begin(id: string, messageId: string) {
    const { root, archived } = this.access(id);
    if (archived) return;
    this.finish(id, "completed");
    let current;
    try { current = checkout(root); } catch { /* Allow read-only discussions about a broken checkout. */ }
    this.active.set(id, { root, messageId, mode: this.mode(root, id), controller: new AbortController(),
      workspaceMode: this.workspaceMode(root, id), checkout: current, writes: new WorkspaceWrites(root, this.db),
      workers: [], failedChecks: new Set() });
  }
  stopChecks(id: string) {
    const turn = this.active.get(id);
    if (turn?.planId) this.plans.stopTurn(id, turn.messageId);
  }
  finish(id: string, status: Exclude<EditStatus, "running">) {
    const turn = this.active.get(id);
    if (!turn) return;
    if (status === "stopped") this.stopChecks(id);
    this.active.delete(id);
    turn.controller.abort();
    turn.writes.release();
    if (turn.runId) {
      if (status === "completed" && hasUnresolvedWork(turn)) status = "failed";
      this.db.prepare("UPDATE session_edit_runs SET endedAt=?, status=? WHERE id=?").run(now(), status, turn.runId);
    }
  }
  close() {
    this.plans.close();
    for (const id of this.active.keys()) this.finish(id, "interrupted");
  }
  blocksPlanning(id: string) {
    const turn = this.active.get(id);
    if (turn?.planId) return true;
    if (!turn?.runId) return false;
    // A Git check can establish the baseline for a user-requested conversion.
    return !!turn.blocked || !!turn.working || !!turn.delegating || this.files.list(turn.root, id, turn.runId).length > 0;
  }
  fullSignal(id: string) {
    const turn = this.active.get(id);
    if (!turn || turn.workspaceMode !== "shared" || turn.mode !== "full" || turn.blocked) return;
    const current = this.access(id);
    if (!current.archived && current.root === turn.root && realpathSync(turn.root) === turn.root) return turn.controller.signal;
  }

  private fileTools(grants: readonly string[], execute: (args: Exclude<Operation, { command: string }>, signal: AbortSignal | undefined, callId: string) => Promise<unknown>) {
    const tools = [];
    if (grants.includes("edit")) tools.push(tool("session_edit",
      "仅在用户要求直接修改时使用。相对项目根的普通文本路径，oldText 须唯一匹配。按返回的本轮文件数和增删行数复核范围。",
      z.strictObject({ path, oldText: text.min(1), newText: text }), execute));
    if (grants.includes("write")) tools.push(tool("session_create",
      "按用户要求在项目内已有目录新建文本文件，禁止覆盖。", z.strictObject({ path, content: text }), execute));
    return tools;
  }

  tools(id: string, grants: readonly string[], parent?: AbortSignal) {
    const execute = (args: Operation, signal: AbortSignal | undefined, callId: string) => this.execute(id, args, callId,
      parent && signal ? AbortSignal.any([parent, signal]) : parent ?? signal);
    const tools = this.fileTools(grants, execute);
    if (tools.length) tools.push(tool("session_check",
      "在项目根目录执行命令。完全访问支持自定义命令，其他模式支持 git diff --check、git status --short、git status --short --branch、pnpm 或 npm 的 test、test:web、typecheck、lint、build 等脚本。文件修改优先使用会话编辑工具，命令写入不可由会话撤销。",
      z.strictObject({ command: z.string().trim().min(1).max(8192).refine(value => !value.includes("\0")) }), execute));
    if (tools.length) tools.push(tool("session_check_plan",
      "仅当用户明确要求多步骤项目检查时，一次提交完整依赖图。用 A、B 等编号，dependsOn 为前置编号数组。服务按权限独立执行 pnpm 脚本或 Git 检查，无需逐步调用或重复运行。不要用于咨询和单条命令。",
      graphSchema, (input, signal) => {
        const turn = this.active.get(id);
        if (!turn || turn.working || turn.delegating || turn.runId) throw stale();
        parent?.throwIfAborted(); signal?.throwIfAborted();
        this.validate(id, turn, turn.controller.signal);
        turn.planId = this.plans.accept(id, turn.messageId, input);
        return { planId: turn.planId, accepted: true };
      }));
    return tools;
  }

  private ensureRun(id: string, turn: Turn) {
    if (turn.runId) return turn.runId;
    if (!turn.checkout) throw stale();
    const run = randomUUID();
    const { identity, branch } = turn.checkout;
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO session_edit_runs(id,root,session,messageId,startedAt,status)
        VALUES(?,?,?,?,?,'running')`).run(run, turn.root, id, turn.messageId, now());
      this.db.prepare("INSERT INTO session_workspace_runs(id, identity, branch) VALUES(?,?,?)").run(run, identity, branch ?? null);
    })();
    turn.runId = run;
    return run;
  }

  private validate(id: string, turn: Turn, signal: AbortSignal) {
    signal.throwIfAborted();
    const current = this.access(id);
    if (this.active.get(id) !== turn || turn.blocked || current.archived || current.planning ||
      current.root !== turn.root || realpathSync(turn.root) !== turn.root) throw stale();
    if (turn.workspaceMode !== "shared")
      throw new AppError(409, "ISOLATED_WORKSPACE", "此会话已选择隔离开发，请通过提案创建独立任务");
    if (!turn.checkout) throw new AppError(409, "WORKSPACE_HEAD", "无法核对本轮开始时的工作区");
    requireCheckout(turn.root, turn.checkout.identity);
  }

  private proof(root: string, id: string, run: string, identity: string) {
    try {
      requireCheckout(root, identity);
      const versions = [];
      for (const { path, after } of this.db.prepare(
        "SELECT path,after FROM session_file_changes WHERE root=? AND session=? AND run=? AND undone=0 ORDER BY path"
      ).iterate(root, id, run) as Iterable<{ path: string; after: string }>) {
        if (this.files.current(root, path) !== after) return;
        versions.push([path, digest(after)]);
      }
      if (versions.length) return digest(JSON.stringify(versions));
    } catch { /* Unreadable, removed or replaced files cannot prove a prior check. */ }
  }

  async withWorkers<T>(id: string, assignments: { name: string; paths: string[] }[], grants: readonly string[],
    parent: AbortSignal | undefined, run: (workers: {
      name: string; paths: string[]; root: string; signal: AbortSignal; read: (path: string) => string;
      tools: ReturnType<SessionEditing["tools"]>; finish: (success: boolean) => void;
    }[]) => Promise<T>): Promise<T> {
    const turn = this.active.get(id);
    if (!turn || turn.planId || turn.working || turn.delegating || !grants.includes("read") ||
      !grants.some(g => g === "edit" || g === "write")) throw stale();
    const batch = new AbortController();
    const signal = AbortSignal.any([turn.controller.signal, batch.signal, ...(parent ? [parent] : [])]);
    this.validate(id, turn, signal);
    const { root } = turn;
    const paths = assignments.flatMap(worker => worker.paths);
    if (!assignments.length || assignments.length > 3 || paths.length > 60 || assignments.some(w => !w.paths.length))
      throw new AppError(400, "WORKSPACE_ASSIGNMENT", "每批可派发 1 到 3 项分工，共指定 1 到 60 个文件");
    const count = activeWorkers.get(root) ?? 0;
    if (count + assignments.length > 3)
      throw new AppError(409, "WORKSPACE_WORKER_BUSY", "当前项目已有其他分工执行，请等待名额释放");
    const versions = new Map(paths.map(path => [path, this.files.current(root, path)]));
    turn.writes.claim(paths);
    const runId = this.ensureRun(id, turn);
    const team = assignments.map(({ name, paths }): WorkspaceWorker => ({ name, paths: [...paths], status: "running" }));
    turn.workers.push(...team);
    const save = () => this.db.prepare("UPDATE session_workspace_runs SET workers=? WHERE id=?").run(JSON.stringify(turn.workers), runId);
    save();
    turn.delegating = true;
    activeWorkers.set(root, count + team.length);
    // Model calls run concurrently. Only the short writes and their permission
    // prompts share a queue so that a decision can never approve another edit.
    let queue = Promise.resolve();
    try {
      return await run(team.map(worker => ({
        name: worker.name, paths: [...worker.paths], root, signal,
        read: path => {
          this.validate(id, turn, signal);
          if (worker.status !== "running") throw stale();
          const value = this.files.current(root, path);
          if (value === null || sensitive(value))
            throw new AppError(403, "WORKSPACE_READ", "无法读取该项目文件");
          return value;
        },
        finish: success => {
          if (signal.aborted || worker.status !== "running") return;
          worker.status = success ? "completed" : "failed";
          save();
        },
        tools: this.fileTools(grants, (args, child, callId) => {
          const operation = queue.then(async () => {
            const combined = child ? AbortSignal.any([signal, child]) : signal;
            this.validate(id, turn, combined);
            if (worker.status !== "running" || !worker.paths.includes(args.path))
              throw new AppError(403, "WORKSPACE_SCOPE", "只能修改当前分工指定的文件");
            if (this.files.current(root, args.path) !== versions.get(args.path))
              throw new AppError(409, "WORKSPACE_FILE_CHANGED", "分派后文件已变化，请重新核对");
            const result = await this.execute(id, args, callId, combined, true);
            versions.set(args.path, this.files.current(root, args.path));
            return result;
          });
          queue = operation.then(() => {}, () => {});
          return operation;
        }),
      })));
    } finally {
      batch.abort();
      await queue;
      const remaining = activeWorkers.get(root)! - team.length;
      if (remaining) activeWorkers.set(root, remaining);
      else activeWorkers.delete(root);
      turn.delegating = false;
      if (this.active.get(id) === turn) {
        for (const worker of team) if (worker.status === "running") worker.status = "failed";
        if (team.some(w => w.status !== "completed")) turn.failed = true;
        save();
      }
    }
  }

  private async approve(turn: Turn, request: Omit<Pending, "runId" | "id">, signal: AbortSignal) {
    const waiting = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    waiting.throwIfAborted();
    const allowed = await new Promise<boolean>((resolve, reject) => {
      const cleanup = () => { delete turn.pending; waiting.removeEventListener("abort", cancel); };
      const cancel = () => { cleanup(); reject(waiting.reason); };
      turn.pending = { request: { ...request, runId: turn.runId!, id: randomUUID() },
        decide: allow => { cleanup(); resolve(allow); } };
      waiting.addEventListener("abort", cancel, { once: true });
    });
    if (!allowed) {
      turn.blocked = true;
      throw new AppError(403, "SESSION_EDIT_DENIED", "用户已拒绝，请停止本轮修改并保留已完成的内容");
    }
  }

  private async execute(id: string, args: Operation, callId: string, sdkSignal?: AbortSignal, worker = false) {
    const turn = this.active.get(id);
    if (!turn || turn.planId || turn.working || turn.blocked || !!turn.delegating !== worker) throw stale();
    const { root, controller, mode } = turn;
    const signal = sdkSignal ? AbortSignal.any([sdkSignal, controller.signal]) : controller.signal;
    const validate = () => this.validate(id, turn, signal);
    validate();
    turn.working = true;
    try {
      const runId = this.ensureRun(id, turn);
      if ("command" in args) {
        const { command } = args;
        const { git, args: scriptArgs } = sessionCommand(command, mode);
        if (needsCommandApproval(mode, git)) await this.approve(turn, { kind: "command", command }, signal);
        validate();
        const projectCheck = !git && scriptArgs.length > 0;
        const before = projectCheck && this.proof(root, id, runId, turn.checkout!.identity);
        if (projectCheck) this.db.prepare("UPDATE session_workspace_runs SET proof=NULL WHERE id=?").run(runId);
        const check = this.commands.check(id, callId, sessionCommandTimeout);
        const result = await checkProject(root, command, mode, signal, check?.append).catch(error => {
          if (signal.aborted) check?.interrupted("本轮已停止，命令中断");
          else if (error instanceof AppError && error.code === "COMMAND_TIMEOUT") check?.interrupted(error.message);
          throw error;
        });
        validate();
        const { success, exitCode } = result;
        this.db.prepare("UPDATE session_edit_runs SET checks=json_insert(checks, '$[#]', json(?)) WHERE id=?")
          .run(JSON.stringify({ command: result.command, success, exitCode, traceId: check?.traceId }), runId);
        // Custom commands share a redacted label in the edit history.
        // Match retries in memory so their arguments stay out of future prompts.
        if (success) turn.failedChecks.delete(command);
        else turn.failedChecks.add(command);
        if (success && before) {
          const stable = before === this.proof(root, id, runId, turn.checkout!.identity);
          this.db.prepare("UPDATE session_workspace_runs SET proof=? WHERE id=?").run(stable ? before : "stale", runId);
          if (!stable) return { ...result, verification: "stale", warning: "检查期间文件已变化，请核对当前内容后重新运行" };
        }
        return result;
      }
      const prepared = await this.files.prepare(root, args.path, args);
      validate();
      if (sensitive(prepared.before ?? "") || sensitive(prepared.after))
        throw new AppError(403, "SESSION_EDIT_SENSITIVE", "文件可能包含凭据，无法保存会话快照");
      turn.writes.claim([args.path]);
      const scope = sessionScope(this.files.list(root, id, runId), this.files.projected(root, id, runId, prepared));
      const expanded = scope.broad && !turn.reviewed;
      const reason = expanded
        ? `本轮预计涉及 ${scope.files} 个文件，共增删 ${scope.lines} 行。可继续本次修改，或拒绝后转为正式任务。`
        : editApproval(mode, args.path);
      if (mode !== "full" && reason) {
        await this.approve(turn, { kind: "content" in args ? "create" : "edit", path: args.path,
          preview: this.files.preview(prepared), reason }, signal);
        validate();
      }
      await this.files.apply(root, id, runId, prepared, signal);
      if (expanded) turn.reviewed = true;
      return { path: args.path, scope };
    } catch (error) {
      if ("command" in args) turn.failedChecks.add(args.command);
      else turn.failed = true;
      throw error;
    } finally {
      turn.working = false;
    }
  }
}
