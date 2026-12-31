import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type Database from "better-sqlite3";
import type { CheckControl, CheckDefinition, CheckReason } from "@agent-devdesk/contracts/engine/check-plans.js";
import type { EditMode, WorkspaceMode } from "@agent-devdesk/contracts/engine/session-edits.js";
import { AppError } from "../domain/domain.js";
import type { LocalCommands } from "../local-commands.js";
import { current, graph, live, passed, ready, snapshot, type Attempt, type Plan, type Step } from "./check-graph.js";
import { checkInputs, commands, workspaceIdentity } from "./check-inputs.js";
import { executeCheck, processState, savedReceipt, type ProcessReceipt } from "./check-process.js";
import { CheckStore, conflict, hasOutstandingChecks } from "./check-store.js";
import { digest } from "./files.js";
import { needsCommandApproval, sessionCommand, sessionCommandTimeout } from "./session-policy.js";
import { checkout, WorkspaceWrites } from "./shared-workspace.js";

type Scope = { project?: string; root: string; grants?: readonly string[]; archived?: boolean; planning?: boolean;
  mode: EditMode; workspaceMode: WorkspaceMode };
type Inputs = Awaited<ReturnType<typeof checkInputs>>;
const denied = () => new AppError(403, "CHECK_SCOPE", "当前项目、会话或工作区未授权此项检查");
const definition = ({ key, kind, dependsOn }: CheckDefinition) => ({ key, kind, dependsOn });
const occupied = (plan: Plan) => plan.steps.map(current).find(live);
function proof(plan: Plan, step: Step, inputs?: Inputs) {
  const hash = inputs?.digests[step.kind];
  if (!hash || inputs?.identity !== plan.identity || !ready(plan, step)) return;
  return digest(JSON.stringify([hash, definition(step), step.dependsOn.map(k => current(plan.steps.find(s => s.key === k)!)!.id)]));
}
function settle(a: Attempt, result: ProcessReceipt) {
  Object.assign(a, result, { validity: "unknown", reason: "evidence" });
}
function suspend(plan: Plan, reason: CheckReason) {
  if (plan.intent === "active") plan.intent = "paused";
  plan.reason = reason;
  delete plan.approval;
  delete plan.retry;
}

export class CheckPlans {
  private store: CheckStore;
  private running = new Map<string, AbortController>();
  private tracking = new Map<string, NodeJS.Timeout>();
  private closed = false;
  get hasActivity() { return this.running.size > 0 || hasOutstandingChecks(this.store.db, this.local); }

  constructor(db: Database.Database, private local: LocalCommands, private access: (session: string) => Scope,
    private readonly updates?: import("../update-gate.js").UpdateGate) {
    this.store = new CheckStore(db);
    for (const id of this.store.unfinished()) {
      const plan = this.store.change(id, p => {
        if (p.intent === "active" && (occupied(p) || p.approval || p.retry || p.steps.some(s => !s.skip && !current(s)))) suspend(p, "restart");
      });
      if (occupied(plan)) this.reconcile(id);
    }
  }

  private authorized(session: string, plan?: Plan) {
    if (this.closed) throw denied();
    const scope = this.access(session);
    if (!scope.project || scope.archived || scope.planning || scope.workspaceMode !== "shared" ||
      !scope.grants?.some(g => g === "edit" || g === "write") || (plan && (session !== plan.session || plan.project !== scope.project || plan.root !== scope.root))) throw denied();
    try {
      if (realpathSync(scope.root) !== scope.root || (plan && workspaceIdentity(scope.root) !== plan.identity)) throw denied();
    } catch { throw new AppError(409, "CHECK_WORKSPACE", "无法确认原项目目录或分支"); }
    return scope;
  }

