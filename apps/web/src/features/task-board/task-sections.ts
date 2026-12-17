import type { Task } from '../../shared/api/types'

export type Group = 'queued' | 'progress' | 'done'
export const groupIds: Group[] = ['queued', 'progress', 'done']

export function taskGroup(task: Task): Group {
  if (task.status === 'delivered') return 'done'
  if (task.resumeAt === 'implement' || task.resumeAt === 'verify' || task.candidateSha
    || task.status === 'implementing' || task.status === 'verifying' || task.status === 'archiving' || task.status === 'ready') return 'progress'
  return 'queued'
}
