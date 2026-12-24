import { z } from "zod";
import type { PlanItem, Task, TaskScope } from "@agent-devdesk/contracts";
import { AppError, TaskInput } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { integrationTree, type ConflictResolver } from "./delivery.js";
import { git } from "../workspace/commands.js";
import { assertArchive, assertPlanningFiles, assertProposal } from "./proposals.js";
import { requiredChecks } from "./review-evidence.js";
import { join } from "node:path";

const scopeItem = TaskInput.pick({ title: true, goal: true }).extend({
  verification: z.enum(["web", "non_application"]).optional(),
  criteria: z.array(z.string().trim().min(1).max(2000)).min(1).max(30),
});
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const scope = scopeItem.extend({
  tasks: z.array(scopeItem.extend({
    key,
    dependsOn: z.array(key).max(7),
    independentOutcome: z.string().trim().min(1).max(1000)
      .describe("单独交付这一项后用户能获得什么。同一成果的开发、测试和说明请合并，省略 tasks 或填 []。"),
  })).max(8).refine(items => items.length !== 1).optional()
    .describe("单一成果省略 tasks，必须提供此键时填 []。仅多个独立交付和验收的成果填 2 至 8 项数组。"),
});
export const scopeParameters = z.toJSONSchema(scope);

function outcomeKey(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "").replace(/[。.!?]+$/u, "");
}

export function parseScope(input: unknown): Omit<TaskScope, "id"> {
  const result = scope.safeParse(input);
  if (!result.success) throw new Error("请提供开发标题、目标和可验证的验收条件。单一目标省略 tasks 或填 []。多个独立成果需提供 key、independentOutcome 和 dependsOn，共 2 至 8 项");
  const { tasks, ...parent } = result.data;
  if (!tasks?.length) return parent;
  const remaining = new Set(tasks.map(item => item.key));
  if (remaining.size !== tasks.length || remaining.has("integration")) throw new Error("子任务 key 必须唯一，integration 由系统保留");
  const resolved = new Set<string>();
  while (remaining.size) {
    const next = tasks.find(item => remaining.has(item.key) && item.dependsOn.every(id => resolved.has(id)));
    if (!next || new Set(next.dependsOn).size !== next.dependsOn.length) throw new Error("依赖必须指向方案内其他子任务，不可重复或形成循环");
    resolved.add(next.key);
    remaining.delete(next.key);
  }
  const outcomes = new Set<string>();
  for (const task of tasks) {
    const outcome = outcomeKey(task.independentOutcome);
    if (!outcome || outcomes.has(outcome)) {
      throw new Error("各子任务必须有不同的独立交付成果。请合并同一成果的步骤并保留所有验收条件，只有一个目标时省略 tasks 或填 []。");
    }
    outcomes.add(outcome);
  }
  if (tasks.some(item => item.verification !== "non_application")) parent.verification = "web";
  return { ...parent, tasks };
}

export function planContext(scope: TaskScope, item?: PlanItem) {
  if (!scope.tasks) return "";
  const graph = scope.tasks.map(({ key, title, independentOutcome, dependsOn }) => ({ key, title, independentOutcome, dependsOn }));
  return "\n方案：" + scope.title + "，任务关系：" + JSON.stringify(graph) +
    (item ? "\n方案总目标：" + scope.goal + "\n方案验收条件：" + JSON.stringify(scope.criteria) +
      "\n仅规划 " + item.key + " 的独立实现与验收，前置候选由系统纳入工作树。"
      : "\n这是集成任务。所有前置候选由系统纳入工作树，仅规划接口联调、集成修复和整体验收，不重复子任务。") +
    "各任务使用独立的规格能力名称，避免同时修改同一份规格。";
}

export function dependencies(store: Store, task: Task) {
  if (!task.plan) return [];
  const members = store.tasks(task.projectId).filter(item => item.plan?.id === task.plan!.id);
  return task.plan.dependsOn.map(key => {
    const member = members.find(item => item.plan!.key === key);
    const accepted = task.workspaceMode === "shared"
      ? member?.workspaceMode === "shared" && member.status === "delivered" && member.worktree === task.worktree &&
        member.baseSha === task.baseSha && member.targetBranch === task.targetBranch
      : member?.workspaceMode !== "shared" && member?.status === "ready" && !!member.archivePath;
    if (!member || !accepted || !member.candidateSha || !member.verificationId) {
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
export async function includeDependencies(store: Store, task: Task, signal: AbortSignal, resolve?: ConflictResolver) {
  const plan = task.plan!;
  const cwd = task.worktree!;
  const inputs = dependencies(store, task);
  if (task.workspaceMode === "shared") {
    await assertPlanningFiles(task, signal);
    return { ...task, plan: { ...plan, waiting: false, inputSha: task.baseSha } };
  }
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
    const tree = await integrationTree(cwd, head, sha, signal, resolve, member);
    head = await git(cwd, ["-c", "user.name=Agent DevDesk", "-c", "user.email=agent-devdesk@localhost",
      "commit-tree", tree, "-p", head, "-p", sha, "-m", "Integrate " + member.id], signal);
  }
  await assertPlanningFiles(task, signal);
  signal.throwIfAborted();
  if (head !== task.baseSha) {
    store.update(task.id, { plan: { ...plan, inputIntent: head } }, "已记录待纳入的前置候选");
    await git(cwd, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", head]);
  }
  return prepared(head);
}

export async function assertIntegrated(store: Store, task: Task, signal: AbortSignal) {
  if (!task.plan?.integration) return;
  await assertContains(task.worktree!, task.candidateSha!, dependencies(store, task), signal);
}
