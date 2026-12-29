import { IconButton } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import type { FileChange } from '@agent-devdesk/contracts'
import type { EditRun, GitLayer, GitWorkspace } from '@agent-devdesk/contracts/engine/session-edits.js'
import { gitText } from './git-view-zh-CN'
import type { Task as EngineTask } from '@agent-devdesk/contracts/engine/contracts.js'
import { FileDiff, RefreshCw, X } from 'lucide-react'
import { createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { EngineProject } from '../../engine'
import { api } from '../../shared/api/client'
import { activeStatuses, type Task } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading } from '../../shared/ui/ui'
import { ActivityDisclosure } from './activity-disclosure'
import { editCopy } from './session-edits-zh-CN'
import './task-changes.css'

const Editor = lazy(() => import('../editor/editor'))
type Workspace = { task: Task; project?: undefined } | { task: EngineTask; project: EngineProject }
export type GitSelection = Pick<GitWorkspace, 'branch' | 'head'> & { layer: GitLayer }
type DiffSource = Workspace | ({ sessionId: string; project?: EngineProject } &
  ({ runId?: string; git?: never } | { runId?: never; git: GitSelection }))
type Selection = { source: DiffSource; path: string; trigger: HTMLButtonElement }

export const sessionDiffKey = (id: string, project?: EngineProject) =>
  ['session-diff', project?.id, project?.runtimeId, id]

function diffContext(source: DiffSource) {
  if ('task' in source) return !source.project && source.task.workspaceMode === 'shared' ? copy.sharedDiff : copy.diffContext
  if (source.git) return [gitText.git, gitText[source.git.layer], source.git.branch ?? gitText.detached, source.git.head?.slice(0, 8) ?? gitText.initial].join(' · ')
  return source.runId ? editCopy.runDiff : editCopy.sessionDiff
}

type DiffControl = { open: (file?: Selection) => void; file?: Selection }
export const OpenDiff = createContext<DiffControl | null>(null)
export const TaskWorkspace = createContext<Workspace | null>(null)
export const EditWorkspace = createContext<{ sessionId: string; project?: EngineProject; runs: EditRun[] } | undefined>(undefined)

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
  const { source, path } = file
  const { project } = source
  const label = diffContext(source)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [file])
  const query = useQuery({
    queryKey: 'task' in source ? ['file-diff', project?.id, project?.runtimeId, source.task.id, path]
      : source.git ? ['git-diff', project?.id, project?.runtimeId, source.sessionId, path, source.git]
      : [...sessionDiffKey(source.sessionId, project), path, source.runId],
    queryFn: ({ signal }) => {
      if ('task' in source) return project
        ? project.task(source.task.id).fileDiff(path, signal) : api.fileDiff(source.task.id, path, signal)
      const edits = project ? project.session(source.sessionId).edits : api.engine.workspaceEdits(source.sessionId)
      return source.git ? edits.gitDiff(path, source.git, signal) : edits.diff(path, source.runId, signal)
    },
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  return <section className="file-diff-pane" aria-label={label}
    onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) close() }}>
    <header>
      <h3 ref={heading} tabIndex={-1}>{path}<small>{label}</small></h3>
      <IconButton variant="ghost" color="gray" aria-label={copy.diffLoad} title={copy.diffLoad}
        disabled={query.isFetching} onClick={() => void query.refetch()}><RefreshCw size={15} /></IconButton>
      <IconButton variant="ghost" color="gray" aria-label={copy.close} title={copy.close} onClick={close}><X size={17} /></IconButton>
    </header>
    {query.isPending && <Loading />}
    <ErrorBox error={query.error} retry={() => void query.refetch()} />
    {!query.error && query.data && <>
      {query.data.truncated && <small>{copy.candidateDiffTruncated}</small>}
      {query.data.diff ? <Suspense fallback={<Loading />}>
        <Editor key={path + query.dataUpdatedAt} path={path} content={query.data.diff.replace(/\r\n?/g, '\n')} disabled patch />
      </Suspense> : <p>{copy.emptyDiff}</p>}
    </>}
  </section>
}

export function DiffLink({ workspace, path, children }: { workspace: DiffSource; path: string; children: ReactNode }) {
  const diff = useContext(OpenDiff)
  const active = diff?.file?.source
  const current = active && diff.file?.path === path && active.project === workspace.project &&
    ('task' in workspace ? 'task' in active && active.task.id === workspace.task.id :
      'sessionId' in active && active.sessionId === workspace.sessionId && active.runId === workspace.runId)
  return <button type="button" className="diff-link" title={diffContext(workspace) + ' · ' + path} aria-current={current || undefined} disabled={!diff}
    onClick={event => diff?.open({ source: workspace, path, trigger: event.currentTarget })}>
    {children}
  </button>
}

export function ChangedFile({ workspace, file }: { workspace: DiffSource; file: FileChange }) {
  return <DiffLink workspace={workspace} path={file.path}><FileLabel file={file} /></DiffLink>
}

export function FileLabel({ file }: { file: FileChange }) {
  return <>
    <FileDiff size={14} aria-hidden /><span className="diff-path"><bdi dir="ltr">{file.path}</bdi></span>
    {file.untracked && <small>{copy.untracked}</small>}
    {file.added !== undefined && <span className="added">+{file.added}</span>}
    {file.deleted !== undefined && <span className="deleted">−{file.deleted}</span>}
  </>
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
      : ['changes', task.id, task.goalVersion, task.status, task.baseSha, task.worktree],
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
      {(all ? files : files.slice(0, 4)).map(file => <ChangedFile key={file.path} workspace={workspace} file={file} />)}
      {files.length > 4 && <button type="button" className="activity-toggle" onClick={() => showAll(!all)}>
        {all ? copy.collapseFiles : copy.moreFiles(files.length - 4)}
      </button>}
    </ActivityDisclosure>}
  </div>
}
