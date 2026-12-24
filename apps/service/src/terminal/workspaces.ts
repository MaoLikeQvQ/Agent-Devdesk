import { realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { TerminalScope, TerminalTarget } from "@agent-devdesk/contracts";
import { AppError } from "../domain/domain.js";
import { taskBranch } from "../engine/engineering.js";
import type { ProjectRuntimeManager } from "../engine/project-runtime.js";
import { repositoryGit, verifyProjectRepository } from "../engine/repository.js";
import type { Workflow } from "../workflow/workflow.js";

type Target = TerminalTarget & { branch?: string };
const stale = () => new AppError(409, "TERMINAL_WORKSPACE_CHANGED", "会话、项目或任务工作区已变化，请重新选择终端目录");

function directory(path: string) {
  if (realpathSync.native(path) !== path) throw stale();
  const stat = statSync(path, { bigint: true });
  if (!stat.isDirectory()) throw stale();
  return stat.dev + "/" + stat.ino;
}

function visible({ taskId, revision, title, cwd }: Target): TerminalTarget {
  return { taskId, revision, title, cwd };
}

/** A runtime lease participates in the normal stop/confirmation path. */
export function terminalWorkspace(workflow: Workflow, projects: ProjectRuntimeManager, scope: TerminalScope, running: boolean) {
  const { projectId, sessionId, runtimeId } = scope;
  const { store } = workflow;
  const lease = runtimeId ? projects.acquire(projectId, running) : undefined;
  try {
    const runtime = lease?.runtime;
    const root = runtime ? runtime.config.project : store.project(projectId).path;
    const rootBinding = directory(root);
    const project = { taskId: null, revision: 0, title: basename(root) || root, cwd: root };
    const data = realpathSync.native(runtime?.config.dataDir ?? workflow.data);

    function checkSession() {
      if (lease) {
        const session = lease.runtime.store.session(sessionId);
        if (lease.runtimeId !== runtimeId || session.target !== "main" || session.archived) throw stale();
      } else {
        const session = store.session(sessionId);
        if (session.projectId !== projectId || session.target !== "main" || session.archived ||
          store.project(projectId).path !== root || projects.owns(root)) throw stale();
      }
      if (directory(root) !== rootBinding) throw stale();
    }

    function tasks(): Target[] {
      if (runtime) return runtime.store.listTasks().flatMap(task =>
        task.worktree && !task.deletedAt ? [{
          taskId: task.id, revision: task.goalRevision, title: task.title, cwd: task.worktree, branch: taskBranch(task.id),
        }] : []);
      return store.tasks(projectId).flatMap(task => task.workspaceMode !== "shared" && task.worktree ? [{
        taskId: task.id, revision: task.goalVersion ?? 1, title: task.title, cwd: task.worktree,
        branch: task.worktreeBranch ?? "agent-devdesk/" + task.id,
      }] : []);
    }

    function managed(task: Target) {
      const { taskId, cwd, revision } = task;
      if (!taskId || !/^[a-zA-Z0-9_-]+$/.test(taskId)) return false;
      const previous = join(data, "worktrees", taskId);
      return runtime
        ? cwd === join(root, ".agent-devdesk", "worktrees", taskId) || cwd === previous
        : cwd === previous || cwd === previous + "-v" + revision;
    }

    function checkTask(task: Target) {
      if (!task.taskId) return;
      if (runtime) {
        const current = runtime.store.task(task.taskId);
        if (current.deletedAt || current.goalRevision !== task.revision || current.worktree !== task.cwd) throw stale();
      } else {
        const current = store.task(task.taskId);
        if (current.workspaceMode === "shared" || current.projectId !== projectId || (current.goalVersion ?? 1) !== task.revision || current.worktree !== task.cwd ||
          (current.worktreeBranch ?? "agent-devdesk/" + current.id) !== task.branch) throw stale();
      }
    }

    checkSession();
    return {
      list: () => [project, ...tasks().filter(task => {
        try { return managed(task) && !!directory(task.cwd); } catch { return false; }
      }).map(visible)],
      onStop: lease?.onStop,
      release: () => lease?.release(),
      async resolve(taskId: string | null, revision: number, signal: AbortSignal) {
        const target = taskId === null ? project : tasks().find(item => item.taskId === taskId);
        if (!target || target.revision !== revision || (target.taskId && !managed(target))) throw stale();
        const binding = directory(target.cwd);
        if (runtime || target.taskId) {
          const repo = await verifyProjectRepository(root, repositoryGit, signal);
          const common = realpathSync.native(await repo.git(["rev-parse", "--path-format=absolute", "--git-common-dir"]));
          if (repo.root !== root || (runtime && common !== projects.registry.get(projectId).commonDir)) throw stale();
          if (target.taskId) {
            const ref = "refs/heads/" + target.branch;
            const registered = (await repo.git(["worktree", "list", "--porcelain", "-z"])).split("\0\0")
              .map(row => row.split("\0")).some(row => row[0] === "worktree " + target.cwd && row.includes("branch " + ref));
            if (!registered) throw stale();
            const taskRepo = await verifyProjectRepository(target.cwd, repositoryGit, signal);
            if (taskRepo.root !== target.cwd ||
                realpathSync.native(await taskRepo.git(["rev-parse", "--path-format=absolute", "--git-common-dir"])) !== common ||
                await taskRepo.git(["symbolic-ref", "HEAD"]) !== ref) throw stale();
          }
        }
        signal.throwIfAborted();
        const check = () => {
          checkSession();
          checkTask(target);
          if (directory(target.cwd) !== binding) throw stale();
        };
        check();
        return { target: visible(target), check };
      },
    };
  } catch (error) {
    lease?.release();
    throw error;
  }
}
