import type Database from "better-sqlite3";
import type { LocalCommandDetail } from "@agent-devdesk/contracts/engine/trace.js";
import { toolText } from "./engine/activity.js";
import type { ProcessReceipt } from "./workspace/check-process.js";

const limit = 1024 * 1024;
const retention = 30 * 86400_000;
type Running = { owner: string; detail: LocalCommandDetail; progress: NonNullable<LocalCommandDetail["progress"]> };
export type CommandScope = { log: LocalCommands; owner: string; configuredCommand?: () => string | undefined };

function setOutput(detail: LocalCommandDetail, text: string) {
  if (text.length > limit) detail.truncated = true;
  detail.output = text.slice(-limit);
}

// SDK bash uses structuredContent, worker shells use details, and the
// workspace check tools serialize their receipts into a single text block.
type CommandReceipt = {
  exitCode?: unknown; exit_code?: unknown; code?: unknown; success?: unknown; output?: unknown; truncated?: unknown;
};
export function commandResult(name: string, result: { structuredContent?: CommandReceipt; details?: CommandReceipt; content?: unknown } | undefined) {
  const text = toolText(result);
  let receipt = result?.structuredContent ?? result?.details;
  if (name === "run_check" && text.startsWith("{")) {
    try { receipt = JSON.parse(text); } catch { /* A failed check can return plain text. */ }
  }
  const code = receipt?.exitCode ?? receipt?.exit_code ?? receipt?.code;
  const exitCode = typeof code === "number" && Number.isSafeInteger(code) && code >= 0 ? code : undefined;
  const output: string = typeof receipt?.output === "string" ? receipt.output : text;
  return { exitCode, output, failed: receipt?.success === false || !!exitCode, truncated: receipt?.truncated === true };
}

// Raw shell data is separate from both the activity projection and the SDK
// transcript. Only structured check attempts checkpoint live output.
export class LocalCommands {
  private live = new Map<string, Running>();
  private checks = new Map<string, string>();
  private lastCleanup = 0;

  get hasActivity() { return this.live.size > 0; }

