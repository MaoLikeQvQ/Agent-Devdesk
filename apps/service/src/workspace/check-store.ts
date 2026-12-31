import type Database from "better-sqlite3";
import { AppError } from "../domain/domain.js";
import { live, type Attempt, type Plan } from "./check-graph.js";
import { processState } from "./check-process.js";
import type { LocalCommands } from "../local-commands.js";

// Check processes are detached. A stopped or not-yet-reopened project can
// still own one. Inspect without migrating the DB or dispatching a new plan.
export function hasOutstandingChecks(db: Database.Database, commands?: LocalCommands) {
  const rows = db.prepare<[], { id: string; session: string; data: string }>(`SELECT a.id,p.session,a.data
    FROM session_check_attempts a LEFT JOIN session_check_plans p ON p.id=a.plan WHERE a.occupied=1`).all();
  for (const row of rows) {
    if (commands?.checkReceipt(row.session, row.id)) continue;
    const attempt: Attempt = JSON.parse(row.data);
    const state = attempt.process && processState(attempt.process);
    if (state === "running") return true;
    if (state !== "ended") throw new Error("无法确认检查进程已结束");
  }
  return false;
}

export const conflict = () => new AppError(409, "CHECK_PLAN_CHANGED", "检查计划已变化，请刷新后重试");

// Immutable graph + control state, append-only attempt identities, idempotent operations.
// Neither user-turn retention nor formal task evidence owns these records.
export class CheckStore {
  constructor(readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS session_check_plans(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL, message TEXT NOT NULL,
      version INTEGER NOT NULL, state TEXT NOT NULL, UNIQUE(project,session,message));
      CREATE TABLE IF NOT EXISTS session_check_attempts(
        id TEXT PRIMARY KEY, plan TEXT NOT NULL REFERENCES session_check_plans(id) ON DELETE CASCADE,
        step TEXT NOT NULL, sequence INTEGER NOT NULL, occupied INTEGER NOT NULL, data TEXT NOT NULL,
        UNIQUE(plan,step,sequence));
      CREATE UNIQUE INDEX IF NOT EXISTS session_check_occupied ON session_check_attempts(plan) WHERE occupied=1;
      CREATE TABLE IF NOT EXISTS session_check_operations(
        plan TEXT NOT NULL REFERENCES session_check_plans(id) ON DELETE CASCADE,
        operation TEXT NOT NULL, request TEXT NOT NULL, PRIMARY KEY(plan,operation))`);
  }

  list(project: string, session: string) {
    return this.db.prepare("SELECT id FROM session_check_plans WHERE project=? AND session=? ORDER BY rowid")
      .pluck().all(project, session) as string[];
  }
  owner(id: string) {
    return this.db.prepare(`SELECT p.project,p.session FROM session_check_attempts a
      JOIN session_check_plans p ON a.plan=p.id WHERE a.id=?`).get(id) as { project: string; session: string } | undefined;
  }
  unfinished() {
    return this.db.prepare(`SELECT id FROM session_check_plans WHERE json_extract(state,'$.intent')='active'
      OR id IN (SELECT plan FROM session_check_attempts WHERE occupied=1)`).pluck().all() as string[];
  }
  find(project: string, session: string, message: string) {
    const id = this.db.prepare("SELECT id FROM session_check_plans WHERE project=? AND session=? AND message=?")
      .pluck().get(project, session, message);
    if (typeof id === "string") return this.load(id);
  }
  load(id: string): Plan {
    const json = this.db.prepare("SELECT state FROM session_check_plans WHERE id=?").pluck().get(id);
    if (typeof json !== "string") throw conflict();
    const plan: Plan = JSON.parse(json);
    const attempts = this.db.prepare("SELECT step,data FROM session_check_attempts WHERE plan=? ORDER BY sequence").all(id) as {step:string;data:string}[];
    for (const row of attempts) plan.steps.find(s => s.key === row.step)!.attempts.push(JSON.parse(row.data));
    return plan;
  }
  private state(plan: Plan) {
    return JSON.stringify({ ...plan, steps: plan.steps.map(s => ({ ...s, attempts: [] })) });
  }
  insert(p: Plan) {
    this.db.prepare("INSERT INTO session_check_plans VALUES(?,?,?,?,?,?)").run(p.id, p.project, p.session, p.messageId, p.version, this.state(p));
  }
  // No awaiting inside the transaction. Receipts and callbacks re-load by attempt
  // identity so a pause or stop can never be overwritten by an earlier snapshot.
  change(id: string, apply: (plan: Plan) => void): Plan {
    return this.db.transaction(() => {
      const plan = this.load(id);
      const before = this.state(plan);
      const originals = new Map(plan.steps.flatMap(s => s.attempts.map(a => [a.id, JSON.stringify(a)] as const)));
      apply(plan);
      let dirty = before !== this.state(plan);
      for (const step of plan.steps) for (const attempt of step.attempts) {
        const data = JSON.stringify(attempt);
        if (originals.get(attempt.id) === data) continue;
        dirty = true;
        if (!originals.has(attempt.id)) {
          this.db.prepare("INSERT INTO session_check_attempts VALUES(?,?,?,?,?,?)")
            .run(attempt.id, id, step.key, attempt.sequence, Number(live(attempt)), data);
        } else {
          this.db.prepare("UPDATE session_check_attempts SET occupied=?,data=? WHERE plan=? AND id=?")
            .run(Number(live(attempt)), data, id, attempt.id);
        }
      }
      if (dirty) {
        const old = plan.version++;
        if (!this.db.prepare("UPDATE session_check_plans SET version=?,state=? WHERE id=? AND version=?")
          .run(plan.version, this.state(plan), id, old).changes) throw conflict();
      }
      return plan;
    }).immediate();
  }
  progress(id: string, at: number) {
    this.db.prepare(`UPDATE session_check_attempts SET data=json_set(data,'$.lastProgressAt',?)
      WHERE id=? AND occupied=1 AND COALESCE(json_extract(data,'$.lastProgressAt'),0)<?`).run(at, id, at);
  }
  operation(plan: string, id: string, request: string) {
    const old = this.db.prepare("SELECT request FROM session_check_operations WHERE plan=? AND operation=?").pluck().get(plan, id);
    if (old === request) return false;
    if (old !== undefined) throw conflict();
    this.db.prepare("INSERT INTO session_check_operations VALUES(?,?,?)").run(plan, id, request);
    return true;
  }
}
