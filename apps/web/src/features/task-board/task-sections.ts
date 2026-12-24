import { diagnosticText } from '../task-detail/execution-model'
import { activeStatuses, type BoardTask, type Task } from '../../shared/api/types'
import { copy, statusLabel } from '../../shared/i18n/zh-CN'

export const groupIds = ['queued', 'progress', 'blocked', 'failed', 'interrupted', 'done'] as const
export type Group = typeof groupIds[number]
export const groupTone = {
  queued: 'idle', progress: 'running', blocked: 'waiting', failed: 'risk', interrupted: 'risk', done: 'done',
}

export const boardStatusLabel = {
  ...statusLabel, retrying: copy.taskRetrying, verificationBlocked: copy.taskCheckBlocked, awaitingAnswer: copy.waitingForAnswer, awaitingDependency: copy.boardWaitingDependency,
  awaitingIntegration: copy.boardWaitingIntegration, dependencyBlocked: copy.boardDependencyBlocked,
}
export type BoardStatus = keyof typeof boardStatusLabel

// 旧版直接保存了给模型的操作指令。保留日志原文，只在界面摘要中转换。
export function taskIssue(task: Task, awaitingAnswer = false) {
  if (task.workspaceMode !== 'shared') return task.error
  if (awaitingAnswer || activeStatuses.includes(task.status)) return undefined
  const error = task.error ?? ''
  const pending = /^仍有 (\d+) 个 OpenSpec 待办/.exec(error)
  if (pending) return copy.checklistPending(task.progress?.remaining ?? Number(pending[1]))
  if (error.startsWith('TaskLead 尚未提交有效交付报告')) return copy.missingDelivery
  if (error.includes('预览进程提前退出')) return copy.previewExited
  if (/\b(?:run_check|browser_check|submit_delivery|read_scope|update_plan_progress|wait_workers|run_delivery)\b/.test(error)) {
    return task.recoveryState === 'blocked' ? copy.checkProblem : copy.taskFailure
  }
  return diagnosticText(error.split('\n')[0]).slice(0, 180)
}

// 恢复位置、清单和候选提交在任务停止后仍会保留。
export function boardStatus(task: BoardTask, awaitingAnswer = false): BoardStatus {
  if (task.workspaceMode === 'shared') {
    if (awaitingAnswer && (activeStatuses.includes(task.status) || task.status === 'failed')) return 'awaitingAnswer'
    if ((task.status === 'implementing' || task.status === 'verifying') && task.recoveryState === 'retrying') return 'retrying'
    if (task.status === 'failed' && (task.recoveryState === 'blocked' ||
        /^(仍有 \d+ 个 OpenSpec 待办|TaskLead 尚未提交有效交付报告)/.test(task.error ?? ''))) return 'verificationBlocked'
  }
  if (task.status === 'review' && task.plan?.waiting) return task.planBlockers?.length ? 'dependencyBlocked' : 'awaitingDependency'
  if (task.status === 'ready' && task.plan && !task.plan.integration) return 'awaitingIntegration'
  if (awaitingAnswer && activeStatuses.includes(task.status)) return 'awaitingAnswer'
  return task.status
}

export function taskGroup(task: Task, awaitingAnswer = false): Group {
  if (task.status === 'failed' && boardStatus(task, awaitingAnswer) !== 'failed') return 'blocked'
  if (task.status === 'delivered') return 'done'
  if (task.status === 'failed' || task.status === 'interrupted') return task.status
  if (task.status === 'draft') return 'queued'
  if (!awaitingAnswer && activeStatuses.includes(task.status)) return 'progress'
  return 'blocked'
}

export function runningAgents(task: BoardTask, group: Group) {
  return group === 'progress' ? task.activity?.agents.filter(agent => agent.running) ?? [] : []
}
