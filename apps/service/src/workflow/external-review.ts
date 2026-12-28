import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { ExternalReview, ExternalReviewInput, Task } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { deliveryReport } from "../domain/delivery-report.js";
import { git, openSpec } from "../workspace/commands.js";
import { digest, readText } from "../workspace/files.js";
import { assertProposal, checklist, readProgress } from "./proposals.js";
import { evidenceReferences, freezeDelivery, requiredChecks } from "./review-evidence.js";
import { assertSharedSnapshot, sharedSnapshot } from "./shared-delivery.js";
import type { Workflow } from "./workflow.js";

const unavailable = (reason: string) => new AppError(409, "EXTERNAL_REVIEW_UNAVAILABLE", reason);
const stale = () => unavailable("任务、验收配置或工作区已变化，请重新核对后确认");

function scope(workflow: Workflow, task: Task) {
  const { store } = workflow;
  if (task.workspaceMode !== "shared" || task.plan || task.archivePath || task.mergeSha || task.mergeIntent ||
      !task.worktree || !task.changeId || !/^[a-z0-9-]+$/.test(task.changeId)) {
    throw unavailable("仅支持未归档的独立共享任务");
  }
  if (task.worktree !== store.project(task.projectId).path || realpathSync(task.worktree) !== task.worktree)
    throw unavailable("项目目录已变化，请核对当前工作区");
  if (workflow.isConsulting(task.id) || store.question(task.id) ||
      task.team?.workers.some(worker => worker.status === "queued" || worker.status === "running") ||
      store.runs(task.id).some(run => run.status === "running"))
    throw unavailable("仍有运行中的任务、分工或待答复的问题");
  const folder = join(task.worktree, "openspec", "changes", task.changeId);
  if (realpathSync(folder) !== folder) throw unavailable("提案目录已变化");
  const approved = assertProposal(task, store.proposal(task.id, task.revision), folder);
  if (!approved.approvedAt || approved.revision !== task.revision || approved.baseSha !== task.baseSha ||
      approved.targetBranch !== task.targetBranch) throw unavailable("缺少当前版本和基线对应的提案批准记录");
  return { approved, completedTasksHash: readText(folder, "tasks.md").version };
}

