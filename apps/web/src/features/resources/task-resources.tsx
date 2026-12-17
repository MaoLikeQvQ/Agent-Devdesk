import type { ResourceUse } from '@agent-devdesk/contracts'
import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { Library } from 'lucide-react'
import { json } from '../../shared/api/client'
import { ErrorBox, Loading } from '../../shared/ui/ui'
import { Usage } from './session-memory'
import { resources as t } from './zh-CN'
import './resources.css'

export function TaskResources({ taskId, active }: { taskId: string; active: boolean }) {
  const query = useQuery({
    queryKey: ['task-resources', taskId, active],
    queryFn: () => json<ResourceUse[]>('/api/tasks/' + encodeURIComponent(taskId) + '/resources'),
    refetchInterval: active ? 5000 : false,
  })
  return <section className="panel">
    <div className="panel-heading">
      <h2><Library size={18} />{t.taskUsage}</h2>
      <Button variant="soft" disabled={query.isFetching} onClick={() => query.refetch()}>{t.refresh}</Button>
    </div>
    <div className="settings-fields resource-history">
      <ErrorBox error={query.error} />
      {query.isPending && <Loading />}
      {query.data && <small className="muted">{query.data.length ? t.taskHelp : t.noUsage}</small>}
      <Usage items={query.data ?? []} />
    </div>
  </section>
}
