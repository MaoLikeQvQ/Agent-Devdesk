import { Button, Checkbox, IconButton, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, Download, RotateCcw, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Snapshot, Task } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../../engine'
import { api } from '../../../shared/api/client'
import { date } from '../../../shared/i18n/zh-CN'
import { ErrorBox, Loading, LoadingLabel, Modal } from '../../../shared/ui/ui'
import { t } from '../task/zh-CN'
import { runtime, work } from '../zh-CN'
import { records as text } from './records.zh-CN'
import type { Props } from './common'
import './records.css'

type RecordProps = Props & { tab: 'trash' | 'records' | 'logs'; snapshot: Snapshot }

export function Records({ project, tab, snapshot, refresh }: RecordProps) {
  if (tab === 'trash') return <Trash key={project.runtimeId} project={project} refresh={refresh} />
  if (tab === 'logs') return <ServiceLogs />
  return <ExportTasks key={project.runtimeId} project={project} tasks={snapshot.tasks} />
}

function Trash({ project, refresh }: Props) {
  const client = useQueryClient()
  const [confirm, setConfirm] = useState<Task>()
  const heading = useRef<HTMLButtonElement>(null)
  const key = ['runtime-trash', project.id, project.runtimeId]
  const list = useQuery({
    queryKey: key, queryFn: ({ signal }) => project.trash(signal), retry: false, gcTime: 0,
  })
  const copy = useMutation({ mutationFn: (id: string) => navigator.clipboard.writeText(id) })
  const action = useMutation({
    mutationFn: async ({ task, purge }: { task: Task; purge: boolean }) => {
      if (purge) await project.task(task.id).purge(true)
      else await project.task(task.id).restore()
      return { task, purge }
    },
    onSuccess: async ({ task, purge }) => {
      if (purge) client.removeQueries({ queryKey: ['runtime-task', project.id, project.runtimeId, task.id] })
      setConfirm(undefined)
      refresh()
      await client.invalidateQueries({ queryKey: key })
      heading.current?.focus()
    },
  })
  return <section>
    <small>{text.trashScope}</small>
    <div className="runtime-row">
      <Button ref={heading} size="1" variant="soft" disabled={list.isFetching || action.isPending}
        onClick={() => void list.refetch()}>{t.refresh}</Button>
      {action.data && <small role="status">{action.data.task.title} · {action.data.purge ? text.purged : text.restored}</small>}
      {copy.isSuccess && <small role="status">{copy.variables} · {text.copied}</small>}
      {copy.error && <small role="alert">{text.copyFailed}</small>}
    </div>
    {list.isPending && <Loading />}
    <ErrorBox error={list.error} retry={() => void list.refetch()} />
    {!confirm && <ErrorBox error={action.error} />}
    {!list.error && list.data?.length === 0 && <p>{text.emptyTrash}</p>}
    {list.data?.map(task => <div key={task.id} className="runtime-row runtime-record">
      <details>
        <summary>
          <strong>{task.title}</strong>
          <small>{t.status[task.status]} · {text.deletedAt} {task.deletedAt && date(task.deletedAt)}</small>
        </summary>
        <div className="runtime-row">
          <code>{task.id}</code>
          <IconButton variant="ghost" size="1" aria-label={text.copy} title={text.copy}
            onClick={() => copy.mutate(task.id)}><Copy size={14}/></IconButton>
        </div>
        <p>{task.confirmedGoal}</p>
        {task.criteria.map((item, i) => <p key={i}>{item}</p>)}
      </details>
      <Button size="1" variant="soft" disabled={action.isPending} onClick={() => action.mutate({ task, purge: false })}>
        <RotateCcw size={13} />{work.restore}
      </Button>
      <Button size="1" variant="soft" color="red" disabled={action.isPending}
        onClick={() => { action.reset(); setConfirm(task) }}><Trash2 size={13} />{work.purge}</Button>
    </div>)}
    {confirm && <Modal title={work.purge} onClose={() => {
      if (action.isPending) return
      action.reset()
      setConfirm(undefined)
    }}>
      <strong>{confirm.title} · {confirm.id}</strong>
      <p>{work.purgeHint}</p>
      <ErrorBox error={action.error} />
      <div className="dialog-actions">
        <Button autoFocus variant="soft" disabled={action.isPending}
          onClick={() => { action.reset(); setConfirm(undefined) }}>{t.cancel}</Button>
        <Button color="red" disabled={action.isPending} onClick={() => action.mutate({ task: confirm, purge: true })}>
          <LoadingLabel pending={action.isPending}>{work.purge}</LoadingLabel>
        </Button>
      </div>
    </Modal>}
  </section>
}

