import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import type { TaskEvent } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../../engine'
import { LogRecords } from './log-records'
import { t } from './zh-CN'

export type Context = { project: EngineProject; taskId: string; api: ReturnType<EngineProject['task']>; keyParts: string[]; reload: () => void }
export function useRead<T>(ctx: Context, name: string, read: (signal: AbortSignal) => Promise<T>) {
  return useQuery({
    queryKey: [...ctx.keyParts, name],
    queryFn: ({ signal }) => read(signal),
    staleTime: 0,
    gcTime: 0,
  })
}

export function Pending({ query }: { query: { error: Error | null; refetch: () => unknown } }) {
  return query.error ? (
    <div role="alert">
      {query.error.message}{' '}
      <Button variant="soft" onClick={() => query.refetch()}>
        {t.retry}
      </Button>
    </div>
  ) : (
    <span>{t.loading}</span>
  )
}

export function Events({ events }: { events: TaskEvent[] }) {
  return (
    <details>
      <summary>
        {t.events} · {events.length}
      </summary>
      <LogRecords events={events} />
    </details>
  )
}

export function Lines({ title, items }: { title: string; items: string[] }) {
  return items.length ? (
    <section>
      <h4>{title}</h4>
      <ul>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </section>
  ) : null
}
