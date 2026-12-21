import { activeStatuses, type BoardTask, type Task } from '../../shared/api/types'
import { copy, statusLabel } from '../../shared/i18n/zh-CN'

export const groupIds = ['queued', 'progress', 'blocked', 'failed', 'interrupted', 'done'] as const
export type Group = typeof groupIds[number]
export const groupTone = {
  queued: 'idle', progress: 'running', blocked: 'waiting', failed: 'risk', interrupted: 'risk', done: 'done',
}

export const boardStatusLabel = {
  ...statusLabel, awaitingAnswer: copy.waitingForAnswer, awaitingDependency: copy.boardWaitingDependency,
  awaitingIntegration: copy.boardWaitingIntegration, dependencyBlocked: copy.boardDependencyBlocked,
}
export type BoardStatus = keyof typeof boardStatusLabel

// 恢复位置、清单和候选提交在任务停止后仍会保留。
export function boardStatus(task: BoardTask, awaitingAnswer = false): BoardStatus {
  if (task.status === 'review' && task.plan?.waiting) return task.planBlockers?.length ? 'dependencyBlocked' : 'awaitingDependency'
  if (task.status === 'ready' && task.plan && !task.plan.integration) return 'awaitingIntegration'
  if (awaitingAnswer && activeStatuses.includes(task.status)) return 'awaitingAnswer'
  return task.status
}

export function taskGroup(task: Task, awaitingAnswer = false): Group {
  if (task.status === 'delivered') return 'done'
  if (task.status === 'failed' || task.status === 'interrupted') return task.status
  if (task.status === 'draft') return 'queued'
  if (!awaitingAnswer && activeStatuses.includes(task.status)) return 'progress'
  return 'blocked'
}

export function runningAgents(task: BoardTask, group: Group) {
  return group === 'progress' ? task.activity?.agents.filter(agent => agent.running) ?? [] : []
}
