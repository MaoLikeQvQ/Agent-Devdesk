import type { Task } from "../domain/domain.js";
import { AppError, errorMessage } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { git, run } from "../workspace/commands.js";

export async function checkTaskBranch(task: Task, signal: AbortSignal) {
  if (task.workspaceMode === "shared") {
    if (!task.worktree || !task.targetBranch || !task.baseSha ||
        await git(task.worktree, ["symbolic-ref", "--short", "HEAD"], signal) !== task.targetBranch ||
        await git(task.worktree, ["rev-parse", "HEAD"], signal) !== task.baseSha) {
      throw new AppError(409, "PLAN_BASE_CHANGED", "共享工作区分支或基线已变化，请重新核对任务");
    }
    return;
  }
  if (!task.worktree || await git(task.worktree, ["symbolic-ref", "--short", "HEAD"], signal) !== (task.worktreeBranch ?? "agent-devdesk/" + task.id)) {
    throw new AppError(409, "WORKTREE_MISMATCH", "任务工作区分支已变化，请恢复任务分支后再继续");
  }
}

export async function targetHead(store: Store, task: Task, signal?: AbortSignal) {
  const project = store.project(task.projectId);
  if (!task.targetBranch || await git(project.path, ["symbolic-ref", "--short", "HEAD"], signal) !== task.targetBranch) {
    throw new AppError(409, "TARGET_BRANCH_CHANGED", "请在原项目检出任务记录中的目标分支");
  }
  return git(project.path, ["rev-parse", "HEAD"], signal);
}

export async function reconcileDeliveries(store: Store) {
  for (const task of store.tasks()) {
    if (task.workspaceMode === "shared" || task.status === "delivered" || task.mergeSha || !task.mergeIntent || task.mergeIntent !== task.candidateSha) continue;
    try {
      const path = store.project(task.projectId).path;
      const head = await git(path, ["rev-parse", "--verify", "refs/heads/" + task.targetBranch]);
      if (head === task.mergeIntent) {
        if (task.deliveryPolicy) {
          store.update(task.id, { status: "interrupted", mergeSha: head, resumeAt: "verify", error: "已合入，等待正式复验" }, "已核对合入版本，请继续正式复验");
        } else {
          store.update(task.id, { status: "delivered", mergeSha: head, error: undefined }, "已核对先前完成的本地合入");
        }
      } else {
        store.update(task.id, { status: "ready", mergeIntent: undefined, mergeApproval: undefined, error: "上次合入未确认，请核对目标分支" }, "已保留交付候选");
      }
    } catch (error) {
      store.event(task.id, "delivery.recovery_failed", "暂时无法核对目标分支，已保留合入记录。" + errorMessage(error));
    }
  }
}

export type ConflictResolver = (left: string, right: string, member?: Task) => Promise<string>;

export async function integrationTree(cwd: string, left: string, right: string, signal: AbortSignal,
  resolve?: ConflictResolver, member?: Task) {
  const result = await run("git", ["merge-tree", "--write-tree", left, right], {
    cwd, signal, env: { GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.code === 0) return result.output.split("\n")[0];
  if (result.code !== 1) throw new AppError(409, "GIT_FAILED", "无法试合并：" + result.output.slice(-2000));
  const prefix = member ? "前置候选集成冲突" : "目标分支与候选集成冲突";
  if (resolve) {
    try {
      return await resolve(left, right, member);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof AppError && error.code === "CONFLICT_MANUAL")) throw error;
      throw new AppError(409, error.code, prefix + "，" + error.message);
    }
  }
  throw new AppError(409, member ? "PLAN_CONFLICT" : "REFRESH_CONFLICT", prefix + "，原候选已保留");
}

export async function refreshCandidate(store: Store, task: Task, target: string, signal: AbortSignal, resolve?: ConflictResolver) {
  const { worktree: cwd, candidateSha, baseSha } = task;
  if (!cwd || !candidateSha || !baseSha || !task.archivePath) throw new AppError(409, "CANDIDATE_MISSING", "缺少原候选提交");
  await checkTaskBranch(task, signal);
  if (await targetHead(store, task, signal) !== target || target === baseSha) {
    throw new AppError(409, "STALE_TARGET", "请重新核对目标分支最新提交");
  }
  if (await git(cwd, ["status", "--porcelain"], signal) || await git(cwd, ["rev-parse", "HEAD"], signal) !== candidateSha) {
    throw new AppError(409, "STALE_CANDIDATE", "任务工作区已变化，请先复验当前候选");
  }
  if (await git(cwd, ["merge-base", baseSha, target], signal) !== baseSha || await git(cwd, ["merge-base", candidateSha, target], signal) === candidateSha) {
    throw new AppError(409, "TARGET_DIVERGED", "目标历史已改写或已包含候选，请人工核对分支");
  }
  const treeId = await integrationTree(cwd, candidateSha, target, signal, resolve);
  return advanceCandidate(store, task, target, treeId, signal);
}

// A correction after failed tests descends from the failed candidate, retaining
// the exact history and evidence without rewriting either parent.
export async function advanceCandidate(store: Store, task: Task, target: string, treeId: string, signal: AbortSignal) {
  const cwd = task.worktree!;
  const candidateSha = task.candidateSha!;
  const correction = target === task.baseSha;
  if (correction && await git(cwd, ["rev-parse", candidateSha + "^{tree}"], signal) === treeId) {
    throw new AppError(409, "CONFLICT_UNCHANGED", "修复结果与未通过测试的版本相同，已停止重试");
  }
  if (await git(cwd, ["diff", "--name-only", candidateSha, treeId, "--", task.archivePath!], signal)) {
    throw new AppError(409, "ARCHIVE_CHANGED", "目标分支修改了本任务的归档，请先核对");
  }
  const next = await git(cwd, ["-c", "user.name=Agent DevDesk", "-c", "user.email=agent-devdesk@localhost", "-c", "commit.gpgsign=false",
    "commit-tree", treeId, "-p", candidateSha, ...(correction ? [] : ["-p", target]), "-m", "Refresh delivery candidate for " + task.id], signal);
  await checkTaskBranch(task, signal);
  if (await targetHead(store, task, signal) !== target || await git(cwd, ["rev-parse", "HEAD"], signal) !== candidateSha ||
      await git(cwd, ["status", "--porcelain"], signal)) {
    throw new AppError(409, "STALE_TARGET", "分支在更新期间发生变化，请重新核对");
  }
  const current = store.task(task.id);
  if (current.revision !== task.revision || current.goalVersion !== task.goalVersion ||
      current.candidateSha !== candidateSha || current.mergeSha) {
    throw new AppError(409, "STALE_CANDIDATE", "任务版本已变化，原候选已保留");
  }
  signal.throwIfAborted();
  // Complete the local ref update and its bookkeeping together, even on cancel.
  await git(cwd, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", next]);
  return store.update(task.id, {
    status: "verifying", baseSha: target, candidateSha: next, resumeAt: "verify", error: undefined,
    mergeIntent: undefined, mergeApproval: undefined, verificationId: undefined,
  }, "已将目标分支的更新纳入任务候选，重新执行验收");
}