  // Invoked only by the real user-message transaction or its active Main tool.
  accept(session: string, messageId: string, input: unknown) {
    this.updates?.assertOpen();
    const steps = graph(input);
    const { root, project } = this.authorized(session);
    const previous = this.store.find(project!, session, messageId);
    if (previous) {
      if (JSON.stringify(previous.steps.map(definition)) !== JSON.stringify(steps.map(definition))) throw conflict();
      return previous.id;
    }
    const plain = checkout(root).identity === "directory";
    const plan: Plan = { id: randomUUID(), session, project: project!, messageId, version: 1, createdAt: Date.now(),
      root, identity: workspaceIdentity(root), intent: "active", steps: steps.map(step => ({ ...step, attempts: [],
        skip: plain && sessionCommand(commands[step.kind], "smart").git ? "notGit" : undefined })) };
    this.store.insert(plan);
    // Let the outer user-message transaction commit before any dispatch.
    this.enqueue(plan.id);
    return plan.id;
  }

  private revalidate(plan: Plan, inputs?: Inputs) {
    for (const step of plan.steps) {
      const a = current(step);
      if (!a || live(a) || a.validity === "stale") continue;
      const hash = proof(plan, step, inputs);
      const receipt = savedReceipt(this.local, plan.session, a.id);
      if (!ready(plan, step)) {
        a.validity = "stale"; a.reason = "dependency";
      } else if (!hash || !a.input || !receipt || receipt.state !== a.state || receipt.endedAt !== a.endedAt || receipt.exitCode !== a.exitCode ||
          (a.state === "success" && (!a.process || !a.startedAt || a.exitCode !== 0))) {
        a.validity = "unknown"; a.reason = "evidence";
      } else if (a.input !== hash) {
        a.validity = "stale"; a.reason = "inputs";
      } else {
        a.validity = "valid"; delete a.reason;
      }
    }
  }

  // Old, non-plan command records continue to use the existing owner check.
  checkDetail(session: string, id: string, currentInstance: boolean) {
    const owner = this.store.owner(id);
    if (owner && (!currentInstance || owner.session !== session || this.access(session).project !== owner.project))
      throw new AppError(404, "CHECK_DETAIL_MISSING", "未找到本机命令记录");
  }

  // One consistency scan for the entire session when referencing settled
  // results. Live progress polls read only recorded checkpoints.
  async list(session: string) {
    const scope = this.access(session);
    if (!scope.project) throw denied();
    const plans = this.store.list(scope.project, session).map(id => this.store.load(id));
    for (const p of plans) {
      if (!p.approval && !occupied(p)) continue;
      try { this.authorized(session, p); }
      catch (error) {
        this.store.change(p.id, fresh => {
          if (fresh.intent === "active") suspend(fresh, error instanceof AppError && error.code === "CHECK_SCOPE" ? "permission" : "workspace");
        });
        this.running.get(p.id)?.abort();
      }
    }
    const check = plans.filter(p => !occupied(p) && p.steps.some(s => current(s)?.state === "success" && current(s)?.validity !== "stale"));
    if (check.length) {
      let inputs: Inputs | undefined;
      const eligible = check.filter(p => { try { this.authorized(session, p); return true; } catch { return false; } });
      if (eligible.length) inputs = await checkInputs(scope.root, [...new Set(eligible.flatMap(p => p.steps.map(s => s.kind)))]).catch(() => undefined);
      for (const p of check) {
        this.store.change(p.id, fresh => {
          if (fresh.version !== p.version) return;
          try { this.authorized(session, fresh); }
          catch { this.revalidate(fresh); return; }
          this.revalidate(fresh, inputs);
        });
      }
    }
    if (this.closed || this.access(session).project !== scope.project) throw denied();
    return plans.map(p => snapshot(this.store.load(p.id)));
  }

