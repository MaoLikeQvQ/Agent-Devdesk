import { Badge, IconButton, Tooltip } from '@radix-ui/themes'
import { Bot, Check, CheckCheck, ClipboardList, Copy, FolderClosed, Timer } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import type { BoardTask } from '../../shared/api/types'
import { copy, displayRole, statusLabel } from '../../shared/i18n/zh-CN'
import { DesktopContextMenu, Status } from '../../shared/ui/ui'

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
  ]
  return { actions, copyId, notice }
}

export function TaskContextMenu({ task, openTask, children }: {
  task: Pick<BoardTask, 'id' | 'title'>; openTask: (id: string) => void; children: ReactElement
}) {
  const { actions, notice } = useTaskActions(task.id, openTask)
  return <>
    <DesktopContextMenu label={task.title} actions={actions}>{children}</DesktopContextMenu>
    {notice && <span role="status" className="copy-notice task-copy-feedback">{notice}</span>}
  </>
}

export function TaskCard({ task, openTask, project, awaitingAnswer }: {
  task: BoardTask; openTask: (id: string) => void; project?: string; awaitingAnswer: boolean
}) {
  const { actions, copyId, notice } = useTaskActions(task.id, openTask)
  const { activity, progress } = task
  const running = activity?.agents.filter(agent => agent.running) ?? []
  // 未完成清单不能向上取整为 100%。
  const percent = progress && progress.total > 0
    ? Math.floor(progress.complete * 100 / progress.total)
    : undefined
  const totalChecks = task.verification === 'non_application' ? 2 : 3
  const passed = activity?.passed ?? 0
  const failure = activity?.failed
  const summary = activity?.latest ?? task.goal

  const card = <article
    className="task-card"
    data-status={task.status}
    data-running={running.length > 0 || undefined}
    data-attention={awaitingAnswer || undefined}
    data-failed={failure ? 'true' : undefined}
  >
    <button
      type="button"
      className="card-open"
      aria-label={task.title + '，' + statusLabel[task.status]}
      aria-describedby={'agents-' + task.id + ' metrics-' + task.id}
      onClick={() => openTask(task.id)}
    >
      <span className="task-card-meta">
        <code className="task-card-id" title={task.id}>{shortId(task.id)}</code>
        {project && <span className="task-card-project" title={project}>
          <FolderClosed size={11} aria-hidden="true" />
          <span>{project}</span>
        </span>}
      </span>

      <span className="task-card-body">
        <strong className="task-card-title">{task.title}</strong>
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
        <span className="task-card-status">
          <Status status={task.status} />
          {awaitingAnswer && <Badge className="status status-waiting" variant="soft">{copy.waitingForAnswer}</Badge>}
        </span>

        <span className="task-metrics" id={'metrics-' + task.id}>
          <span className={'task-checks' + (failure ? ' failed' : passed === totalChecks ? ' passed' : '')}>
            <CheckCheck size={13} aria-hidden="true" />
            <span>{failure ? copy.checkFailed : passed ? copy.acceptance + ' ' + passed + '/' + totalChecks : copy.checkWaiting}</span>
          </span>
          {percent === undefined
            ? <span className="task-no-progress">{copy.noProgress}</span>
            : <span className="task-percent" title={copy.checklist + ' · ' + percent + '%'}>
              <progress aria-label={copy.checklist} max={100} value={percent} />
              <span>{percent}%</span>
            </span>}
        </span>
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
    {notice && <span role="status" className="copy-notice">{notice}</span>}
  </article>

  return <DesktopContextMenu label={task.title} actions={actions}>{card}</DesktopContextMenu>
}