// Scope approval stays pinned to the original commit. Only the read-only
// verification path may use a descendant as its snapshot base.
async function reviewHead(task: Task, signal: AbortSignal) {
  const cwd = task.worktree!;
  const base = task.baseSha;
  if (!base || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw unavailable("缺少原任务基线");
  const branch = await git(cwd, ["symbolic-ref", "--quiet", "HEAD"], signal).catch(() => "");
  if (branch !== "refs/heads/" + task.targetBranch) throw unavailable("请切回任务分支 " + task.targetBranch + " 后重新核对");
  const head = await git(cwd, ["rev-parse", "HEAD"], signal);
  if (head !== base) {
    try {
      await git(cwd, ["--no-replace-objects", "merge-base", "--is-ancestor", base, head], signal);
    } catch {
      signal.throwIfAborted();
      throw unavailable("当前提交无法追溯到原任务基线，请核对提交历史和任务范围");
    }
  }
  if (await git(cwd, ["ls-files", "--unmerged", "-z"], signal))
    throw unavailable("项目存在未解决的 Git 冲突，请处理后重新核对");
  return head;
}

export async function assertExternalSnapshot(workflow: Workflow, task: Task, signal: AbortSignal) {
  const head = await reviewHead(task, signal);
  if (head !== task.reviewHeadSha) throw stale();
  await assertSharedSnapshot(workflow.store, { ...task, baseSha: head }, signal);
  assertReviewCurrent(workflow, task, signal);
}

type Assessment = ExternalReview & Pick<Task, "completedTasksHash" | "candidateSha">;

async function assess(workflow: Workflow, task: Task): Promise<Assessment> {
  const result: Assessment = { revision: task.revision, goalVersion: task.goalVersion ?? 1,
    updatedAt: task.updatedAt, baseSha: task.baseSha, eligible: false, blocked: true };
  try {
    if (!["failed", "interrupted"].includes(task.status) || task.resumeAt === "plan" || workflow.isActive(task.id))
      throw unavailable("只能复验失败或中断的实施任务");
    const { approved, completedTasksHash } = scope(workflow, task);
    const items = checklist(task, approved);
    const remaining = items.filter(item => !item.done).length;
    result.progress = { total: items.length, complete: items.length - remaining, remaining };
    const signal = AbortSignal.timeout(60_000);
    const head = await reviewHead(task, signal);
    result.headSha = head;
    result.blocked = head !== task.baseSha;
    if (!items.length || remaining) {
      const message = items.length ? "还有 " + remaining + " 项清单未完成" : "提案缺少任务清单";
      return { ...result, reason: result.blocked ? message + "，提交已更新，请核对范围后再继续开发" : message };
    }
    if (!task.testCommand?.trim()) return { ...result, reason: "缺少项目测试命令" };
    if (task.verification !== "non_application" && (!task.previewCommand?.trim() ||
        !task.browserSteps?.some(step => ["text", "exactText", "visible"].includes(step.kind))))
      return { ...result, reason: "缺少预览命令或有效的浏览器断言" };
    const candidateSha = await sharedSnapshot(workflow.store, { ...task, baseSha: head, completedTasksHash }, signal);
    if (workflow.isActive(task.id) || workflow.isConsulting(task.id) ||
        JSON.stringify(workflow.store.task(task.id)) !== JSON.stringify(task)) throw stale();
    const snapshot = digest(JSON.stringify([task, approved.approvedAt, head, candidateSha]));
    return { ...result, eligible: true, snapshot, candidateSha, completedTasksHash };
  } catch (error) {
    return { ...result, blocked: true, reason: error instanceof AppError ? error.message : "无法核对项目目录或提案文件" };
  }
}

export async function inspectExternalReview(workflow: Workflow, id: string): Promise<ExternalReview> {
  const { candidateSha, completedTasksHash, ...review } = await assess(workflow, workflow.store.task(id));
  return review;
}

export async function confirmExternalReview(workflow: Workflow, task: Task, input: ExternalReviewInput) {
  if (input.confirmed !== true || input.revision !== task.revision || input.goalVersion !== (task.goalVersion ?? 1) ||
      input.updatedAt !== task.updatedAt) throw stale();
  const result = await assess(workflow, task);
  if (!result.eligible) throw unavailable(result.reason ?? "当前任务无法复验");
  if (!result.snapshot || result.snapshot !== input.snapshot) throw stale();
  return { progress: result.progress, completedTasksHash: result.completedTasksHash, candidateSha: result.candidateSha,
    reviewHeadSha: result.headSha };
}

// Waiting for a slow preview changes these two fields without changing the approved inputs.
function reviewVersion({ updatedAt, recoveryState, ...version }: Task) {
  return JSON.stringify(version);
}

export function assertReviewCurrent(workflow: Workflow, task: Task, signal: AbortSignal) {
  signal.throwIfAborted();
  const current = workflow.store.task(task.id);
  if (current.status !== "verifying" || reviewVersion(current) !== reviewVersion(task) ||
      scope(workflow, current).completedTasksHash !== task.completedTasksHash) throw stale();
}

export async function validateExternalPlan(workflow: Workflow, task: Task, signal: AbortSignal) {
  assertReviewCurrent(workflow, task, signal);
  const progress = await readProgress(task, signal);
  if (progress.remaining || progress.total !== task.progress?.total) throw unavailable("OpenSpec 未确认全部清单完成");
  await openSpec(task.worktree!, ["validate", task.changeId!, "--type", "change", "--strict", "--no-interactive"], signal);
  assertReviewCurrent(workflow, task, signal);
}

export async function externalReport(workflow: Workflow, task: Task, signal: AbortSignal) {
  const refs = evidenceReferences(workflow.store, task, [], workflow.data);
  const evidence = requiredChecks(task).map(kind => {
    const ref = refs.find(item => item.kind === kind);
    if (!ref || (ref.kind !== "test" && ref.kind !== "browser")) throw unavailable("本轮验收记录不完整");
    return { kind: ref.kind, title: ref.name, description: "当前工作区快照验收通过", checkRef: ref.checkRef };
  });
  const screenshot = refs.find(item => item.kind === "screenshot" && !item.baseline);
  const report = deliveryReport.parse({
    candidateSha: task.candidateSha, verificationId: task.verificationId,
    summary: "用户确认外部改动后，服务已复验当前共享目录。OpenSpec 清单及已配置的检查全部通过。",
    usage: "在当前项目目录使用已验证的改动，验收记录中可查看本轮检查结果。",
    limitations: ["本轮复验未执行提交、合入或归档。共享目录快照包含其他改动。",
      "原始基线 " + task.baseSha + "，复验提交 " + task.reviewHeadSha],
    unverified: ["验收配置以外的行为未验证。"],
    evidence: screenshot?.kind === "screenshot" ? [...evidence,
      { kind: "screenshot", checkRef: screenshot.checkRef, title: "浏览器截图", description: "本轮浏览器验收截图" }] : evidence,
  });
  return freezeDelivery(workflow.store, task, workflow.data, report, refs, signal);
}
