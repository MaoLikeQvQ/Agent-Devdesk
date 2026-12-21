import type { Task, TaskTrashRequest, TrashedTask } from '@agent-devdesk/contracts'

export type TrashSelection =
  | { action: 'trash'; tasks: Task[] }
  | { action: 'restore' | 'purge'; tasks: TrashedTask[] }

export function taskTrashGroups<T extends Task>(tasks: T[]) {
  const groups = new Map<string, T[]>()
  for (const task of tasks) {
    const key = JSON.stringify([task.projectId, task.plan ? 'plan' : 'task', task.plan?.id ?? task.id])
    const group = groups.get(key)
    if (group) group.push(task)
    else groups.set(key, [task])
  }
  return Array.from(groups.values())
}

export function taskTrashRequest(selection: TrashSelection): TaskTrashRequest {
  if (selection.action === 'trash') return {
    action: 'trash',
    targets: selection.tasks.map(({ id, goalVersion = 1 }) => ({ id, goalVersion })),
  }
  return {
    action: selection.action,
    targets: selection.tasks.map(({ id, goalVersion = 1, deletedAt }) => ({ id, goalVersion, deletedAt })),
    ...(selection.action === 'purge' && { confirmed: true }),
  }
}
