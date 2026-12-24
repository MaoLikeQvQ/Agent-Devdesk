import { purgeSharedChanges } from "../workspace/shared-task.js";
import type { Task, TaskTrashRequest } from "@agent-devdesk/contracts";
import { activeStates, AppError } from "../domain/domain.js";
import type { Store } from "../storage/store.js";
import type { Workflow } from "./workflow.js";

// Preserve the original record IDs and order. Ordinary task/session readers
// (including restart recovery) only ever see the active record kinds.
function move(store: Store, task: Task, deletedAt: string | null) {
  const trash = deletedAt !== null;
  store.db.prepare(`UPDATE records SET kind=?, body=CASE WHEN ? IS NULL
    THEN json_remove(body, '$.deletedAt') ELSE json_set(body, '$.deletedAt', ?) END
    WHERE kind=? AND owner=? AND id=?`).run(
    trash ? "trashedTask" : "task", deletedAt, deletedAt,
    trash ? "task" : "trashedTask", task.projectId, task.id,
  );
  store.db.prepare(`UPDATE records SET kind=? WHERE kind=? AND owner=?
    AND json_extract(body, '$.target')='task' AND json_extract(body, '$.taskId')=?`).run(
    trash ? "trashedSession" : "session", trash ? "session" : "trashedSession", task.projectId, task.id,
  );
}

function purge(store: Store, task: Task) {
  const { db } = store;
  // Only task management records. Main messages, transcripts, attachments,
  // model usage and files have independent retention.
  db.prepare("DELETE FROM records WHERE kind='trashedTask' AND owner=? AND id=?").run(task.projectId, task.id);
  db.prepare("DELETE FROM records WHERE kind IN ('run','question','proposal','check') AND owner=?").run(task.id);
  db.prepare("DELETE FROM records WHERE kind='workerResult' AND owner GLOB ?").run(task.id + "/*");
  purgeSharedChanges(store, task);
  store.localCommands.purge(task.id);
  db.prepare("DELETE FROM task_events WHERE task_id=?").run(task.id);
}

// Treat deletedAt as the trash generation, even if two operations share a
// millisecond or the system clock moved backwards between restarts.
function nextDeletionTime(store: Store) {
  const result = store.db.prepare(`INSERT INTO records(kind,id,owner,body) VALUES('settings','task-trash-clock','',?)
    ON CONFLICT(kind,id) DO UPDATE SET body=max(CAST(body AS INTEGER)+1, CAST(excluded.body AS INTEGER))
    RETURNING body`).pluck().get(String(Date.now())) as string;
  return new Date(Number(result)).toISOString();
}

export function changeTaskTrash(
  workflow: Workflow, projectId: string, input: TaskTrashRequest, previewActive: (taskId: string) => boolean,
) {
  const { store } = workflow;
  const { action, targets } = input;
  if (action === "purge" && input.confirmed !== true)
    throw new AppError(400, "CONFIRMATION_REQUIRED", "永久删除后无法恢复，请明确确认");
  const ids = new Set(targets.map(t => t.id));
  if (ids.size !== targets.length) throw new AppError(400, "DUPLICATE_TASK", "任务选择重复，请刷新后重试");

  const changes = store.db.transaction(() => {
    const tasks = action === "trash" ? store.tasks(projectId) : store.trashedTasks(projectId);
    const byId = new Map(tasks.map(task => [task.id, task]));
    const selected = targets.map(({ id, goalVersion, deletedAt }) => {
      const task = byId.get(id);
      if (!task || (task.goalVersion ?? 1) !== goalVersion ||
          ("deletedAt" in task ? task.deletedAt : undefined) !== deletedAt)
        throw new AppError(409, "TASK_TRASH_CHANGED", "任务或回收状态已变化，请刷新后重新选择");
      if (action === "trash") {
        if (store.question(id))
          throw new AppError(409, "TASK_BUSY", "「" + task.title + "」正在等待答复，请先结束当前任务或咨询");
        if (activeStates.has(task.status) || workflow.isActive(id))
          throw new AppError(409, "TASK_BUSY", "「" + task.title + "」仍在执行，请先停止任务或等待执行结束");
        if (workflow.isConsulting(id))
          throw new AppError(409, "TASK_BUSY", "请先停止「" + task.title + "」中的咨询");
        if (previewActive(id))
          throw new AppError(409, "TASK_BUSY", "请先停止「" + task.title + "」的成果预览");
      }
      return task;
    });
    const plans = new Set(selected.flatMap(t => t.plan ? [t.plan.id] : []));
    if (tasks.some(t => t.plan && plans.has(t.plan.id) && !ids.has(t.id)))
      throw new AppError(409, "INCOMPLETE_PLAN", "同一方案的任务需要一起处理，请重新核对选择");

    const stamp = action === "trash" ? nextDeletionTime(store) : null;
    return selected.map(task => {
      if (action === "purge") {
        // Allocate a sequence number for open windows, but keep no task log after purge.
        const event = store.insertEvent(task.id, "task.purged", "任务记录已永久删除");
        purge(store, task);
        return { task, event };
      }
      move(store, task, stamp);
      const event = stamp ? store.insertEvent(task.id, "task.trashed", "任务已移入回收站")
        : store.insertEvent(task.id, "task.restored", "任务已恢复");
      return { task, event };
    });
  }).immediate();
  for (const { task, event } of changes) {
    if (action === "trash") workflow.releaseLead(task);
    store.emit(event);
  }
  return { ok: true };
}
