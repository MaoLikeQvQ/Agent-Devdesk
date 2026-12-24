import { Badge, IconButton, Tooltip } from '@radix-ui/themes'
import { Bot, Check, CheckCheck, CircleAlert, ClipboardList, Copy, FolderClosed, Timer, Trash2 } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import type { BoardTask } from '../../shared/api/types'
import { copy, displayRole } from '../../shared/i18n/zh-CN'
import { DesktopContextMenu, Status } from '../../shared/ui/ui'
import { useUi } from '../workbench/workbench-state'
import { boardStatus, boardStatusLabel, runningAgents, taskGroup, taskIssue } from './task-sections'

export const shortId = (id: string) => 'T-' + id.slice(0, 8)

function Elapsed({ start }: { start: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.floor((now - Date.parse(start)) / 1000))
  const time = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
  return <time className="agent-timer"><Timer size={12} aria-hidden="true" />{time.map(part => String(part).padStart(2, '0')).join(':')}</time>
}

function useTaskActions(id: string, openTask: (id: string) => void) {
  const [notice, setNotice] = useState('')
  useEffect(() => {
    if (!notice) return
    const timeout = setTimeout(() => setNotice(''), 1800)
    return () => clearTimeout(timeout)
  }, [notice])
  const copyId = async () => {
    try { await navigator.clipboard.writeText(id); setNotice(copy.copied) }
    catch { setNotice(copy.copyFailed) }
  }
  const actions = [
    { label: copy.showTaskDetails, icon: <ClipboardList size={15} />, onSelect: () => openTask(id) },
    { label: copy.copyTaskId, icon: <Copy size={15} />, onSelect: copyId },
    { label: copy.taskTrashAction.trash, icon: <Trash2 size={15} />, onSelect: () => useUi.setState({ trashTaskId: id }) },
  ]
  return { actions, copyId, notice }
}

export function TrashTaskButton({ id, disabled, className }: { id: string; disabled?: boolean; className?: string }) {
  return <Tooltip content={copy.taskTrashAction.trash}>
    <IconButton type="button" size="1" variant="ghost" color="gray" className={className}
      aria-label={copy.taskTrashAction.trash} disabled={disabled} onClick={() => useUi.setState({ trashTaskId: id })}>
      <Trash2 size={14} />
    </IconButton>
  </Tooltip>
}

export function TaskContextMenu({ task, openTask, children }: {
  task: Pick<BoardTask, 'id' | 'title'>; openTask: (id: string) => void; children: ReactElement
}) {
  const { actions, notice } = useTaskActions(task.id, openTask)
  return <>
    <DesktopContextMenu web label={task.title} actions={actions}>{children}</DesktopContextMenu>
    {notice && <span role="status" className="copy-notice task-copy-feedback">{notice}</span>}
  </>
}

export function BoardStatusBadge({ task, awaitingAnswer }: { task: BoardTask; awaitingAnswer?: boolean }) {
  const status = boardStatus(task, awaitingAnswer)
  if (status === task.status) return <Status status={task.status} />
  return <Badge className={'status ' + (status === 'retrying' ? 'status-running' : 'status-waiting')} variant="soft">
    <span aria-hidden="true" />{boardStatusLabel[status]}
  </Badge>
}

export function TaskPlan({ plan, planBlockers }: Pick<BoardTask, 'plan' | 'planBlockers'>) {
  if (!plan) return null
  const first = planBlockers?.[0]
  return <span className="board-task-plan">
    <span>{copy.boardPlan} · {plan.title} / {plan.key}{plan.integration && ' · ' + copy.boardIntegration}</span>
    {first && planBlockers ? <span className="board-plan-blocker">
      {boardStatusLabel[first.reason]} · {first.title}
      {planBlockers.length > 1 && ' · ' + copy.morePlanBlockers(planBlockers.length - 1)}
    </span> : !!plan.dependsOn.length && <span>{copy.workerDepends} {plan.dependsOn.join('、')}</span>}
  </span>
}

