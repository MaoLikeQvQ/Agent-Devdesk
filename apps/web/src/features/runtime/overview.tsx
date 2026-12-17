import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { FolderOpen } from 'lucide-react'
import type { ProjectSummary } from '@agent-devdesk/contracts/engine/projects.js'
import { api } from '../../shared/api/client'
import { date } from '../../shared/i18n/zh-CN'
import { ErrorBox } from '../../shared/ui/ui'
import { t } from './task/zh-CN'
import { runtime as text } from './zh-CN'

export function RuntimeOverview({ summary, name, open }: {
  summary: ProjectSummary
  name: string
  open: (taskId?: string) => void
}) {
  const query = useQuery({
    queryKey: ['runtime-overview', summary.id, summary.runtimeId],
    queryFn: async ({ signal }) => {
      const project = api.engine.project(summary)
      const [snapshot, usage] = await Promise.all([project.snapshot(signal), project.modelUsage(signal)])
      return { tasks: snapshot.tasks, total: usage.total }
    },
    enabled: !!summary.runtimeId,
    refetchInterval: summary.active ? 3000 : 15000,
    retry: false,
  })
  const data = query.data
  return <section className="home-activity">
    <header className="home-activity-header">
      <Button variant="ghost" onClick={() => open()} title={summary.path}><FolderOpen size={15} />{name}</Button>
      <span>{data ? text.summary(data.tasks.length, data.total) : summary.runtimeId ? text.opening : text.startup}</span>
    </header>
    <ErrorBox error={query.error} retry={() => void query.refetch()} />
    <div className="home-activity-list">
      {data?.tasks.map(task => <Button key={task.id} className="home-activity-row" variant="ghost" onClick={() => open(task.id)}>
        <code className="home-activity-id">{task.id}</code>
        <span className="home-activity-title">{task.title}</span>
        <small>{t.status[task.status]}</small>
        <time>{date(task.updatedAt)}</time>
      </Button>)}
    </div>
  </section>
}
