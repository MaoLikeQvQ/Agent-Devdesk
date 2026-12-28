import { useEffect, useMemo, useState } from 'react'
import { Button, Progress } from '@radix-ui/themes'
import { checklistProgress, taskAction } from './progress'
import { progressText } from './progress-zh-CN'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Snapshot, Task } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../../engine'
import { Events, Lines, Pending, useRead, type Context } from './shared'
import { TaskPrototypes } from '../prototype'
import { TaskTime } from '../board/elapsed'
import { TaskMemory } from './memory-records'
import { WorkReview } from '../../task-detail/work-review'
import { EventLog } from './event-log'
import { Team, Skills } from './team'
import { Delivery } from './delivery'
import { copy } from '../../../shared/i18n/zh-CN'
import { t } from './zh-CN'
import './task.css'

type Props = {
  project: EngineProject
  snapshot: Snapshot
  taskId: string
  revision?: number
  refresh: () => void
  onSession: (id: string) => void
  onDelete?: () => void
}

export function RuntimeTask(props: Props) {
  const task = props.snapshot.tasks.find((item) => item.id === props.taskId)
  return task ? (
    <Panel key={JSON.stringify([props.project.id, props.project.runtimeId, task.id, props.revision])} {...props} task={task} />
  ) : (
    <p>{t.missing}</p>
  )
}

function Panel({ project, snapshot, task, refresh, onSession, onDelete, revision }: Props & { task: Task }) {
  const [tab, setTab] = useState<keyof typeof t.tabs>(
    revision !== undefined || task.status === 'pending_review' || task.status === 'completed' ? 'delivery' : 'plan',
  )
  const [deliveryOpened, setDeliveryOpened] = useState(tab === 'delivery')
  const client = useQueryClient()
  const keyParts = useMemo(
    () => ['runtime-task', project.id, project.runtimeId, task.id],
    [project.id, project.runtimeId, task.id],
  )
  useEffect(() => {
    // Keep the last event when it arrives during an older in-flight read.
    void client.invalidateQueries({ queryKey: keyParts }, { cancelRefetch: false })
    const timer = window.setTimeout(() => {
      void client.invalidateQueries({ queryKey: keyParts })
    }, 600)
    return () => window.clearTimeout(timer)
  }, [client, keyParts, snapshot.lastSeq])
  function reload() {
    void client.invalidateQueries({ queryKey: keyParts })
    refresh()
  }
  const api = project.task(task.id)
  const ctx = { api, keyParts, reload, project, taskId: task.id }
  const action = useMutation({ mutationFn: (kind: 'pause' | 'resume') => api[kind](), onSettled: reload })
  const session = snapshot.sessions.find((s) => s.target === 'task' && s.taskId === task.id)
  const resume = task.status === 'paused' || task.status === 'failed'
  const next = taskAction(task.status, session?.pendingQuestionId)
  const status = t.status[task.status]
  const phase = task.phase.trim()
  return (
    <div className="runtime-task">
      <header>
        <small>
          {task.id} · {t.goal} {task.goalRevision} · {t.elapsed} <TaskTime project={project} elapsed={task.elapsed} />
        </small>
        <h3>{task.title}</h3>
        <div role="status" className="runtime-task-status">
          <strong>{status}</strong>
          {phase && phase !== status && phase !== task.pauseReason && <span>{task.phase}</span>}
          {next === 'review' && tab !== 'delivery' && <span>{progressText.review}</span>}
        </div>
        {task.pauseReason && task.pauseReason !== status && <p>{task.pauseReason}</p>}
        <div className="runtime-task-row">
          {session && <Button variant={next === 'answer' ? 'solid' : 'soft'} onClick={() => onSession(session.id)}>
            {next === 'answer' ? progressText.answer : t.lead}
          </Button>}
          {snapshot.sessions.some((s) => s.id === task.originMainSessionId) && (
            <Button variant="soft" onClick={() => onSession(task.originMainSessionId)}>
              {t.main}
            </Button>
          )}
          {task.status !== 'completed' && task.status !== 'pausing' && (
            <Button
              variant={next === 'resume' ? 'solid' : 'soft'}
              disabled={action.isPending}
              onClick={() => action.mutate(resume ? 'resume' : 'pause')}
            >
              {resume ? t.resume : t.pause}
            </Button>
          )}
          <Button variant="soft" onClick={reload}>
            {t.refresh}
          </Button>
          <WorkReview key={[project.id, task.id, task.goalRevision, task.status].join('/')} projectId={project.id} review={project.knowledge.review}
            taskId={task.id} goalRevision={task.goalRevision} finished={task.status === 'completed' || task.status === 'failed'} />
          {onDelete && <Button variant="soft" color="red" disabled={action.isPending} onClick={onDelete}>{t.delete}</Button>}
        </div>
        {action.error && <p role="alert">{action.error.message}</p>}
      </header>
      {resume && <Recovery ctx={ctx} task={task} openDelivery={() => { setTab('delivery'); setDeliveryOpened(true) }} />}
      <div className="runtime-task-row">
        {(Object.keys(t.tabs) as (keyof typeof t.tabs)[]).map((name) => (
          <Button
            key={name}
            size="1"
            aria-pressed={tab === name}
            variant={tab === name ? 'solid' : 'soft'}
            onClick={() => {
              setTab(name)
              if (name === 'delivery') setDeliveryOpened(true)
            }}
          >
            {t.tabs[name]}
          </Button>
        ))}
      </div>
      {tab === 'plan' && <Plan ctx={ctx} task={task} />}
      {tab === 'team' && <Team ctx={ctx} />}
      {tab === 'events' && <EventLog ctx={ctx} />}
      {tab === 'memory' && <TaskMemory ctx={ctx} />}
      {tab === 'skills' && <Skills ctx={ctx} />}
      <div hidden={tab !== 'delivery'}>{deliveryOpened && <Delivery ctx={ctx} task={task} initialRevision={revision} />}</div>
    </div>
  )
}

