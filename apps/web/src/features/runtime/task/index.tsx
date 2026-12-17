import { useEffect, useMemo, useState } from 'react'
import { Button } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Snapshot, Task } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../../engine'
import { Events, Lines, Pending, useRead, type Context } from './shared'
import { TaskPrototypes } from '../prototype'
import { TaskTime } from '../board/elapsed'
import { TaskMemory } from './memory-records'
import { EventLog } from './event-log'
import { Team, Skills } from './team'
import { Delivery } from './delivery'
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
  return (
    <div className="runtime-task">
      <header>
        <small>
          {task.id} · {t.goal} {task.goalRevision} · {t.elapsed} <TaskTime project={project} elapsed={task.elapsed} />
        </small>
        <h3>{task.title}</h3>
        <p>
          {t.status[task.status]} · {task.phase}
        </p>
        {task.pauseReason && <p>{task.pauseReason}</p>}
        <div className="runtime-task-row">
          {session && <Button onClick={() => onSession(session.id)}>{t.lead}</Button>}
          {snapshot.sessions.some((s) => s.id === task.originMainSessionId) && (
            <Button variant="soft" onClick={() => onSession(task.originMainSessionId)}>
              {t.main}
            </Button>
          )}
          {task.status !== 'completed' && task.status !== 'pausing' && (
            <Button
              variant="soft"
              disabled={action.isPending}
              onClick={() => action.mutate(resume ? 'resume' : 'pause')}
            >
              {resume ? t.resume : t.pause}
            </Button>
          )}
          <Button variant="soft" onClick={reload}>
            {t.refresh}
          </Button>
          {onDelete && <Button variant="soft" color="red" disabled={action.isPending} onClick={onDelete}>{t.delete}</Button>}
        </div>
        {action.error && <p role="alert">{action.error.message}</p>}
      </header>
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

function Plan({ ctx, task }: { ctx: Context; task: Task }) {
  const detail = useRead(ctx, 'detail', ctx.api.detail)
  const [show, setShow] = useState(false)
  return (
    <>
      <p>{task.confirmedGoal}</p>
      <Lines title={t.criteria} items={task.criteria} />
      <TaskPrototypes project={ctx.project} task={task} />
      {detail.error || !detail.data ? (
        <Pending query={detail} />
      ) : (
        <>
          <h4>
            {t.todos} · {detail.data.todos.filter((todo) => todo.done).length}/{detail.data.todos.length}
          </h4>
          {detail.data.todos.map((todo) => (
            <p key={todo.id}>
              {todo.done ? '☑' : '☐'} {todo.text}
            </p>
          ))}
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