async function download(response: Response, extension: 'zip' | 'log') {
  if (response.headers.get('X-Log-Capture-Incomplete') === '1') throw new Error(text.exportFailed)
  const file = await response.blob()
  if (!file.size || (extension === 'zip' && !file.type.startsWith('application/zip'))) throw new Error(text.invalid)
  const name = response.headers.get('Content-Disposition')?.match(/filename="([\w.-]+)"/i)?.[1]
  const link = document.createElement('a')
  link.href = URL.createObjectURL(file)
  link.download = name?.endsWith('.' + extension) ? name : 'devdesk-' + Date.now() + '.' + extension
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

// A null selection tracks the live task list until the first manual edit.
type Preferences = { search: string; selection: Set<string> | null }
const choices = new WeakMap<EngineProject, Preferences>()

function ExportTasks({ project, tasks }: { project: EngineProject; tasks: Task[] }) {
  const [{ search, selection }, set] = useState<Preferences>(() =>
    choices.get(project) ?? { search: '', selection: null })
  const selected = new Set(tasks.filter(task => !selection || selection.has(task.id)).map(task => task.id))
  const shown = tasks.filter(task => project.board.taskMatchesSearch(task, search))
  const action = useMutation({ mutationFn: async (ids: string[]) => download(await project.exportTasks(ids), 'zip') })
  function update(next: Preferences) {
    choices.set(project, next)
    set(next)
    action.reset()
  }
  function choose(selection: Set<string> | null) {
    update({ search, selection })
  }
  return <section>
    <small>{text.exportScope}</small>
    <TextField.Root type="search" value={search} disabled={action.isPending}
      placeholder={runtime.search} aria-label={runtime.search}
      onChange={event => update({ search: event.target.value, selection })} />
    <div className="runtime-row">
      <Button size="1" variant="soft" disabled={action.isPending} onClick={() => choose(null)}>{work.all}</Button>
      <Button size="1" variant="soft" disabled={action.isPending} onClick={() => choose(new Set())}>{work.none}</Button>
      <Button size="1" variant="soft" disabled={action.isPending || !shown.length}
        onClick={() => choose(new Set(shown.map(task => task.id)))}>{work.select}</Button>
    </div>
    <div className="runtime-records-list">
      {shown.map(task => <label key={task.id} className="runtime-row runtime-record">
        <Checkbox checked={selected.has(task.id)} disabled={action.isPending} onCheckedChange={next => {
          const value = new Set(selected)
          if (next === true) value.add(task.id)
          else value.delete(task.id)
          choose(value)
        }} />
        <span>
          {task.title}
          <small>{task.id} · {t.status[task.status]} {task.tags?.join(' · ')}</small>
        </span>
      </label>)}
      {!shown.length && <p>{tasks.length ? text.noMatches : runtime.empty}</p>}
    </div>
    <div className="runtime-row">
      <span>{text.chosen(selected.size, tasks.length)}</span>
      <Button disabled={!selected.size || action.isPending} onClick={() => action.mutate([...selected])}>
        <Download size={14} /><LoadingLabel pending={action.isPending}>{work.export}</LoadingLabel>
      </Button>
      {action.isSuccess && <small role="status">{text.initiated}</small>}
    </div>
    <ErrorBox error={action.error} />
  </section>
}

function ServiceLogs() {
  const tail = useRef<HTMLPreElement>(null)
  const query = useQuery({
    queryKey: ['runtime-service-logs'], queryFn: ({ signal }) => api.engine.logTail(signal),
    refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false, gcTime: 0,
  })
  const action = useMutation({
    mutationFn: async () => {
      const check = await api.engine.checkLogExport()
      if (check.headers.get('X-Log-Capture-Incomplete') === '1') throw new Error(text.exportFailed)
      await download(await api.engine.exportLogs(), 'log')
    },
  })
  useEffect(() => {
    if (tail.current) tail.current.scrollTop = tail.current.scrollHeight
  }, [query.dataUpdatedAt])
  return <section>
    <small>{work.logScope}</small>
    <div className="runtime-row">
      <Button variant="soft" disabled={query.isFetching} onClick={() => void query.refetch()}>{t.refresh}</Button>
      <Button disabled={action.isPending || !query.data?.text || query.data.incomplete} onClick={() => action.mutate()}>
        <Download size={14} /><LoadingLabel pending={action.isPending}>{work.download}</LoadingLabel>
      </Button>
      {action.isSuccess && <small role="status">{text.initiated}</small>}
    </div>
    {query.isPending && <Loading />}
    <ErrorBox error={action.error ?? query.error} />
    {query.data?.incomplete && <p role="alert">{work.incomplete}</p>}
    {query.data && <pre ref={tail} className="runtime-service-logs" tabIndex={0} aria-label={text.tail}>
      {query.data.text || text.emptyLog}
    </pre>}
  </section>
}
