import { z } from "zod";
import type { CheckAttempt, CheckDefinition, CheckKind, CheckPlan, CheckReason, CheckState, CheckStep } from "@agent-devdesk/contracts/engine/check-plans.js";
import type { EditMode } from "@agent-devdesk/contracts/engine/session-edits.js";
import { AppError } from "../domain/domain.js";
import type { ProcessIdentity } from "./check-process.js";

const key = z.string().regex(/^[A-Z]\d?$/);
export const graphSchema = z.strictObject({ steps: z.array(z.strictObject({ key,
  kind: z.enum(["typecheck", "test", "build", "lint", "diff", "status"]), dependsOn: z.array(key).max(15),
})).min(2).max(16) });
const invalid = () => new AppError(400, "INVALID_CHECK_GRAPH", "请使用唯一的步骤编号，检查依赖是否存在、重复或成环");

// Stable topological order also makes validity propagation a single forward pass.
export function graph(input: unknown) {
  const { steps } = graphSchema.parse(input);
  const pending = new Map(steps.map(step => [step.key, step]));
  if (pending.size !== steps.length) throw invalid();
  const ordered: CheckDefinition[] = [];
  while (pending.size) {
    const next = [...pending.values()].find(step => step.dependsOn.every(parent => ordered.some(s => s.key === parent)));
    if (!next || new Set(next.dependsOn).size !== next.dependsOn.length) throw invalid();
    pending.delete(next.key);
    ordered.push(next);
  }
  return ordered;
}

// An explicit, whole-message notation, also usable without a configured model.
// Never infer a plan from words in a conversation or from previous commands.
export function explicitGraph(text: string) {
  const body = /^(?:请)?(?:一次)?(?:建立|创建)项目检查计划[：:]\s*([^。]+?)(?:。检查失败时保留结果，不改文件)?。?$/u.exec(text.trim())?.[1];
  if (!body) return;
  const names = new Map<string, CheckKind>([["类型检查", "typecheck"], ["测试", "test"], ["构建", "build"],
    ["代码规范检查", "lint"], ["Git 差异检查", "diff"], ["Git 状态", "status"]]);
  const parts = body.split(/[,，;；\n]/);
  if (parts.length < 2) return;
  const steps: CheckDefinition[] = [];
  for (const part of parts) {
    const match = /^([A-Z]\d?)\s+(.+?)(?:\s*依赖\s*([A-Z]\d?(?:[ \t\u3000]*、[ \t\u3000]*[A-Z]\d?)*))?$/.exec(part.trim());
    const kind = match && names.get(match[2]);
    if (!match || !kind) return;
    steps.push({ key: match[1], kind, dependsOn: match[3]?.split(/[ \t\u3000]*、[ \t\u3000]*/) ?? [] });
  }
  return graph({ steps });
}

export type Attempt = CheckAttempt & { input?: string; commit?: string; process?: ProcessIdentity };
export type Step = CheckDefinition & { attempts: Attempt[]; skip?: CheckReason; blocked?: CheckReason };
export type Plan = Pick<CheckPlan, "id" | "messageId" | "version" | "createdAt" | "intent" | "reason"> & {
  session: string; project: string; root: string; identity: string; steps: Step[];
  approval?: { id: string; key: string; input: string; mode: EditMode };
  retry?: string; manualOnly?: boolean;
};
export const live = (a?: Attempt) => !!a && ["running", "starting", "unconfirmed"].includes(a.state);
export const current = (step: Step) => step.attempts.at(-1);
export const passed = (a?: Attempt) => a?.state === "success" && a.exitCode === 0 && a.validity === "valid";
export const ready = (plan: Plan, step: Step) => step.dependsOn.every(key => passed(current(plan.steps.find(s => s.key === key)!)));

function projectStep(plan: Plan, step: Step): CheckStep {
  const { key, kind, dependsOn } = step;
  const attempts = step.attempts.map(({ process, input, commit, ...attempt }) => attempt);
  const a = current(step);
  let state: CheckState = "notRun", reason: CheckReason | undefined;
  const eligible = ready(plan, step);
  if (a && live(a)) { state = a.state; reason = a.reason; }
  else if (step.skip) { state = "skipped"; reason = step.skip; }
  else if (plan.approval?.key === key) { state = "approval"; reason = "approval"; }
  else if (a && plan.retry !== key && (a.state !== "success" || passed(a))) { state = a.state; reason = a.reason; }
  else if (!eligible) reason = "dependency";
  else if (step.blocked || plan.reason) reason = step.blocked ?? plan.reason;
  else if (plan.intent !== "active") reason = plan.intent;
  else if ((a || plan.manualOnly) && plan.retry !== key) reason = a?.reason ?? "manual";
  else if (plan.approval) reason = "approval";
  else state = "waiting";
  const retryable = !!(eligible && !step.skip && !passed(a) && !plan.approval && (a || plan.manualOnly || plan.intent === "denied" || plan.intent === "stopped" || step.blocked) &&
    !plan.steps.some(s => live(current(s))) && !plan.retry && plan.intent !== "paused");
  return { key, kind, dependsOn, attempts, state, reason, retryable };
}

export function snapshot(plan: Plan): CheckPlan {
  const { id, messageId, version, createdAt, intent, reason } = plan;
  const steps = plan.steps.map(step => projectStep(plan, step));
  const counts: CheckPlan["report"]["counts"] = {};
  let completed = 0;
  for (const step of steps) {
    counts[step.state] = (counts[step.state] ?? 0) + 1;
    if (["success", "failed", "timeout", "interrupted", "stopped", "skipped"].includes(step.state)) completed++;
  }
  return { id, messageId, version, createdAt, intent, reason, steps,
    report: { completed, total: steps.length, counts, passed: intent === "active" && !reason && counts.success === steps.length } };
}
