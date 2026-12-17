import { AppError } from '../domain/domain.js'
import type { Workflow } from './workflow.js'

type Feedback = {
  source: 'workbench' | 'task_chat'
  feedback: string
  goalVersion: number
  revision: number
  candidateSha: string
  verificationId: string
}

export function requestDeliveryChanges(workflow: Workflow, id: string, input: Feedback) {
  const { store } = workflow
  const { feedback, ...version } = input
  const event = store.db.transaction(() => {
    const task = store.task(id)
    if (task.status !== 'ready' || task.mergeSha || task.mergeIntent || task.deliveryPolicy?.approval === 'auto') {
      throw new AppError(409, 'NOT_REVIEWABLE', '只能对等待人工验收且尚未合入的候选要求修改')
    }
    if ((task.goalVersion ?? 1) !== input.goalVersion || task.revision !== input.revision ||
        task.candidateSha !== input.candidateSha || task.verificationId !== input.verificationId) {
      throw new AppError(409, 'STALE_FEEDBACK', '目标、提案或验收批次已变化，请核对最新候选')
    }
    if (workflow.isActive(id) || workflow.isConsulting(id) || store.question(id)) {
      throw new AppError(409, 'REVIEW_BUSY', '请等待当前运行或咨询结束后再要求修改')
    }
    const message = store.message(id, 'user', feedback)
    const log = store.insertEvent(id, 'delivery.changes_requested', '已要求 TaskLead 修改并重新验收', {
      ...version, messageId: message.id,
    })
    // Scheduling is synchronous. Roll back the feedback if repair cannot start.
    workflow.action(id, 'repair', task.revision, task.candidateSha)
    store.update(id, { status: 'implementing', resumeAt: 'implement', verificationId: undefined })
    return log
  })()
  store.emit(event)
  return store.task(id)
}