  control(session: string, action: CheckControl) {
    const { planId, operationId, version, step, action: verb } = action;
    if (verb === "approve" || verb === "retry" || verb === "resume") this.updates?.assertOpen();
    let run = false, approved: Plan["approval"], cancel = false;
    const updated = this.store.change(planId, p => {
      const scope = this.access(session);
      if (p.session !== session || scope.project !== p.project || scope.archived) throw denied();
      if (!this.store.operation(planId, operationId, JSON.stringify([version, verb, step]))) return;
      if (version !== p.version) throw conflict();
      if (verb === "stop" || verb === "deny") {
        if (verb === "deny" && (!step || p.approval?.key !== step)) throw conflict();
        if (p.intent === "stopped" || p.intent === "denied") throw conflict();
        p.intent = verb === "stop" ? "stopped" : "denied";
        suspend(p, p.intent); p.manualOnly = true; cancel = true;
      } else if (verb === "pause") {
        if (p.intent !== "active") throw conflict();
        suspend(p, "paused");
      } else {
        this.authorized(session, p);
        if (verb === "approve") {
          if (!step || !p.approval || p.approval.key !== step || p.intent !== "active" || p.approval.mode !== scope.mode) throw conflict();
          approved = p.approval; delete p.approval;
        } else if (verb === "retry") {
          if (!snapshot(p).steps.some(s => s.key === step && s.retryable)) throw conflict();
          p.retry = step;
        } else if (p.intent !== "paused" && !(p.intent === "active" && (p.reason || occupied(p)?.state === "unconfirmed"))) throw conflict();
        // Continuing a disconnected process is a reconciliation request only.
        // Keep the pause until the old occupation has actually cleared.
        if (!occupied(p) || this.running.has(p.id)) {
          p.intent = "active"; delete p.reason;
          for (const s of p.steps) delete s.blocked;
        }
        run = true;
      }
    });
    if (cancel) this.running.get(planId)?.abort();
    if (run) {
      if (occupied(updated)) {
        if (!this.running.has(planId)) this.reconcile(planId);
      } else this.schedule(planId, approved);
    }
    return this.store.list(updated.project, session).map(id => snapshot(this.store.load(id)));
  }

  revoke(session: string) {
    const { project } = this.access(session);
    if (!project) return;
    for (const id of this.store.list(project, session)) {
      this.store.change(id, p => {
        if (p.intent === "active" && (occupied(p) || p.approval || p.retry || p.steps.some(s => !s.skip && !current(s)))) suspend(p, "permission");
      });
      this.running.get(id)?.abort();
    }
  }
  stopTurn(session: string, message: string) {
    const scope = this.access(session);
    const p = scope.project && this.store.find(scope.project, session, message);
    if (p && (p.intent === "active" || p.intent === "paused")) this.control(session, {
      planId: p.id, version: p.version, operationId: randomUUID(), action: "stop",
    });
  }

  private enqueue(id: string) {
    // Reserve before yielding, including the gap between dependent steps.
    const release = this.updates?.enter();
    queueMicrotask(() => {
      try { this.schedule(id); } finally { release?.(); }
    });
  }

  private schedule(id: string, approval?: Plan["approval"]) {
    if (this.closed || this.updates?.frozen || this.running.has(id)) return;
    // Input collection awaits filesystem and Git before a process is recorded.
    const release = this.updates?.enter();
    void this.dispatch(id, approval).catch(error => {
      if (this.closed || !this.store.db.open) return;
      try {
        this.store.change(id, p => {
          if (p.intent !== "active") return;
          suspend(p, error instanceof AppError && error.code === "CHECK_SCOPE" ? "permission" :
            error instanceof AppError && error.code === "WORKSPACE_BUSY" ? "busy" : "workspace");
        });
      } catch { /* Storage failure: never continue on the strength of memory. */ }
    }).finally(release);
  }

