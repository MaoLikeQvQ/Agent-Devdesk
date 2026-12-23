import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { EditAction, EditMode, EditRun, EditStatus, SessionEdits } from "@agent-devdesk/contracts/engine/session-edits.js";
import { AppError, now } from "../domain/domain.js";
import { tool } from "../engine/agents.js";
import { sensitive } from "../engine/knowledge-events.js";
import { SessionFiles } from "./session-files.js";
import { checkProject, editApproval, sessionCommand, sessionCommandTimeout, sessionScope } from "./session-policy.js";

type Access = { root: string; archived?: boolean; busy: boolean; planning?: boolean };
type Pending = NonNullable<SessionEdits["pending"]>;
type Turn = {
  messageId: string; root: string; mode: EditMode; controller: AbortController;
  runId?: string; pending?: { request: Pending; decide: (allow: boolean) => void };
  working?: boolean; reviewed?: boolean; blocked?: boolean; failed?: boolean;
};
type Operation = { path: string; oldText: string; newText: string } | { path: string; content: string } | { command: string };
const stale = () => new AppError(409, "SESSION_EDIT_STALE", "本次操作已失效，请刷新会话后重试");
const path = z.string().min(1).max(4096);
const text = z.string().max(512 * 1024);

export class SessionEditing {
  private files: SessionFiles;
  private active = new Map<string, Turn>();
  constructor(private db: Database.Database, protectedRoots: string[], private access: (id: string) => Access,
    private commands: import("../local-commands.js").LocalCommands) {
    this.files = new SessionFiles(db, protectedRoots);
    db.exec(`CREATE TABLE IF NOT EXISTS session_edit_modes(
      root TEXT NOT NULL, session TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY(root,session));
      CREATE TABLE IF NOT EXISTS session_edit_runs(
        id TEXT PRIMARY KEY, root TEXT NOT NULL, session TEXT NOT NULL, messageId TEXT NOT NULL,
        startedAt TEXT NOT NULL, endedAt TEXT, status TEXT NOT NULL, checks TEXT NOT NULL DEFAULT '[]');
      CREATE INDEX IF NOT EXISTS session_edit_history ON session_edit_runs(root,session)`);
    db.prepare("UPDATE session_edit_runs SET status='interrupted', endedAt=? WHERE status='running'").run(now());
    db.prepare("DELETE FROM session_edit_runs WHERE endedAt < ?").run(new Date(Date.now() - 30 * 86400_000).toISOString());
  }

