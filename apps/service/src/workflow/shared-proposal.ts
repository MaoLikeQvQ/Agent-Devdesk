import { WorkspaceWrites } from "../workspace/shared-workspace.js";
import { mkdirSync, lstatSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Proposal, Task } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { git, openSpec } from "../workspace/commands.js";
import { readText, within } from "../workspace/files.js";
import { assertPlanningFiles, assertProposal, readProgress } from "./proposals.js";
import { targetHead } from "./delivery.js";
import type { Workflow } from "./workflow.js";

// The project may already contain unrelated changes. Never replace a directory,
// follow a link or roll back a file another writer has changed.
export class SharedProposals {
  private readonly created: string[] = [];
  private readonly written: { root: string; path: string; content: string }[] = [];

  private directory(root: string, path: string, exclusive = false) {
    const relativePath = relative(root, path);
    within(root, relativePath);
    let current = root;
    for (const part of relativePath.split(sep)) {
      current = join(current, part);
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (!info) {
        mkdirSync(current);
        this.created.push(current);
      } else if (!info.isDirectory() || (exclusive && current === path)) {
        throw new AppError(409, "SHARED_PATH", "提案目录已存在或路径不安全，请核对当前工作区");
      }
    }
  }

  async install(task: Task, draft: Proposal, signal: AbortSignal) {
    const root = task.worktree!;
    if (realpathSync(root) !== root || !/^task-[\w-]+$/.test(task.changeId!)) throw unavailable();
    const folder = join(root, "openspec", "changes", task.changeId!);
    this.directory(root, folder, true);
    for (const file of draft.files) {
      const { target } = within(folder, file.path);
      if (dirname(target) !== folder) this.directory(folder, dirname(target));
      writeFileSync(target, file.content, { flag: "wx" });
      this.written.push({ root: folder, ...file });
    }
    await openSpec(root, ["validate", task.changeId!, "--type", "change", "--strict", "--no-interactive"], signal);
    task.progress = await readProgress(task, signal);
    if (task.progress.complete) throw unavailable();
    assertProposal(task, draft, folder, true);
  }

  rollback() {
    for (const { root, path, content } of this.written.reverse()) {
      try {
        if (realpathSync(root) === root && readText(root, path).content === content) unlinkSync(join(root, path));
      } catch { /* Preserve a concurrently moved or deleted file. */ }
    }
    for (const dir of this.created.reverse()) {
      try { if (realpathSync(dir) === dir) rmdirSync(dir); } catch { /* Preserve non-empty directories. */ }
    }
  }
}

const unavailable = () => new AppError(409, "MIGRATION_UNAVAILABLE", "只能迁移尚未实施且提案完整的任务，请核对进度和工作区");

export async function migrateShared(workflow: Workflow, id: string, revision: number, goalVersion: number) {
  const { store, data } = workflow;
  const original = store.task(id);
  const signal = AbortSignal.timeout(60_000);
  const root = store.project(original.projectId).path;
  const reviewed = store.proposal(id, revision);
  if (!reviewed || original.workspaceMode === "shared" || !original.originMainSessionId ||
      !["failed", "interrupted"].includes(original.status) || original.plan || original.team ||
      original.archivePath || original.mergeSha || original.mergeIntent || original.candidateSha ||
      original.revision !== revision || (original.goalVersion ?? 1) !== goalVersion ||
      !original.worktree || !original.changeId || original.progress?.complete !== 0 ||
      original.worktree !== join(realpathSync(data), "worktrees", id) ||
      realpathSync(original.worktree) !== original.worktree || realpathSync(root) !== root ||
      !/^task-[\w-]+$/.test(original.changeId)) throw unavailable();
  const folder = join(original.worktree, "openspec", "changes", original.changeId);
  const checkOriginal = () => {
    if (workflow.isActive(id) || store.question(id) || store.project(original.projectId).path !== root ||
        JSON.stringify(store.task(id)) !== JSON.stringify(original) || realpathSync(folder) !== folder) throw unavailable();
    assertProposal(original, store.proposal(id, revision), folder, true);
  };
  checkOriginal();
  const verifySource = async () => {
    await assertPlanningFiles(original, signal);
    if (await git(original.worktree!, ["diff", "--cached", "--name-only"], signal)) throw unavailable();
  };
  await verifySource();
  const baseSha = await targetHead(store, original, signal);
  if (baseSha !== original.baseSha) throw new AppError(409, "STALE_BASE", "项目基线已变化，请重新核对提案后再实施");
  const draft = { ...reviewed, revision: revision + 1, approvedAt: undefined };
  const task: Task = {
    ...original, workspaceMode: "shared", previousWorktree: original.worktree, worktree: root,
    status: "review", revision: draft.revision, worktreeBranch: undefined, initialConfigHash: undefined,
    error: undefined, resumeAt: undefined, verificationId: undefined, mergeApproval: undefined,
    deliveryPolicy: { approval: "human", evidenceRequired: true },
  };
  const changes = new SharedProposals();
  const reservation = new WorkspaceWrites(root, store.db);
  reservation.claimProject();
  try {
    await changes.install(task, draft, signal);
    await verifySource();
    if (await targetHead(store, task, signal) !== baseSha) throw unavailable();
    assertProposal(task, draft, join(root, "openspec", "changes", task.changeId!), true);
    return store.db.transaction(() => {
      checkOriginal();
      store.saveProposal(id, draft);
      store.saveTask(task);
      return store.update(id, {}, "已迁移到共享工作区，保留原隔离目录，等待重新确认实施");
    })();
  } catch (error) {
    changes.rollback();
    throw error;
  } finally {
    reservation.release();
  }
}
