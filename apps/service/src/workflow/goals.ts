import { activeStates, AppError, now } from "../domain/domain.js";
import type { GoalSnapshot } from "@agent-devdesk/contracts";
import type { Workflow } from "./workflow.js";

type GoalChange = {
  version: number; revision: number; candidateSha: string | null; updatedAt: string; goal: string;
};

/** New goals never reuse the previous proposal, approval or verification evidence. */
export function changeGoal(workflow: Workflow, id: string, input: GoalChange) {
  const { store } = workflow;
  const task = store.task(id);
  if (task.plan) throw new AppError(409, "PLAN_LOCKED", "当前目标属于已确认的方案，请在主会话重新规划");
  const version = task.goalVersion ?? 1;
  if (workflow.isActive(id) || workflow.isConsulting(id) || activeStates.has(task.status)) {
    throw new AppError(409, "GOAL_BUSY", "请先停止当前执行或咨询，等待所有成员退出后更改目标");
  }
  if (task.status === "delivered" || task.mergeIntent || task.mergeSha) {
    throw new AppError(409, "GOAL_LOCKED", "任务已合入或合入结果待核对，请另建任务");
  }
  if (version !== input.version || task.revision !== input.revision || task.updatedAt !== input.updatedAt ||
      (task.candidateSha ?? null) !== input.candidateSha) {
    throw new AppError(409, "GOAL_CHANGED", "任务已更新，请重新核对目标和候选版本");
  }
  if (task.goal === input.goal) throw new AppError(400, "GOAL_SAME", "目标没有变化");
  const { title, goal, revision, worktree, worktreeBranch, changeId, candidateSha, baseSha, verificationId, archivePath, team } = task;
  const previous: GoalSnapshot = {
    version, title, goal, revision, worktree, worktreeBranch, changeId, candidateSha, baseSha, prototypeContext: task.prototypeContext,
    verificationId, archivePath, team, replacedAt: now(),
  };
  const result = store.db.transaction(() => {
    const next = store.update(id, {
      status: "draft", goal: input.goal, verification: "web", mergeApproval: undefined, goalVersion: version + 1, goalHistory: [...(task.goalHistory ?? []), previous],
      worktreeBranch: task.workspaceMode === "shared" ? undefined : "agent-devdesk/" + id + "-v" + (version + 1),
      worktree: undefined, changeId: undefined,
      prototypeContext: undefined, team: undefined, reviewHeadSha: undefined, baseSha: undefined, targetBranch: undefined, planHash: undefined, candidateSha: undefined,
      archivePath: undefined, mergeSha: undefined, resumeAt: undefined, verificationId: undefined, progress: undefined,
      error: undefined, initialConfigHash: undefined, completedTasksHash: undefined,
    });
    const event = store.insertEvent(id, "goal.changed", "目标已更新，正在重新规划，实施前需要重新确认", { version: version + 1 });
    if (task.originMainSessionId) store.chat(task.originMainSessionId, "system", title + " · 目标已更新，正在重新规划", id);
    // Admit the job only after all writes succeed. A missing model rolls back the change.
    workflow.action(id, "plan");
    return { next, event };
  })();
  workflow.releaseLead(task);
  store.emit(result.event);
  return result.next;
}
