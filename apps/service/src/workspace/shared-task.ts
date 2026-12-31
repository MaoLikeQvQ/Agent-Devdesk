import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import type { FileChange, Task } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import { checkTaskBranch } from "../workflow/delivery.js";
import { digest } from "./files.js";
import { patches, SessionFiles } from "./session-files.js";
import { checkout, WorkspaceWrites } from "./shared-workspace.js";

export type SharedTask = { store: Store; task: Task; data: string };
type Snapshot = { path: string; before: string | null; after: string };
type Entry = { path: string; added: number; deleted: number; created: number; run: string; updated: number };
const session = (task: Task) => "task/" + task.id + "/" + (task.goalVersion ?? 1);
const version = (entry: Entry) => digest(entry.run + "/" + entry.updated);
const stale = () => new AppError(409, "SHARED_TASK_CHANGED", "任务、文件或项目分支已变化，请刷新后重新核对");
const missing = () => new AppError(404, "NO_TASK_CHANGE", "找不到本任务的文件变更");

function hasHistory(store: Store) {
  return store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_file_changes'").get();
}

export function purgeSharedChanges(store: Store, task: Task) {
  if (task.workspaceMode === "shared" && hasHistory(store))
    store.db.prepare("DELETE FROM session_file_changes WHERE session GLOB ?").run("task/" + task.id + "/*");
}

function entries(store: Store, task: Task, path?: string) {
  if (!task.worktree || !hasHistory(store)) return [];
  return store.db.prepare(`SELECT path, added, deleted, before IS NULL AS created, run, updated
    FROM session_file_changes WHERE root=? AND session=? AND undone=0 AND (? IS NULL OR path=?) ORDER BY rowid`)
    .all(task.worktree, session(task), path ?? null, path ?? null) as Entry[];
}

// Use only the task's own snapshots. Git status and the current contents can
// include unrelated work, even on a file the task has edited.
function proposal(store: Store, task: Task): Snapshot[] {
  if (!task.changeId || !task.planHash) return [];
  const files = store.proposal(task.id, task.revision)?.files ?? [];
  return files.map(file => ({ path: "openspec/changes/" + task.changeId + "/" + file.path, before: null, after: file.content }));
}

export function sharedChanges(store: Store, task: Task): FileChange[] {
  return [
    ...entries(store, task).map(row => ({
      path: row.path, added: row.added, deleted: row.deleted, ...(row.created ? { untracked: true } : {}),
      undoVersion: version(row),
    })),
    ...proposal(store, task).map(({ path }) => ({ path, untracked: true })),
  ];
}

function snapshots(store: Store, task: Task, path?: string) {
  const rows = task.worktree && hasHistory(store) ? store.db.prepare(`SELECT path,before,after
    FROM session_file_changes WHERE root=? AND session=? AND undone=0 AND (? IS NULL OR path=?) ORDER BY rowid`)
    .all(task.worktree, session(task), path ?? null, path ?? null) as Snapshot[] : [];
  rows.push(...proposal(store, task).filter(row => path === undefined || row.path === path));
  if (path !== undefined && !rows.length) throw missing();
  return rows;
}

export function sharedFile(store: Store, task: Task, path: string) {
  const content = snapshots(store, task, path)[0].after;
  return { content, version: digest(content) };
}

export function sharedDiff(store: Store, task: Task, path?: string) {
  const rows = snapshots(store, task, path);
  return rows.length ? patches(rows) : { diff: "" };
}

function checkWorkspace({ store, task }: SharedTask, root: string) {
  const current = store.task(task.id);
  if (current.workspaceMode !== "shared" || current.projectId !== task.projectId || current.worktree !== root ||
    current.revision !== task.revision || current.goalVersion !== task.goalVersion || current.baseSha !== task.baseSha ||
    root !== store.project(task.projectId).path || realpathSync(root) !== root ||
    !task.targetBranch || current.targetBranch !== task.targetBranch || checkout(root).branch !== task.targetBranch)
    throw stale();
  return current;
}

export function sharedWriter(context: SharedTask, root: string, signal: AbortSignal, assertWritable?: (path: string, directory?: boolean) => void) {
  const { store, task, data } = context;
  const files = new SessionFiles(store.db, [data]);
  const observed = new Map<string, string>();
  const check = () => {
    signal.throwIfAborted();
    if (checkWorkspace(context, root).status !== "implementing") throw stale();
  };
  return {
    observed(file: string, bytes: Buffer) { observed.set(file, digest(bytes)); },
    async mkdir(dir: string) {
      if (root === dir) return;
      check();
      await checkTaskBranch(task, signal);
      check();
      const path = relative(root, dir).split(sep).join("/");
      assertWritable?.(path, true);
      files.mkdir(root, path);
    },
    async write(file: string, after: string) {
      check();
      await checkTaskBranch(task, signal);
      check();
      const path = relative(root, file).split(sep).join("/");
      // Delegation may have changed while awaiting the branch check.
      assertWritable?.(path);
      const before = files.current(root, path);
      if (observed.get(file) !== (before === null ? undefined : digest(before)))
        throw new AppError(409, "SHARED_FILE_CHANGED", "请先读取文件的最新内容，再提交修改");
      const run = entries(store, task, path)[0]?.run ?? randomUUID();
      await files.apply(root, session(task), run, { path, before, after }, signal);
      observed.set(file, digest(after));
    },
  };
}

export async function undoShared(context: SharedTask, path: string, undoVersion: string) {
  const { store, task, data } = context;
  const root = task.worktree;
  if (!root || !["failed", "interrupted"].includes(task.status) || task.archivePath || task.mergeSha) throw stale();
  checkWorkspace(context, root);
  const row = entries(store, task, path)[0];
  if (!row || version(row) !== undoVersion) throw stale();
  const writes = new WorkspaceWrites(root, store.db);
  writes.claim([path]);
  try {
    await checkTaskBranch(task, AbortSignal.timeout(10_000));
    const current = checkWorkspace(context, root);
    if (current.updatedAt !== task.updatedAt || current.status !== task.status || store.question(task.id)) throw stale();
    new SessionFiles(store.db, [data]).undoNow(root, session(task), row.run, path);
    return store.update(task.id, {
      candidateSha: undefined, verificationId: undefined, completedTasksHash: undefined, mergeIntent: undefined,
      mergeApproval: undefined, status: "failed", resumeAt: "implement", error: "已撤回文件修改，请核对任务清单后继续实施并重新验收",
    }, "已撤回本任务对 " + path + " 的修改");
  } finally { writes.release(); }
}
