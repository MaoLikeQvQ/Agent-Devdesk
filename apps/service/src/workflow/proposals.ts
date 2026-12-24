import { join } from "node:path";
import type { Proposal, Task } from "../domain/domain.js";
import { AppError } from "../domain/domain.js";
import { checkTaskBranch } from "./delivery.js";
import { git, openSpec } from "../workspace/commands.js";
import { digest, proposalFiles, readText, saveText } from "../workspace/files.js";

export function proposalHash(proposal: Proposal, allowProgress = false) {
  const files = proposal.files.map(file => ({
    path: file.path,
    content: allowProgress && file.path === "tasks.md" ? file.content.replace(/^(\s*[-*+]\s+)\[[xX ]\]/gm, "$1[ ]") : file.content,
  }));
  return digest(JSON.stringify(files));
}

export function assertProposal(task: Task, reviewed: Proposal | undefined, folder: string, first = false) {
  const current = proposalFiles(folder, task.revision);
  if (!reviewed || proposalHash(reviewed) !== task.planHash || proposalHash(current, !first) !== proposalHash(reviewed, !first)) {
    throw new AppError(409, "PLAN_CHANGED", "提案与确认版本不一致，请核对计划正文后重试");
  }
  return reviewed;
}

export async function assertPlanningFiles(task: Task, signal: AbortSignal) {
  const cwd = task.worktree!;
  await checkTaskBranch(task, signal);
  if (await git(cwd, ["rev-parse", "HEAD"], signal) !== (task.plan?.inputSha ?? task.baseSha)) {
    throw new AppError(409, "PLAN_BASE_CHANGED", "规划工作区的分支或基线提交已改变，请先核对");
  }
  // In a shared checkout only the reviewed proposal belongs to this task at approval.
  if (task.workspaceMode === "shared") return;
  const files = await git(cwd, ["status", "--porcelain=v1", "--no-renames", "-z", "-uall"], signal, 2_000_000);
  const prefix = "openspec/changes/" + task.changeId + "/";
  for (const item of files.split("\0").filter(Boolean)) {
    const path = item.slice(3);
    if (path.startsWith(prefix)) continue;
    if (task.initialConfigHash && ["openspec/changes/archive/.gitkeep", "openspec/specs/.gitkeep"].includes(path)
      && !readText(cwd, path).content.trim()) continue;
    if (path === "openspec/config.yaml" && task.initialConfigHash && readText(cwd, path).version === task.initialConfigHash) continue;
    throw new AppError(409, "PLAN_SCOPE", "规划工作区含提案之外的改动，请核对文件 " + path);
  }
}

export async function readProgress(task: Pick<Task, "worktree" | "changeId">, signal: AbortSignal) {
  const result = await openSpec(task.worktree!, ["instructions", "apply", "--change", task.changeId!, "--json"], signal);
  const { progress } = JSON.parse(result) as Pick<Task, "progress">;
  if (!progress?.total || progress.complete + progress.remaining !== progress.total) {
    throw new AppError(409, "PLAN_TASKS", "提案缺少可跟踪的任务清单");
  }
  return progress;
}

export function assertArchive(task: Task, reviewed: Proposal | undefined) {
  const folder = join(task.worktree!, task.archivePath!);
  assertProposal(task, reviewed, folder);
  const tasks = readText(folder, "tasks.md");
  const changed = task.completedTasksHash ? tasks.version !== task.completedTasksHash : /^\s*[-*+]\s+\[ \]/m.test(tasks.content);
  if (changed) {
    throw new AppError(409, "ARCHIVE_CHANGED", "已归档的任务清单发生变化，请先核对");
  }
}

// Progress is separate from business edits. Use the same checkbox grammar as
// proposalHash, so an acknowledgement can never replace approved task text.
export function checklist(task: Task, approved: Proposal | undefined, completed: number[] = []) {
  if (task.archivePath || !task.worktree || !task.changeId || !approved?.approvedAt) {
    throw new AppError(409, "CHECKLIST_CLOSED", "清单未批准或已归档");
  }
  const folder = "openspec/changes/" + task.changeId;
  const path = folder + "/tasks.md";
  const current = readText(task.worktree, path);
  assertProposal(task, approved, join(task.worktree, folder));
  const items: { index: number; text: string; done: boolean }[] = [];
  const selected = new Set(completed);
  const updated = current.content.replace(/^([ \t]*[-*+][ \t]+)\[([xX ])\]([^\r\n]*)/gm, (line, prefix, mark, text) => {
    const index = items.length + 1;
    const checked = selected.has(index);
    items.push({ index, text: text.trim(), done: checked || mark !== " " });
    return checked && mark === " " ? prefix + "[x]" + text : line;
  });
  if (completed.some(index => !Number.isInteger(index) || index < 1 || index > items.length)) {
    throw new AppError(400, "CHECKLIST_ITEM", "请使用 read_scope 中的清单序号");
  }
  if (updated !== current.content) saveText(task.worktree, path, current.version, updated);
  return items;
}
