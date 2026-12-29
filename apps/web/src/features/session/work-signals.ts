import type { Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import { taskCardStatus } from '../../engine/board'
import type { BoardTask } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { taskAction } from '../runtime/task/progress'
import { t } from '../runtime/task/zh-CN'
import { boardStatus, boardStatusLabel, taskGroup } from '../task-board/task-sections'
import { workText } from './work-signals-zh-CN'

export type WorkSignal = {
  id: string
  title: string
  label: string
  kind: 'attention' | 'failed' | 'running'
  detail?: string
  answerSession?: string
  revision?: number
  tab?: 'plan' | 'execution' | 'acceptance'
}

// A stopped task remains reachable without displacing live work.
function priority(item: WorkSignal) {
  if (item.answerSession) return 0
  return item.kind === 'attention' ? 1 : item.kind === 'running' ? 2 : 3
}

function sorted(items: WorkSignal[]) {
  return items.sort((a, b) => priority(a) - priority(b))
}

export function localSignals(tasks: BoardTask[], awaiting: string[], projectId: string, sessionId: string): WorkSignal[] {
  const items: WorkSignal[] = []
  const questions = new Set(awaiting)
  for (const task of tasks) {
    if (!projectId || !sessionId || task.projectId !== projectId || task.originMainSessionId !== sessionId) continue
    const waiting = questions.has(task.id)
    const status = boardStatus(task, waiting)
    const group = taskGroup(task, waiting)
    if (group === 'done' || group === 'queued' || status === 'awaitingDependency' || status === 'awaitingIntegration') continue
    const workers = task.activity?.workers
    const progress = task.progress
    const detail = [
      progress && progress.total > 0 && `${copy.boardChecklist} ${progress.complete}/${progress.total}`,
      workers && workers.total > 0 && workText.workers(workers.completed, workers.total),
    ].filter(Boolean).join(' · ')
    items.push({ id: task.id, title: task.title, label: boardStatusLabel[status], detail,
      kind: group === 'progress' ? 'running' : group === 'blocked' ? 'attention' : 'failed',
      answerSession: status === 'awaitingAnswer' ? task.id : undefined,
      tab: status === 'ready' ? 'acceptance' : task.status === 'review' ? 'plan' : 'execution',
    })
  }
  return sorted(items)
}

export function engineSignals(snapshot: Snapshot, sessionId: string): WorkSignal[] {
  if (!snapshot.sessions.some(s => s.id === sessionId && s.target === 'main' && !s.archived)) return []
  const questions = new Map(snapshot.sessions.filter(s => s.target === 'task' && !s.archived && s.pendingQuestionId).map(s => [s.taskId, s]))
  const items: WorkSignal[] = []
  for (const task of snapshot.tasks) {
    if (task.deletedAt || task.originMainSessionId !== sessionId) continue
    const status = taskCardStatus(task)
    const lead = questions.get(task.id)
    const action = taskAction(status, lead?.pendingQuestionId)
    if (status === 'completed' || (status === 'queued' && !action)) continue
    const revision = action === 'review' ? task.deliverySummary?.revision : undefined
    items.push({ id: task.id, title: task.title, revision,
      label: action === 'answer' ? copy.waitingForAnswer : t.status[status],
      answerSession: action === 'answer' ? lead?.id : undefined,
      kind: action === 'resume' ? 'failed' : action ? 'attention' : 'running',
      detail: revision !== undefined ? workText.version(revision) : action === 'resume' ? task.pauseReason ?? undefined : task.phase,
    })
  }
  return sorted(items)
}
