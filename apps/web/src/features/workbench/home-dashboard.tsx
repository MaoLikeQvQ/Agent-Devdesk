import { Button } from '@radix-ui/themes'
import { useQueries, type UseQueryResult } from '@tanstack/react-query'
import { SquarePen } from 'lucide-react'
import type { Snapshot } from '@agent-devdesk/contracts'
import type { ProjectSummary } from '@agent-devdesk/contracts/engine/projects.js'
import { api } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox } from '../../shared/ui/ui'
import { RuntimeOverview } from '../runtime/overview'
import { HomeActions } from './home-actions'
import { homeActionsCopy as text } from './home-actions-zh-CN'
import { homeItems, homeProjects, type HomeRuntime, type HomeTarget } from './home-items'

export const homeRuntimeKey = (id: string, runtimeId: string) => ['home-runtime', id, runtimeId] as const

// The snapshot endpoint is scoped by project, not instance. Reject a response
// that crossed a restart rather than caching it under the previous runtime.
export async function readHomeSnapshot(summary: ProjectSummary, signal?: AbortSignal) {
  const project = api.engine.project(summary)
  const data = await project.snapshot(signal)
  const latest = await api.engine.status(project.id, signal)
  if (latest.status !== 'running' || latest.runtimeId !== project.runtimeId || latest.id !== project.id || latest.path !== summary.path)
    throw new Error(text.unavailable)
  return { project, data }
}

export function HomeDashboard({ snapshot, projectId, runtimes, refreshProject, stale, open, create }: {
  refreshProject: (identity: Pick<HomeRuntime, 'engineProjectId' | 'runtimeId'>) => void
  snapshot: Snapshot
  projectId: string | null
  runtimes: UseQueryResult<ProjectSummary[]>
  stale: boolean
  open: (target: HomeTarget, trigger: HTMLButtonElement) => void
  create: () => void
}) {
  const projects = homeProjects(snapshot.projects, projectId, runtimes.isSuccess ? runtimes.data : [])
  const queries = useQueries({ queries: projects.map(({ summary, identity }) => ({
    queryKey: homeRuntimeKey(identity.engineProjectId, identity.runtimeId),
    queryFn: async ({ signal }: { signal: AbortSignal }) => (await readHomeSnapshot(summary, signal)).data,
    gcTime: 0, retry: false, refetchInterval: summary.active ? 5000 : 15000,
  })) })
  const engines = projects.flatMap(({ identity }, i) => {
    const result = queries[i]
    return result.isSuccess ? [{ ...identity, data: result.data }] : []
  })
  const loading = runtimes.isPending || queries.some(query => query.isPending)
  const incomplete = stale || runtimes.isError || queries.some(query => query.isError)
  const current = snapshot.projects.find(item => item.id === projectId)
  return <section className="workspace-home home-dashboard" aria-label={text.overview}>
    <header className="home-dashboard-head">
      <h1>{text.overview}</h1>
      <Button type="button" size="2" onClick={create} title={current ? copy.newProjectSession(current.name) : copy.ungrouped}>
        <SquarePen size={15} aria-hidden />{copy.newSession}{current && <bdi>{current.name}</bdi>}
      </Button>
    </header>
    {loading && <p role="status">{text.loading}</p>}
    {incomplete && <p role="status">{text.incomplete}</p>}
    {runtimes.isError && <ErrorBox error={text.projectsError} retry={() => void runtimes.refetch()} />}
    {projects.map(({ owner, identity }, i) => queries[i].isError && <ErrorBox key={identity.runtimeId}
      error={text.projectError(owner.name)} retry={() => refreshProject(identity)} />)}
    <HomeActions groups={homeItems(snapshot, projectId, engines)} partial={loading || incomplete} open={open} />
    {engines.length > 0 && <div className="home-projects">
      <h2 className="home-workspace-heading">{text.liveProjects}</h2>
      {projects.map(({ owner, summary, identity }, i) => {
        const query = queries[i]
        return query.isSuccess && <RuntimeOverview key={identity.runtimeId} name={owner.name} summary={summary}
          count={query.data.tasks.filter(task => !task.deletedAt).length}
          open={trigger => open({ kind: 'runtime', ...identity, view: { page: 'board' } }, trigger)} />
      })}
    </div>}
    <h2 className="home-workspace-heading">{text.usageScope}</h2>
  </section>
}
