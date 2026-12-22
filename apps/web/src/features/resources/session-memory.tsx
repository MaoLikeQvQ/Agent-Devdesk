import type { MemoryProposal, ResourceUse } from '@agent-devdesk/contracts'
import { Button } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect } from 'react'
import { json, send } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox } from '../../shared/ui/ui'
import { resources as t } from './zh-CN'
import './resources.css'

type Data = { proposals: MemoryProposal[]; usage: ResourceUse[] }

export function SessionMemory({ projectId, sessionId, busy, onUpdate, empty }: {
  projectId: string | null; sessionId: string; busy: boolean; onUpdate: () => void; empty?: string
}) {
  const query = useQuery({
    queryKey: ['resources', 'session-memory', projectId, sessionId, busy],
    staleTime: 0,
    queryFn: ({ signal }) => json<Data>('/api/sessions/' + sessionId + '/memory?projectId=' + (projectId ?? 'ungrouped'), { signal }),
    refetchInterval: query => busy ? 3000 : query.state.data?.proposals.length ? 10000 : false,
  })
  const { proposals = [], usage: records = [] } = query.data ?? {}
  // 空加载按运行留档，主会话只展示有内容或需要关注的记录。
  const usage = records.filter(item => item.source !== 'memoryCollection' || item.collection !== 'empty' || item.omitted)
  const failures = usage.filter(item => item.collection === 'failed').length
  useLayoutEffect(onUpdate, [onUpdate, proposals.length, usage.length, query.error])
  if (!proposals.length && !usage.length && !query.error) return empty ? <p>{query.isPending ? null : empty}</p> : null
  return <div className="resource-stack session-memory">
    <ErrorBox error={query.error} />
    {!!proposals.length && <Review proposals={proposals} editing={false} />}
    {!!usage.length && <details className="resource-history">
      <summary>{t.sessionUsage}{failures > 0 && <span className="skill-warning"> · {t.memoryFailures(failures)}</span>}</summary>
      <Usage items={usage} ungrouped={projectId === null} />
    </details>}
  </div>
}

export function Usage({ items, ungrouped }: { items: ResourceUse[]; ungrouped?: boolean }) {
  return items.map((item, index) => {
    const source = item.memory ?? item.summary
    return <details key={item.runId + '/' + item.createdAt + '/' + index}>
      <summary>{t.targets[item.target]} · {t.sources[item.source]} · {item.collection ? t.collections[item.collection] : item.name} {item.file}</summary>
      <code>{new Date(item.createdAt).toLocaleString()} {item.lastAt && item.lastAt !== item.createdAt && ' — ' + new Date(item.lastAt).toLocaleString()} / {item.runId}</code>
      {source && <small>{t.targets[source.target]} · {ungrouped ? copy.ungrouped : source.projectId ? t.project : t.global} · {t.categories[source.category]} · v{source.version}</small>}
      {item.available === false && <small>{t.removed}</small>}
      {item.omitted && <small>{t.omitted}</small>}
      {item.memory && <pre>{item.memory.content}</pre>}
    </details>
  })
}

export function Review({ proposals, editing }: { proposals: MemoryProposal[]; editing: boolean }) {
  const client = useQueryClient()
  const review = useMutation({
    mutationFn: ({ item, decision }: { item: MemoryProposal; decision: 'accepted' | 'rejected' }) =>
      send('/api/resources/memory/review', { id: item.id, projectId: item.projectId, target: item.target, decision, sessionId: item.sessionId }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['resources'] }),
  })
  return <section className="settings-card">
    <div className="settings-card-heading"><div><h3>{t.pending} ({proposals.length})</h3>
      {editing && <p>{t.finishEditing}</p>}</div></div>
    <div className="settings-fields resource-history">
      <ErrorBox error={review.error} />
      {proposals.map(item => {
        const entry = item.after ?? item.before
        if (!entry) return null
        return <details key={item.id}>
          <summary>{t.operations[item.operation]} · {t.targets[entry.target]} · {entry.projectId ? t.project : t.global} · {entry.title}</summary>
          <code>{new Date(item.createdAt).toLocaleString()} / {item.runId}</code>
          {item.expiresAt && <small>{t.expires} {new Date(item.expiresAt).toLocaleString()}</small>}
          {!entry.projectId && <p>{t.globalImpact}</p>}
          {item.before && <div>
            <strong>{t.before} v{item.before.version} · {t.categories[item.before.category]} · {item.before.title}</strong>
            <pre>{item.before.content}</pre>
          </div>}
          {item.after && <div>
            <strong>{t.after} · {t.categories[item.after.category]} · {item.after.title}</strong>
            <pre>{item.after.content}</pre>
          </div>}
          <div className="settings-secondary-actions">
            <Button disabled={review.isPending || editing} color={item.operation === 'delete' ? 'red' : undefined}
              onClick={() => review.mutate({ item, decision: 'accepted' })}>{t.accept} {t.operations[item.operation]}</Button>
            <Button variant="soft" disabled={review.isPending} onClick={() => review.mutate({ item, decision: 'rejected' })}>{t.reject}</Button>
          </div>
        </details>
      })}
    </div>
  </section>
}

