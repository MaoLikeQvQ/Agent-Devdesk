import { Button } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { FolderOpen } from 'lucide-react'
import type { ProjectSummary } from '@agent-devdesk/contracts/engine/projects.js'
import { api } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox } from '../../shared/ui/ui'
import { homeActionsCopy } from '../workbench/home-actions-zh-CN'
import { runtime as text } from './zh-CN'

export function RuntimeOverview({ summary, name, count, open }: {
  summary: ProjectSummary
  name: string
  count: number
  open: (trigger: HTMLButtonElement) => void
}) {
  // Usage is optional and must not block task or session navigation.
  const query = useQuery({
    queryKey: ['runtime-overview', summary.id, summary.runtimeId],
    queryFn: ({ signal }) => api.engine.project(summary).modelUsage(signal),
    enabled: summary.status === 'running' && !!summary.runtimeId,
    refetchInterval: 30000, retry: false,
  })
  return <section className="home-activity">
    <header className="home-activity-header">
      <Button type="button" variant="ghost" onClick={event => open(event.currentTarget)} title={summary.path} aria-label={homeActionsCopy.board(name)}>
        <FolderOpen size={15} aria-hidden /><bdi>{name}</bdi>
      </Button>
      <span>{text.summary(count, query.data?.total ?? null)}{query.data?.total == null && ` · ${copy.tokenUsage} —`}</span>
    </header>
    <ErrorBox error={query.error} retry={() => void query.refetch()} />
  </section>
}
