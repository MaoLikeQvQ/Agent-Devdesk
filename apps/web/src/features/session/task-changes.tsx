import { IconButton } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import type { Task as EngineTask } from '@agent-devdesk/contracts/engine/contracts.js'
import { FileDiff, RefreshCw, X } from 'lucide-react'
import { createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { EngineProject } from '../../engine'
import { api } from '../../shared/api/client'
import { activeStatuses, type Task } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading } from '../../shared/ui/ui'
import { ActivityDisclosure } from './activity-disclosure'
import './task-changes.css'

const Editor = lazy(() => import('../editor/editor'))
type Workspace = { task: Task; project?: undefined } | { task: EngineTask; project: EngineProject }
type Selection = { id: string; project?: EngineProject; path: string; trigger: HTMLButtonElement }

type DiffControl = { open: (file: Selection) => void; file?: Selection }
export const OpenDiff = createContext<DiffControl | null>(null)
export const TaskWorkspace = createContext<Workspace | null>(null)

export function useDiffPanel(scope?: unknown) {
  const [file, open] = useState<Selection>()
  const control = useMemo(() => ({ open, file }), [file])
  // 切换会话或选择其他侧栏入口时清空差异，同时保留原面板的浏览状态。
  useLayoutEffect(() => { open(undefined) }, [scope])
  function close() {
    requestAnimationFrame(() => file?.trigger.focus({ preventScroll: true }))
    open(undefined)
  }
  return { control, panel: file && <DiffPanel file={file} close={close} /> }
}

function DiffPanel({ file, close }: { file: Selection; close: () => void }) {
  const { project, id, path } = file
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [file])
  const query = useQuery({
    queryKey: ['file-diff', project?.id, project?.runtimeId, id, path],
    queryFn: ({ signal }) => project ? project.task(id).fileDiff(path, signal) : api.fileDiff(id, path, signal),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  return <section className="file-diff-pane" aria-label={copy.diffContext}
    onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) close() }}>
    <header>
      <h3 ref={heading} tabIndex={-1}>{path}<small>{copy.diffContext}</small></h3>
      <IconButton variant="ghost" color="gray" aria-label={copy.diffLoad} title={copy.diffLoad}
        disabled={query.isFetching} onClick={() => void query.refetch()}><RefreshCw size={15} /></IconButton>
      <IconButton variant="ghost" color="gray" aria-label={copy.close} title={copy.close} onClick={close}><X size={17} /></IconButton>
    </header>
    {query.isPending && <Loading />}
    <ErrorBox error={query.error} retry={() => void query.refetch()} />
    {!query.error && query.data && <>
      {query.data.truncated && <small>{copy.candidateDiffTruncated}</small>}
      {query.data.diff ? <Suspense fallback={<Loading />}>
        <Editor key={id + path + query.dataUpdatedAt} path={path} content={query.data.diff.replace(/\r\n?/g, '\n')} disabled patch />
      </Suspense> : <p>{copy.emptyDiff}</p>}
    </>}
  </section>
}

export function DiffLink({ workspace, path, children }: { workspace: Workspace; path: string; children: ReactNode }) {
  const diff = useContext(OpenDiff)
  const current = diff?.file?.id === workspace.task.id && diff.file.path === path
  return <button type="button" className="diff-link" title={copy.diffContext + ' · ' + path} aria-current={current || undefined} disabled={!diff}
    onClick={event => diff?.open({ id: workspace.task.id, project: workspace.project, path, trigger: event.currentTarget })}>
    {children}
  </button>
}

export function TaskChanges(workspace: Workspace) {
  const { task } = workspace
  if (!task.worktree || !task.baseSha) return null
  return <VisibleChanges key={task.id} {...workspace} />
}

// 历史会话可能关联很多任务，只在列表靠近视口时查询文件名和增删行数。
function VisibleChanges(workspace: Workspace) {
  const { task, project } = workspace
  const marker = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [all, showAll] = useState(false)
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '160px' })
    observer.observe(marker.current!)
    return () => observer.disconnect()
  }, [])
  const active = project ? task.status === 'running' || task.status === 'pausing' : activeStatuses.includes(task.status)
  const query = useQuery({
    queryKey: project ? ['engine-changes', project.id, project.runtimeId, task.id, task.goalRevision, task.baseSha, task.status]
      : ['changes', task.id, task.goalVersion, task.status, task.baseSha],
    queryFn: ({ signal }) => project ? project.task(task.id).changes(signal) : api.changes(task.id, signal),
    enabled: visible,
    refetchInterval: active && visible ? 5000 : false,
    staleTime: 4000,
    retry: false,
  })
  const files = query.data ?? []
  return <div className="task-changes" ref={marker}>
    {query.error && <ErrorBox error={query.error} retry={() => void query.refetch()} />}
    {!!files.length && <ActivityDisclosure className="changed-files" autoOpen label={copy.fileCount(files.length)}>
      {(all ? files : files.slice(0, 4)).map(file => <DiffLink key={file.path} workspace={workspace} path={file.path}>
        <FileDiff size={14} aria-hidden /><span className="diff-path"><bdi dir="ltr">{file.path}</bdi></span>
        {file.untracked && <small>{copy.untracked}</small>}
        {file.added !== undefined && <span className="added">+{file.added}</span>}
        {file.deleted !== undefined && <span className="deleted">−{file.deleted}</span>}
      </DiffLink>)}
      {files.length > 4 && <button type="button" className="activity-toggle" onClick={() => showAll(!all)}>
        {all ? copy.collapseFiles : copy.moreFiles(files.length - 4)}
      </button>}
    </ActivityDisclosure>}
  </div>
}