  constructor(private db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS local_commands (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL, detail TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS local_commands_created ON local_commands(created);
    CREATE TABLE IF NOT EXISTS local_check_receipts (
      id TEXT PRIMARY KEY REFERENCES local_commands(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, state TEXT NOT NULL, exit_code INTEGER, ended_at INTEGER NOT NULL
    )`);
    this.cleanup(Date.now());
  }

  private cleanup(now: number) {
    this.db.prepare("DELETE FROM local_commands WHERE created < ?").run(now - retention);
    this.lastCleanup = now;
  }

  start(owner: string, id: string, tool: string, callId: string, command?: string) {
    const detail: LocalCommandDetail = { command, output: "" };
    const key = tool === "session_check" || tool === "run_check" ? owner + "/" + callId : undefined;
    const progress: Running["progress"] = tool === "session_check" ? {} : { startedAt: Date.now() };
    this.live.set(id, { owner, detail, progress });
    if (key) this.checks.set(key, id);
    return {
      snapshot(text: string) {
        if (text && tool !== "session_check" && text !== detail.output) {
          progress.lastOutputAt = Date.now();
          setOutput(detail, text);
        }
      },
      finish: (result?: ReturnType<typeof commandResult>, error = false) => {
        if (!this.live.delete(id)) return;
        if (key && this.checks.get(key) === id) this.checks.delete(key);
        if (result) {
          detail.exitCode = result.exitCode;
          if (result.truncated) detail.truncated = true;
          // Keep pre-timeout output even when the SDK returns only an error.
          if (error && result.exitCode === undefined && result.output && (!detail.output || !result.output.startsWith(detail.output)))
            detail.error = result.output.slice(-limit);
          else if (result.output && !(key && detail.output)) setOutput(detail, result.output);
        }
        // Failure to save diagnostic output must not interrupt the next
        // model call or print the private command to the service log.
        try {
          const now = Date.now();
          if (now - this.lastCleanup >= 86400_000) this.cleanup(now);
          this.db.prepare("INSERT INTO local_commands VALUES (?,?,?,?)")
            .run(id, owner, now, JSON.stringify(detail));
        } catch {
          console.warn("无法保存本机命令记录", id);
        }
      },
    };
  }

  // session_check can time out before producing a receipt. Observe the
  // process directly, without forwarding its raw output to SDK callbacks.
  check(owner: string, callId: string, timeoutMs?: number) {
    const traceId = this.checks.get(owner + "/" + callId);
    const running = traceId && this.live.get(traceId);
    if (!traceId || !running) return;
    const { detail, progress } = running;
    progress.startedAt ??= Date.now();
    if (timeoutMs !== undefined) progress.timeoutMs = timeoutMs;
    return {
      traceId,
      append: (chunk: string) => {
        if (!chunk || !this.live.has(traceId)) return;
        progress.lastOutputAt = Date.now();
        setOutput(detail, detail.output + chunk);
      },
      interrupted: (reason: string) => { detail.error = reason; },
    };
  }

  // Reserve before dispatch, then update only that row. Unlike SDK logging,
  // persistence failures must reach the scheduler, never become a success.
  reserveCheck(owner: string, id: string, command: string) {
    const created = Date.now();
    if (created - this.lastCleanup >= 86400_000) this.cleanup(created);
    const detail: LocalCommandDetail = { command, output: "" };
    const progress: Running["progress"] = {};
    const running = { owner, detail, progress };
    this.db.prepare("INSERT INTO local_commands (id,owner,created,detail) VALUES (?,?,?,?)")
      .run(id, owner, created, JSON.stringify(detail));
    this.live.set(id, running);
    let dirty = false;
    const save = () => {
      const saved = this.db.prepare("UPDATE local_commands SET detail=? WHERE id=? AND owner=? AND created=?")
        .run(JSON.stringify(detail), id, owner, created);
      if (saved.changes !== 1) throw new Error("本机检查记录已不可用");
      dirty = false;
    };
    return {
      started: (timeoutMs: number) => { Object.assign(progress, { startedAt: Date.now(), timeoutMs }); },
      append: (chunk: string) => {
        if (!chunk || this.live.get(id) !== running) return;
        progress.lastOutputAt = Date.now();
        setOutput(detail, detail.output + chunk);
        dirty = true;
      },
      flush: () => { if (dirty) save(); },
      finish: this.db.transaction((receipt: ProcessReceipt, error?: string) => {
        detail.exitCode = receipt.exitCode;
        if (error) {
          if (error.length > limit) detail.truncated = true;
          detail.error = error.slice(-limit);
        }
        save();
        this.db.prepare("INSERT INTO local_check_receipts (id,owner,state,exit_code,ended_at) VALUES (?,?,?,?,?)")
          .run(id, owner, receipt.state, receipt.exitCode ?? null, receipt.endedAt);
      }),
      release: () => { if (this.live.get(id) === running) this.live.delete(id); },
    };
  }

  checkReceipt(owner: string, id: string): ProcessReceipt | undefined {
    const row = this.db.prepare(`SELECT r.state, r.exit_code AS exitCode, r.ended_at AS endedAt
      FROM local_check_receipts r JOIN local_commands c ON c.id=r.id AND c.owner=r.owner
      WHERE r.id=? AND r.owner=? AND c.created>=?`).get(id, owner, Date.now() - retention) as
      { state: ProcessReceipt["state"]; exitCode: number | null; endedAt: number } | undefined;
    if (!row || !Number.isSafeInteger(row.endedAt) || row.endedAt <= 0 ||
      !["success", "failed", "timeout", "interrupted", "stopped"].includes(row.state) ||
      (row.state === "success" && row.exitCode !== 0) ||
      (row.exitCode !== null && (!Number.isSafeInteger(row.exitCode) || row.exitCode < 0))) return;
    return row.exitCode === null ? { state: row.state, endedAt: row.endedAt } : { ...row, exitCode: row.exitCode };
  }

  read(owner: string, id: string, view?: "progress" | "live"): LocalCommandDetail | null {
    const running = this.live.get(id);
    if (running?.owner === owner) {
      const { detail, progress } = running;
      if (view === "progress") return { progress: { ...progress }, output: "" };
      if (view === "live" && detail.output.length > 32768)
        return { ...detail, progress: { ...progress }, output: detail.output.slice(-32768), truncated: true };
      return { ...detail, progress: { ...progress } };
    }
    if (view === "progress") {
      const saved = this.db.prepare("SELECT 1 FROM local_commands WHERE id=? AND owner=? AND created >= ?")
        .get(id, owner, Date.now() - retention);
      return saved ? { output: "" } : null;
    }
    const json = this.db.prepare("SELECT detail FROM local_commands WHERE id=? AND owner=? AND created >= ?")
      .pluck().get(id, owner, Date.now() - retention);
    return typeof json === "string" ? JSON.parse(json) : null;
  }

  purge(owner: string) {
    this.db.prepare("DELETE FROM local_commands WHERE owner=?").run(owner);
    for (const [id, item] of this.live) if (item.owner === owner) this.live.delete(id);
    for (const [key, id] of this.checks) if (!this.live.has(id)) this.checks.delete(key);
  }
}
