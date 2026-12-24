import { Button } from '@radix-ui/themes'
import { ArrowUpRight, Bot, ChevronRight, GitMerge } from 'lucide-react'
import type { BoardTask, MainDetail } from '../../shared/api/types'
import { copy, displayRole } from '../../shared/i18n/zh-CN'
import { PreviewControls } from '../previews/PreviewControls'
import { BoardStatusBadge, TaskMetrics } from '../task-board/task-card'
import { runningAgents, taskGroup, taskIssue } from '../task-board/task-sections'
import type { TaskTab } from '../workbench/workbench-state'
import { TaskChanges } from './task-changes'
import { progressCopy } from './plan-progress-zh-CN'
import './plan-progress.css'

type Props = {
  tasks: BoardTask[]
  notices?: MainDetail['messages']
  awaiting: string[]
  openTask: (id: string, tab?: TaskTab) => void
  openLead: (id: string) => void
}

function ProgressRow({ task, waiting, openTask, openLead }: Pick<Props, 'openTask' | 'openLead'> & {
  task: BoardTask; waiting: boolean
}) {
  const agents = runningAgents(task, taskGroup(task, waiting))
  const names = agents.map(agent => agent.name || displayRole(agent.role)).join('、')
  const title = task.plan?.integration ? copy.boardIntegration : task.title
  const hasMetrics = task.progress?.total || task.activity?.workers || task.activity?.passed || task.activity?.failed
  const issue = taskIssue(task, waiting)
  const reviewing = task.status === 'ready' && (!task.plan || task.plan.integration)
  return <div role="group" aria-label={title} className="plan-progress-row">
    <div className="plan-progress-line">
      <Button variant="ghost" size="1" type="button" className="plan-progress-title"
        title={task.title} aria-label={progressCopy.execution(title)} onClick={() => openTask(task.id, 'execution')}>
        <span>{title}</span><ArrowUpRight size={14} aria-hidden="true" />
      </Button>
      <BoardStatusBadge task={task} awaitingAnswer={waiting} />
    </div>
    {names && <div className="plan-progress-agents">
      <Bot size={14} aria-hidden="true" /><span title={names}>{names}</span>
    </div>}
    <TaskChanges task={task} />
    {issue && <p className="plan-progress-error" title={issue}>{issue}</p>}
    {reviewing && task.workspaceMode !== 'shared' && task.deliveryPolicy && <div className="plan-progress-merge">
      {copy.approvalMode[task.deliveryPolicy.approval]}
      {task.targetBranch && <code>{task.targetBranch}</code>}
    </div>}
    {task.mergeSha && <div className="plan-progress-merge">
      <GitMerge size={14} aria-hidden="true" />{progressCopy.merged}
      <code title={task.mergeSha}>{task.mergeSha.slice(0, 8)}</code>
      {task.status === 'verifying' && <span>{progressCopy.checking}</span>}
      {(task.status === 'failed' || task.status === 'interrupted') && <span>{progressCopy.pending}</span>}
    </div>}
    <div className="plan-progress-line">
      {hasMetrics && <TaskMetrics task={task} />}
      <div className="plan-progress-actions">
        <PreviewControls task={task} projectId={task.projectId} />
        <Button type="button" size="1" color="gray" variant={waiting ? 'soft' : 'ghost'}
          onClick={() => openLead(task.id)}>{waiting ? copy.answerTask : copy.openTaskSession}</Button>
        <Button type="button" size="1" color="gray" variant={reviewing ? 'soft' : 'ghost'}
          onClick={() => openTask(task.id, 'acceptance')}>{copy.checkedAt}</Button>
      </div>
    </div>
  </div>
}

export function PlanProgressCard({ tasks, notices, awaiting, openTask, openLead }: Props) {
  if (!tasks.length) return null
  const plan = tasks[0].plan
  const integration = tasks.find(task => task.plan?.integration)
  const members = tasks.filter(task => task !== integration)
  const rest = members.slice(3)
  const attention = rest.filter(task => awaiting.includes(task.id) ||
    task.status === 'failed' || task.status === 'interrupted' || task.error).length
  const row = (task: BoardTask) => <ProgressRow key={task.id} task={task} waiting={awaiting.includes(task.id)}
    openTask={openTask} openLead={openLead} />
  return <section className="proposal-card plan-progress" aria-label={copy.boardProgress}>
    {plan && <div className="plan-progress-line"><strong>{plan.title}</strong><small>{copy.taskTotal(tasks.length)}</small></div>}
    {members.slice(0, 3).map(row)}
    {!!rest.length && <details className="plan-progress-rest">
      <summary>
        <ChevronRight size={14} aria-hidden="true" />{progressCopy.otherTasks(rest.length)}
        {!!attention && <span>{progressCopy.needsAttention(attention)}</span>}
      </summary>
      {rest.map(row)}
    </details>}
    {integration && row(integration)}
    {notices && <details className="plan-progress-rest plan-notices">
      <summary><ChevronRight size={14} aria-hidden="true" />{progressCopy.history(notices.length)}</summary>
      {notices.map(item => <Button key={item.id} type="button" variant="ghost" size="1" className="task-link"
        onClick={() => openTask(item.taskId!)}>{item.text || copy.taskSections}<ArrowUpRight size={13} /></Button>)}
    </details>}
  </section>
}