  private async dispatch(id: string, approval?: Plan["approval"]) {
    const before = this.store.load(id);
    if (before.intent !== "active" || occupied(before) || before.approval) return;
    const { session, root } = before;
    this.authorized(session, before);
    const inputs = await checkInputs(root, before.steps.map(s => s.kind));
    if (this.closed) return;
    const lock = new WorkspaceWrites(root, this.store.db);
    let launch: { attempt: Attempt; command: string; mode: EditMode } | undefined;
    try {
      this.store.change(id, plan => {
        if (plan.version !== before.version || plan.intent !== "active" || occupied(plan)) return;
        const { mode } = this.authorized(session, plan);
        this.revalidate(plan, inputs);
        const candidates = plan.steps.filter(step => !step.skip && !step.blocked && ready(plan, step) &&
          (plan.retry ? step.key === plan.retry && !passed(current(step)) : !plan.manualOnly && !current(step)));
        // An automatically permitted independent Git check needn't wait for an
        // unrelated script approval. No script is selected for implicit replay.
        const permits = (s: Step) => !needsCommandApproval(mode, sessionCommand(commands[s.kind], mode).git);
        const step = candidates.find(permits) ?? candidates[0];
        if (!step) { delete plan.retry; return; }
        const input = proof(plan, step, inputs);
        if (!input) {
          step.blocked = "evidence"; delete plan.retry;
          if (candidates.length > 1) this.enqueue(id);
          return;
        }
        const command = commands[step.kind];
        sessionCommand(command, mode);
        const granted = approval && approval.key === step.key && approval.input === input && approval.mode === mode;
        if (!permits(step) && !granted) {
          plan.approval = { id: randomUUID(), key: step.key, input, mode };
          return;
        }
        lock.claimProject();
        const attempt: Attempt = { id: granted ? approval!.id : randomUUID(), sequence: step.attempts.length + 1,
          state: "starting", timeoutMs: sessionCommandTimeout, validity: "unknown", input, commit: inputs.commit };
        step.attempts.push(attempt);
        delete plan.retry;
        launch = { attempt, command, mode };
      });
      if (!launch) return;
      const { attempt, command, mode } = launch;
      const controller = new AbortController();
      this.running.set(id, controller);
      const result = await executeCheck({ commands: this.local, owner: session, id: attempt.id, root, command,
        signal: controller.signal, timeoutMs: attempt.timeoutMs,
        beforeSpawn: () => {
          const plan = this.store.load(id);
          if (plan.intent !== "active" || occupied(plan)?.id !== attempt.id || this.authorized(session, plan).mode !== mode) throw denied();
        },
        onStart: process => this.store.change(id, p => {
          const a = occupied(p);
          if (a?.id !== attempt.id || a.state !== "starting") throw conflict();
          a.state = "running"; a.process = process; a.startedAt = Date.now();
        }),
        onProgress: at => this.store.progress(attempt.id, at),
      });
      if (this.closed) return;
      let after: Inputs | undefined;
      try {
        this.authorized(session, before);
        after = await checkInputs(root, before.steps.map(s => s.kind));
        this.authorized(session, before);
      } catch { after = undefined; }
      if (this.closed) return;
      const next = this.store.change(id, plan => {
        const a = occupied(plan);
        if (a?.id !== attempt.id) return;
        settle(a, result);
        this.revalidate(plan, after);
        // Missing end-of-execution evidence cannot be repaired by a later scan.
        if (a.validity === "unknown") delete a.input;
        if (!after && plan.intent === "active") suspend(plan, "permission");
      });
      if (next.intent === "active" && next.steps.some(s => !s.skip && !current(s) && ready(next, s))) this.enqueue(id);
    } catch (error) {
      if (launch && !this.closed) this.reconcile(id);
      throw error;
    } finally {
      if (launch) this.running.delete(id);
      lock.release();
    }
  }

  // Reopening never schedules a command. Only a matching, persisted receipt
  // proves its outcome. An unresolved launch keeps the unique occupation.
  private reconcile(id: string) {
    clearTimeout(this.tracking.get(id));
    this.tracking.delete(id);
    if (this.closed || !this.store.db.open) return;
    const plan = this.store.change(id, p => {
      const a = occupied(p);
      if (!a) return;
      const receipt = savedReceipt(this.local, p.session, a.id);
      if (receipt) { settle(a, receipt); return; }
      const status = a.process ? processState(a.process) : "unknown";
      if (status === "ended") {
        a.state = "interrupted"; a.reason = "evidence";
      } else {
        a.state = status === "running" ? "running" : "unconfirmed";
        a.reason = status === "running" ? "restart" : "identity";
      }
    });
    if (occupied(plan)?.state === "running") {
      this.tracking.set(id, setTimeout(() => {
        try { this.reconcile(id); } catch { /* fail closed */ }
      }, 2000).unref());
    }
  }

  close() {
    this.closed = true;
    for (const timer of this.tracking.values()) clearTimeout(timer);
    this.tracking.clear();
  }
}