function Recovery({ ctx, task, openDelivery }: { ctx: Context; task: Task; openDelivery: () => void }) {
  const revision = task.deliverySummary?.revision
  const status = useQuery({
    queryKey: [...ctx.keyParts, 'version-' + revision], enabled: revision !== undefined,
    queryFn: ({ signal }) => ctx.api.delivery(revision!, signal), retry: false,
  })
  const version = status.data?.version
  const application = version?.application
  const mergeSha = task.mergeSha ?? (application?.status === 'applied' ? application.mergeSha : undefined)
  const candidateSha = !version?.legacyRecovery && version?.candidateSha
  const step = mergeSha ? t.resumeIntegrated : task.status === 'paused' && task.deliverySummary?.phase === 'pending_review' ?
    t.resumeReview : t.resumeWork

  return <section className="task-review panel" aria-label={copy.recovery}>
    <h2>{copy.recovery}</h2>
    {task.worktree && !mergeSha && <p>{copy.recoveryExistingWork}</p>}
    {mergeSha ? <p>{t.merged} <code>{mergeSha}</code></p> : candidateSha ? <p>{t.candidate} <code>{candidateSha}</code></p> :
      task.commitSha && <p>{t.savedSource} <code>{task.commitSha}</code></p>}
    <p>{step}</p>
    <div><Button variant="soft" size="1" onClick={openDelivery}>{copy.viewCheckDetails}</Button></div>
  </section>
}

function Plan({ ctx, task }: { ctx: Context; task: Task }) {
  const detail = useRead(ctx, 'detail', ctx.api.detail)
  const [show, setShow] = useState(false)
  const progress = detail.data && checklistProgress(detail.data.todos)
  return (
    <>
      <p>{task.confirmedGoal}</p>
      <Lines title={t.criteria} items={task.criteria} />
      <TaskPrototypes project={ctx.project} task={task} />
      {detail.error || !detail.data ? (
        <Pending query={detail} />
      ) : (
        <>
          <h4>{t.todos}{progress && ` · ${progressText.count(progress.done, progress.total)}`}</h4>
          {progress ? (
            <>
              <Progress size="1" aria-label={t.todos} value={100 * progress.done / progress.total} />
              {progress.done === progress.total && <small>{progressText.boundary}</small>}
              <ul className="runtime-task-checklist">
                {detail.data.todos.map(todo => (
                  <li key={todo.id} data-done={todo.done}>
                    <small>{todo.done ? progressText.done : progressText.pending}</small>
                    <span>{todo.text}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : <p>{progressText.empty}</p>}
          <Events events={detail.data.events} />
        </>
      )}
      <details onToggle={(e) => setShow(e.currentTarget.open)}>
        <summary>
          {t.change} · {task.changeName}
        </summary>
        {show && <Change ctx={ctx} />}
      </details>
    </>
  )
}

function Change({ ctx }: { ctx: Context }) {
  const query = useRead(ctx, 'change', ctx.api.change)
  const [file, setFile] = useState('')
  if (!query.data || query.error) return <Pending query={query} />
  return (
    <>
      {query.data.limited && <p>{t.limited}</p>}
      {query.data.files.map(({ path }) => (
        <details
          key={path}
          open={file === path}
          onToggle={(e) => {
            if (e.currentTarget.open) setFile(path)
          }}
        >
          <summary>{path}</summary>
          {file === path && <ChangeFile ctx={ctx} version={query.data.version} path={path} />}
        </details>
      ))}
    </>
  )
}

function ChangeFile({ ctx, version, path }: { ctx: Context; version: string; path: string }) {
  const query = useRead(ctx, JSON.stringify([version, path]), (signal) =>
    ctx.api.changeFile(path, version, signal),
  )
  const file = query.data
  if (!file || query.error) return <Pending query={query} />
  if (file.kind === 'image') return <img src={`data:${file.mimeType};base64,${file.base64}`} alt={path} />
  return <pre>{file.kind === 'unavailable' ? t.unavailable : file.content}</pre>
}
