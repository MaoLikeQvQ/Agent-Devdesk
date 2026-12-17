import { Button, IconButton } from '@radix-ui/themes'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Bot, CheckCheck, Clock, Folder, FolderTree, GitBranch, GitCommitHorizontal, Plus, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { ApiError, api } from '../../shared/api/client'
import type { BoardTask, Project } from '../../shared/api/types'
import { copy, date } from '../../shared/i18n/zh-CN'
import { Empty, ErrorBox, Loading, Status } from '../../shared/ui/ui'
import { ProjectFiles } from '../runtime/views/files'
import { work } from '../runtime/zh-CN'
import { shortId } from '../task-board/task-card'

export function SessionEvolutionPanel({ tasks, project, openTask, addSession }: {
  tasks: BoardTask[]
  project?: Project
  openTask: (id: string) => void
  addSession: () => void
}) {
  const ordered = [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return <div className="side-inspector evolution-inspector">
    <header className="side-inspector-head">
      <div className="side-inspector-title">
        <GitBranch size={15} aria-hidden="true" />
        <h2>{copy.taskEvolution}</h2>
        <span className="board-total-pill count">{copy.taskTotal(ordered.length)}</span>
      </div>
      {project && <small className="muted">{project.name}</small>}
    </header>

    {!ordered.length ? <div className="side-inspector-empty">
      <Empty icon={<GitBranch size={20} />} title={copy.emptyColumn}>
        <p className="muted">{copy.evolutionEmptyHint}</p>
        <Button type="button" size="1" variant="soft" color="gray" onClick={addSession}>
          <Plus size={14} />{copy.newSession}
        </Button>
      </Empty>
    </div> : <ol className="evolution-timeline">
      {ordered.map((task) => {
        const running = task.activity?.agents.filter(a => a.running) ?? []
        const totalChecks = task.verification === 'non_application' ? 2 : 3
        const passed = task.activity?.passed ?? 0
        const failure = task.activity?.failed
        const percent = task.progress && task.progress.total > 0
          ? Math.floor(task.progress.complete * 100 / task.progress.total)
          : undefined
        const commitSha = task.mergeSha ?? task.candidateSha ?? task.baseSha
        const tone = task.status === 'delivered' ? 'done'
          : (task.status === 'failed' || task.status === 'interrupted') ? 'risk'
            : (task.status === 'review' || task.status === 'ready') ? 'waiting'
              : task.status === 'draft' ? 'idle' : 'running'
        return <li className={'evolution-step tone-' + tone} key={task.id}>
          <span className="evolution-node" aria-hidden="true" />
          <button type="button" className="evolution-card" onClick={() => openTask(task.id)}>
            <span className="evolution-card-top">
              <code className="task-card-id">{shortId(task.id)}</code>
              <Status status={task.status} />
              <time className="count" dateTime={task.updatedAt}><Clock size={11} aria-hidden="true" />{date(task.updatedAt)}</time>
            </span>
            <strong className="evolution-card-title">{task.title}</strong>
            {(task.activity?.latest || task.goal) && <span className="evolution-card-summary">{task.activity?.latest ?? task.goal}</span>}
            <span className="evolution-card-meta">
              {commitSha && <span className="evolution-sha"><GitCommitHorizontal size={12} aria-hidden="true" /><code>{commitSha.slice(0, 7)}</code></span>}
              {running.length > 0 && <span className="evolution-live"><Bot size={12} aria-hidden="true" />{running.map(a => a.name).join(', ')}</span>}
              <span className={'task-checks' + (failure ? ' failed' : passed === totalChecks ? ' passed' : '')}>
                <CheckCheck size={12} aria-hidden="true" />{failure ? copy.checkFailed : passed ? passed + '/' + totalChecks : copy.checkWaiting}
              </span>
              {percent !== undefined && <span className="evolution-pct count">{percent}%</span>}
            </span>
          </button>
        </li>
      })}
    </ol>}
  </div>
}

function FolderFallback({ path }: { path: string }) {
  const [dir, setDir] = useState(path)
  const listing = useQuery({
    queryKey: ['side-folder', path, dir],
    queryFn: ({ signal }) => api.projectFolders(dir, signal),
  })
  return <div className="side-folder-fallback">
    <div className="side-folder-bar">
      <code title={dir}>{dir}</code>
      {listing.data?.parent && dir !== path && <Button type="button" size="1" variant="ghost" color="gray" onClick={() => setDir(listing.data!.parent!)}>
        {copy.goUpFolder}
      </Button>}
    </div>
    {listing.isPending && <Loading />}
    <ErrorBox error={listing.error} retry={() => void listing.refetch()} />
    {listing.data && <div className="side-folder-list">
      {!listing.data.folders.length && <p className="muted">{copy.noSubfolders}</p>}
      {listing.data.folders.map(entry => <button key={entry.path} type="button" className="file-button" onClick={() => setDir(entry.path)}>
        <Folder size={14} aria-hidden="true" /><span>{entry.name}</span>
      </button>)}
    </div>}
  </div>
}

export function SessionFilesPanel({ project }: { project?: Project }) {
  const client = useQueryClient()
  const engineQuery = useQuery({
    queryKey: ['side-file-reader', project?.id],
    enabled: !!project?.id,
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        const reader = api.engine.workspaceFiles(project!.id)
        await reader.files('', signal)
        return { kind: 'engine' as const, project: reader }
      } catch (error) {
        if (error instanceof ApiError && (error.code === 'PROJECT_FOLDER_ONLY' || error.code === 'PROJECT_ROOT')) {
          return { kind: 'folder' as const }
        }
        throw error
      }
    },
  })

  async function refreshFiles() {
    if (!project) return
    const result = await engineQuery.refetch()
    if (result.isError) return
    if (result.data?.kind === 'folder') {
      await client.invalidateQueries({ queryKey: ['side-folder', project.path] })
      return
    }
    await Promise.all(['runtime-files', 'runtime-search', 'runtime-text'].map(key =>
      client.invalidateQueries({ queryKey: [key, project.id] })))
  }

  return <div className="side-inspector files-inspector">
    <header className="side-inspector-head">
      <div className="side-inspector-title">
        <FolderTree size={15} aria-hidden="true" />
        <h2>{copy.projectFiles}</h2>
      </div>
      {project && <div className="side-inspector-actions">
        <small className="muted" title={project.path}>{project.name}</small>
        <IconButton type="button" size="1" variant="ghost" color="gray" aria-label={work.refreshFiles}
          onClick={() => void refreshFiles()}><RefreshCw size={13} className={engineQuery.isFetching ? 'spinner' : undefined} /></IconButton>
      </div>}
    </header>

    {!project ? <div className="side-inspector-empty">
      <Empty icon={<FolderTree size={20} />} title={copy.chooseProject} />
    </div> : engineQuery.isPending ? <Loading /> : engineQuery.isError ? <ErrorBox error={engineQuery.error} retry={() => void engineQuery.refetch()} /> : engineQuery.data.kind === 'engine'
      ? <div className="side-files-body"><ProjectFiles key={project.id} cacheId={project.id} project={engineQuery.data.project} /></div>
      : <FolderFallback key={project.id} path={project.path} />}
  </div>
}
