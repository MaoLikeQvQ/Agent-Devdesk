import { z } from "zod";
import type { PlanItem, Task, TaskScope } from "@agent-devdesk/contracts";
import { AppError, TaskInput } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { git, run } from "../workspace/commands.js";
import { assertArchive, assertPlanningFiles, assertProposal } from "./proposals.js";
import { requiredChecks } from "./review-evidence.js";
import { join } from "node:path";

const scopeItem = TaskInput.pick({ title: true, goal: true }).extend({
  verification: z.enum(["web", "non_application"]).optional(),
  criteria: z.array(z.string().trim().min(1).max(2000)).min(1).max(30),
});
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const scope = scopeItem.extend({
  tasks: z.array(scopeItem.extend({ key, dependsOn: z.array(key).max(7) })).min(2).max(8).optional(),
});
export const scopeParameters = z.toJSONSchema(scope);

export function parseScope(input: unknown): Omit<TaskScope, "id"> {
  const result = scope.safeParse(input);
  if (!result.success) throw new Error("请提供开发标题、目标和可验证的验收条件。独立子任务需提供 key 和 dependsOn，共 2 至 8 项");
  const tasks = result.data.tasks;
  if (!tasks) return result.data;
  const remaining = new Set(tasks.map(item => item.key));
  if (remaining.size !== tasks.length || remaining.has("integration")) throw new Error("子任务 key 必须唯一，integration 由系统保留");
  const resolved = new Set<string>();
  while (remaining.size) {
    const next = tasks.find(item => remaining.has(item.key) && item.dependsOn.every(id => resolved.has(id)));
    if (!next || new Set(next.dependsOn).size !== next.dependsOn.length) throw new Error("依赖必须指向方案内其他子任务，不可重复或形成循环");
    resolved.add(next.key);
    remaining.delete(next.key);
  }
  if (tasks.some(item => item.verification !== "non_application")) result.data.verification = "web";
  return result.data;
}

export function planContext(scope: TaskScope, item?: PlanItem) {
  if (!scope.tasks) return "";
  const graph = scope.tasks.map(({ key, title, dependsOn }) => ({ key, title, dependsOn }));
  return "\n方案：" + scope.title + "，任务关系：" + JSON.stringify(graph) +
    (item ? "\n仅规划 " + item.key + " 的独立实现与验收，前置候选由系统纳入工作树。"
      : "\n这是集成任务。所有前置候选由系统纳入工作树，仅规划接口联调、集成修复和整体验收，不重复子任务。") +
    "各任务使用独立的规格能力名称，避免同时修改同一份规格。";
}

export function dependencies(store: Store, task: Task) {
  if (!task.plan) return [];
  const members = store.tasks(task.projectId).filter(item => item.plan?.id === task.plan!.id);
  return task.plan.dependsOn.map(key => {
    const member = members.find(item => item.plan!.key === key);
    if (!member || member.status !== "ready" || !member.candidateSha || !member.verificationId || !member.archivePath) {
      throw new AppError(409, "PLAN_WAITING", "等待前置任务通过验收：" + key);
    }
    const checks = store.checks(member.id).filter(check => check.sha === member.candidateSha &&
      check.revision === member.revision && check.verificationId === member.verificationId);
    if (![...requiredChecks(member), "review"].every(kind => checks.findLast(check => check.kind === kind)?.success)) {
      throw new AppError(409, "PLAN_EVIDENCE", "前置任务验收记录不完整：" + key);
    }
    return member;
  });
}

async function assertContains(cwd: string, head: string, inputs: Task[], signal: AbortSignal) {
  for (const member of inputs) {
    if (await git(cwd, ["merge-base", head, member.candidateSha!], signal) !== member.candidateSha) {
      throw new AppError(409, "PLAN_STALE", "当前集成版本缺少前置候选：" + member.title);
    }
  }
}

// Keep the intent until the caller records the start of implementation. A restart
// between Git and SQLite can then recognize our exact fast-forward.
export async function includeDependencies(store: Store, task: Task, signal: AbortSignal) {
  const plan = task.plan!;
  const cwd = task.worktree!;
  const inputs = dependencies(store, task);
  const prepared = (inputSha: string): Task => ({
    ...task, plan: { ...plan, waiting: false, inputIntent: undefined, inputSha },
  });
  const applied = plan.inputIntent && await git(cwd, ["rev-parse", "HEAD"], signal) === plan.inputIntent
    ? prepared(plan.inputIntent) : undefined;
  await assertPlanningFiles(applied ?? task, signal);
  const proposal = assertProposal(task, store.proposal(task.id, task.revision), join(cwd, "openspec", "changes", task.changeId!), true);
  if (!proposal.approvedAt) throw new AppError(409, "APPROVAL_REQUIRED", "任务缺少用户确认记录");
  for (const member of inputs) assertArchive(member, store.proposal(member.id, member.revision));
  if (applied) {
    await assertContains(cwd, plan.inputIntent!, inputs, signal);
    return applied;
  }
  let head = task.baseSha!;
  for (const member of inputs) {
    const sha = member.candidateSha!;
    const common = await git(cwd, ["merge-base", head, sha], signal);
    if (common === sha) continue;
    if (common === head) {
      head = sha;
      continue;
    }
    const merged = await run("git", ["merge-tree", "--write-tree", head, sha], { cwd, signal });
    if (merged.code !== 0) throw new AppError(409, "PLAN_CONFLICT", "前置候选集成冲突，原候选和目标分支已保留。\n" + merged.output.slice(-2000));
    head = await git(cwd, ["-c", "user.name=Agent DevDesk", "-c", "user.email=agent-devdesk@localhost",
      "commit-tree", merged.output.split("\n")[0], "-p", head, "-p", sha, "-m", "Integrate " + member.id], signal);
  }
  await assertPlanningFiles(task, signal);
  signal.throwIfAborted();
  if (head !== task.baseSha) {
    store.update(task.id, { plan: { ...plan, inputIntent: head } }, "已记录待纳入的前置候选");
    await git(cwd, ["merge", "--ff-only", head]);
  }
  return prepared(head);
}

export async function assertIntegrated(store: Store, task: Task, signal: AbortSignal) {
  if (!task.plan?.integration) return;
  await assertContains(task.worktree!, task.candidateSha!, dependencies(store, task), signal);
}