  private mode(root: string, id: string) {
    const row = this.db.prepare("SELECT mode FROM session_edit_modes WHERE root=? AND session=?").get(root, id) as { mode: EditMode } | undefined;
    return row?.mode ?? "ask";
  }
  prompt(id: string) {
    const { root, archived } = this.access(id);
    if (archived) return "";
    const mode = this.mode(root, id);
    const latest = this.db.prepare(`SELECT id, status, checks FROM session_edit_runs
      WHERE root=? AND session=? ORDER BY rowid DESC LIMIT 1`).get(root, id) as { id: string; status: EditStatus; checks: string } | undefined;
    if (!latest && mode === "ask") return "";
    const permission = mode === "full" ? "完全访问权限，按用户要求直接编辑和执行命令，无需另行批准"
      : mode === "smart" ? "智能批准，服务按风险请求授权" : "逐次批准，由工具发起授权";
    const lines = ["当前会话工具权限为" + permission + "。用户只咨询时不改文件。"];
    if (latest && ["stopped", "interrupted", "failed"].includes(latest.status)) {
      const files = this.files.list(root, id, latest.id).filter(file => !file.undone).map(file => file.path);
      lines.push("上轮未完成，以下记录仅供核对，用户明确要求后才继续。", JSON.stringify({
        files: files.slice(0, 30), total: files.length, checks: (JSON.parse(latest.checks) as EditRun["checks"]).slice(-5)
          .map(({ command, success, exitCode }) => ({ command, success, exitCode })),
      }).slice(0, 3000));
    }
    return lines.join("\n");
  }
  state(id: string): SessionEdits {
    const { root } = this.access(id);
    const byRun = this.files.byRun(root, id);
    const rows = this.db.prepare(`SELECT id, messageId, startedAt, endedAt, status, checks FROM session_edit_runs
      WHERE root=? AND session=? ORDER BY rowid DESC LIMIT 100`).all(root, id) as (Omit<EditRun, "files" | "checks"> & { checks: string })[];
    return {
      mode: this.mode(root, id), pending: this.active.get(id)?.pending?.request,
      runs: rows.reverse().map(row => {
        const files = byRun.get(row.id) ?? [];
        const scope = sessionScope(files.filter(file => !file.undone));
        const reason = scope.broad ? `本轮涉及 ${scope.files} 个文件，共增删 ${scope.lines} 行。` : undefined;
        return { ...row, endedAt: row.endedAt ?? undefined, checks: JSON.parse(row.checks), files, reason };
      }),
      files: this.files.list(root, id),
    };
  }
  diff(id: string, file: string, runId?: string) {
    return this.files.diff(this.access(id).root, id, file, runId);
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
      if (action.action === "mode") {
        this.db.prepare(`INSERT INTO session_edit_modes(root,session,mode) VALUES(?,?,?)
          ON CONFLICT(root,session) DO UPDATE SET mode=excluded.mode`).run(root, id, action.mode);
      } else await this.files.undo(root, id, action.runId, action.path);
    }
    return this.state(id);
  }

  // Bind to a real user message only. Main actors can outlive many SDK turns and
  // also receive automatic task notifications without any user authorization.
  begin(id: string, messageId: string) {
    const { root, archived } = this.access(id);
    if (archived) return;
    this.finish(id, "completed");
    this.active.set(id, { root, messageId, mode: this.mode(root, id), controller: new AbortController() });
  }
  finish(id: string, status: Exclude<EditStatus, "running">) {
    const turn = this.active.get(id);
    if (!turn) return;
    this.active.delete(id);
    turn.controller.abort();
    if (turn.runId) {
      if (status === "completed" && (turn.failed || turn.blocked)) status = "failed";
      this.db.prepare("UPDATE session_edit_runs SET endedAt=?, status=? WHERE id=?").run(now(), status, turn.runId);
    }
  }
  close() {
    for (const id of this.active.keys()) this.finish(id, "interrupted");
  }
  blocksPlanning(id: string) {
    const turn = this.active.get(id);
    if (!turn?.runId) return false;
    // A Git check can establish the baseline for a user-requested conversion.
    return !!turn.blocked || !!turn.working || this.files.list(turn.root, id, turn.runId).length > 0;
  }
  fullSignal(id: string) {
    const turn = this.active.get(id);
    if (!turn || turn.mode !== "full" || turn.blocked) return;
    const current = this.access(id);
    if (!current.archived && current.root === turn.root && realpathSync(turn.root) === turn.root) return turn.controller.signal;
  }

  tools(id: string, grants: readonly string[], parent?: AbortSignal) {
    const execute = (args: Operation, signal: AbortSignal | undefined, callId: string) => this.execute(id, args, callId,
      parent && signal ? AbortSignal.any([parent, signal]) : parent ?? signal);
    const tools = [];
    if (grants.includes("edit")) tools.push(tool("session_edit",
      "仅在用户要求直接修改时使用。相对项目根的普通文本路径，oldText 须唯一匹配。按返回的本轮文件数和增删行数复核范围。",
      z.strictObject({ path, oldText: text.min(1), newText: text }), execute));
    if (grants.includes("write")) tools.push(tool("session_create",
      "按用户要求在项目内已有目录新建文本文件，禁止覆盖。", z.strictObject({ path, content: text }), execute));
    if (tools.length) tools.push(tool("session_check",
      "在项目根目录执行命令。完全访问支持自定义命令，其他模式支持 git diff --check、git status --short、pnpm 或 npm 的 test、test:web、typecheck、lint、build 等脚本。文件修改优先使用会话编辑工具，命令写入不可由会话撤销。",
      z.strictObject({ command: z.string().trim().min(1).max(8192).refine(value => !value.includes("\0")) }), execute));
    return tools;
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

  private async execute(id: string, args: Operation, callId: string, sdkSignal?: AbortSignal) {
    const turn = this.active.get(id);
    if (!turn || turn.working || turn.blocked) throw stale();
    const { root, controller, mode } = turn;
    const signal = sdkSignal ? AbortSignal.any([sdkSignal, controller.signal]) : controller.signal;
    const validate = () => {
      signal.throwIfAborted();
      const current = this.access(id);
      if (this.active.get(id) !== turn || current.archived || current.planning || current.root !== root || realpathSync(root) !== root) throw stale();
    };
    validate();
    turn.working = true;
    try {
      if (!turn.runId) {
        turn.runId = randomUUID();
        this.db.prepare(`INSERT INTO session_edit_runs(id,root,session,messageId,startedAt,status)
          VALUES(?,?,?,?,?,'running')`).run(turn.runId, root, id, turn.messageId, now());
      }
      const runId = turn.runId;
      if ("command" in args) {
        const { command } = args;
        const { git } = sessionCommand(command, mode);
        if (mode === "ask" || (mode === "smart" && !git)) await this.approve(turn, { kind: "command", command }, signal);
        validate();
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
        turn.failed = !success;
        return result;
      }
      const prepared = await this.files.prepare(root, args.path, args);
      validate();
      if (sensitive(prepared.before ?? "") || sensitive(prepared.after))
        throw new AppError(403, "SESSION_EDIT_SENSITIVE", "文件可能包含凭据，无法保存会话快照");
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
      turn.failed = true;
      throw error;
    } finally {
      turn.working = false;
    }
  }
}
