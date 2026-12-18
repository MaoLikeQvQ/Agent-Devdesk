import { useState } from 'react'
import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import type { MemoryRecords } from '@agent-devdesk/contracts/engine/memory.js'
import type { EngineProject } from '../../../engine'
import { Modal } from '../../../shared/ui/ui'
import { t as settings } from '../settings/zh-CN'
import { Pending, useRead, type Context } from './shared'
import { memory as labels, t } from './zh-CN'

export function SessionMemory({ project, sessionId }: { project: EngineProject; sessionId: string }) {
  const [open, setOpen] = useState(false)
  const query = useQuery({
    queryKey: ['runtime-session-memory', project.id, project.runtimeId, sessionId],
    enabled: open,
    queryFn: ({ signal }) => project.memory.sessionRecords(sessionId, signal),
    refetchInterval: open ? 5000 : false,
    gcTime: 0,
  })
  return <>
    <Button size="1" variant="soft" onClick={() => setOpen(true)}>{labels.session}</Button>
    {open && <Modal title={labels.session} onClose={() => setOpen(false)}>
      {!query.data || query.error ? <Pending query={query} /> : <Records data={query.data} />}
    </Modal>}
  </>
}

export function TaskMemory({ ctx }: { ctx: Context }) {
  const query = useRead(ctx, 'memory', signal => ctx.project.memory.taskRecords(ctx.taskId, signal))
  if (!query.data || query.error) return <Pending query={query} />
  return <Records data={query.data} />
}

export function Records({ data: { records, collections } }: { data: MemoryRecords }) {
  const bodies = records.filter(record => record.source !== 'index')
  const index = records.filter(record => record.source === 'index')
  return <div className="runtime-memory-history">
    {!collections.length && <p>{labels.historical}</p>}
    {collections.map(item => (item.omitted || item.status !== 'loaded') &&
      <p key={item.id}>{item.name} · {item.executionId} · {new Date(item.readAt).toLocaleString()} · {labels.status[item.status]}
        {item.omitted && ' · ' + labels.omitted}
      </p>)}
    {!bodies.length && <p>{labels.unavailable}</p>}
    {bodies.map(row => <details key={row.id}>
      <summary>
        {row.entry.title}
        <small>{labels.source[row.source]} · {row.name} · {settings.roles[row.role]} · {settings.scopes[row.entry.scope]} · {settings.types[row.entry.type]}</small>
      </summary>
      <small>{row.entry.id} · {labels.version} {row.entry.version} · {row.executionId ?? row.sessionId}</small>
      <small>{new Date(row.firstAt).toLocaleString()}
        {row.firstAt !== row.readAt && ' – ' + new Date(row.readAt).toLocaleString()}
        {row.callId && ' · ' + labels.call + ' ' + row.callId}
      </small>
      {!row.available && <p>{labels.deleted}</p>}
      <strong>{labels.snapshot}</strong>
      <pre>{row.entry.content}</pre>
    </details>)}
    {!!index.length && <details>
      <summary>{labels.source.index} · {index.length}</summary>
      <p>{labels.index}</p>
      {index.map(row => <p key={row.id}>
        {row.entry.title}
        <small>{row.name} · {settings.scopes[row.entry.scope]} · {row.entry.id} · {labels.version} {row.entry.version}</small>
        <small>{row.executionId ?? row.sessionId} · {new Date(row.readAt).toLocaleString()}</small>
      </p>)}
    </details>}
  </div>
}
