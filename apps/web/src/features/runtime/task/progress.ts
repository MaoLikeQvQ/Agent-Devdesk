import type { ChatSession, Task, Todo } from '@agent-devdesk/contracts/engine/contracts.js'

export function taskAction(status: Task['status'], questionId?: ChatSession['pendingQuestionId']) {
  if (status === 'completed' || status === 'pausing') return null
  if (questionId) return 'answer'
  if (status === 'paused' || status === 'failed') return 'resume'
  if (status === 'pending_review') return 'review'
  return null
}

export function checklistProgress(items: readonly Pick<Todo, 'done'>[]) {
  if (!items.length) return null
  const done = items.filter(item => item.done).length
  return { done, total: items.length }
}