export function TaskMetrics({ task, id }: { task: BoardTask; id?: string }) {
  const { activity, progress } = task
  const workers = activity?.workers
  const totalChecks = task.verification === 'non_application' ? 2 : 3
  const passed = activity?.passed ?? 0
  const failure = activity?.failed
  return <span id={id} className="task-metrics">
    {workers && workers.total > 0 && <span className="task-worker-metrics">
      <span>{copy.boardWorkers} {workers.completed}/{workers.total}</span>
      {(['running', 'blocked', 'failed', 'cancelled'] as const).map(state => workers[state] > 0 &&
        <span key={state} data-state={state}>{copy.workerStates[state]} {workers[state]}</span>)}
    </span>}
    {progress && progress.total > 0
      ? <span className="task-percent">
          <span>{copy.boardChecklist} {progress.complete}/{progress.total}</span>
          <progress aria-label={copy.checklist} max={progress.total} value={progress.complete} />
        </span>
      : <span className="task-no-progress">{copy.noProgress}</span>}
    <span className={'task-checks' + (failure ? ' failed' : passed === totalChecks ? ' passed' : '')}>
      {failure && <CircleAlert size={13} aria-hidden="true" />}
      {!failure && passed === totalChecks && <CheckCheck size={13} aria-hidden="true" />}
      <span>{failure ? copy.boardCheckFailed : passed ? copy.acceptance + ' ' + passed + '/' + totalChecks : copy.boardUnchecked}</span>
    </span>
  </span>
}

export function TaskCard({ task, openTask, project, awaitingAnswer }: {
  task: BoardTask; openTask: (id: string) => void; project?: string; awaitingAnswer: boolean
}) {
  const { actions, copyId, notice } = useTaskActions(task.id, openTask)
  const group = taskGroup(task, awaitingAnswer)
  const running = runningAgents(task, group)
  const summary = (task.workspaceMode === 'shared' && task.status === 'failed' && taskIssue(task, awaitingAnswer)) ||
    task.activity?.latest || task.goal

  const card = <article
    className="task-card"
    data-status={task.status}
    data-running={running.length > 0 || undefined}
    data-attention={group === 'blocked' || undefined}
    data-failed={group === 'failed' || task.activity?.failed || undefined}
  >
    <button
      type="button"
      className="card-open"
      aria-label={task.title + '，' + boardStatusLabel[boardStatus(task, awaitingAnswer)]}
      aria-describedby={'body-' + task.id + ' agents-' + task.id + ' metrics-' + task.id}
      onClick={() => openTask(task.id)}
    >
      <span className="task-card-meta">
        <code className="task-card-id" title={task.id}>{shortId(task.id)}</code>
        {project && <span className="task-card-project" title={project}>
          <FolderClosed size={11} aria-hidden="true" />
          <span>{project}</span>
        </span>}
      </span>

      <strong className="task-card-title">{task.title}</strong>
      <span id={'body-' + task.id} className="task-card-body">
        <TaskPlan plan={task.plan} planBlockers={task.planBlockers} />
        {summary && <span className="task-goal" title={summary}>{summary}</span>}
      </span>

      <span id={'agents-' + task.id} className="task-agents">
        {running.map(agent => <span className="agent-line" key={agent.runId ?? agent.role}>
          <span className="agent-pulse" aria-hidden="true" />
          <span className={'agent-mark ' + agent.role}><Bot size={13} aria-hidden="true" /></span>
          <b title={copy.runningAgent + ' · ' + displayRole(agent.role)}>{agent.name || displayRole(agent.role)}</b>
          <Elapsed start={agent.startedAt} />
        </span>)}
      </span>

      <span className="task-card-footer">
        <span className="task-card-status"><BoardStatusBadge task={task} awaitingAnswer={awaitingAnswer} /></span>
        <TaskMetrics id={'metrics-' + task.id} task={task} />
      </span>
    </button>

    <Tooltip content={notice || copy.copyTaskId}>
      <IconButton
        className="copy-task"
        size="1"
        variant="ghost"
        color="gray"
        aria-label={copy.copyTaskId}
        onClick={() => void copyId()}
      >
        {notice === copy.copied ? <Check size={13} /> : <Copy size={13} />}
      </IconButton>
    </Tooltip>
    <TrashTaskButton id={task.id} className="trash-task" />
    {notice && <span role="status" className="copy-notice">{notice}</span>}
  </article>

  return <DesktopContextMenu web label={task.title} actions={actions}>{card}</DesktopContextMenu>
}
