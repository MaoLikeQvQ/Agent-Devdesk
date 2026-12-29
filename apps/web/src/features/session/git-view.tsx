import { IconButton } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import type { GitWorkspaceFile, SessionEdits } from '@agent-devdesk/contracts/engine/session-edits.js'
import type { EngineProject } from '../../engine'
import { api } from '../../shared/api/client'
import { ErrorBox, Loading } from '../../shared/ui/ui'
import { gitText as t } from './git-view-zh-CN'
import { editCopy } from './session-edits-zh-CN'
import type { GitSelection } from './task-changes'

export function GitView({ sessionId, project, files, needle, inspect }: {
  sessionId: string; project?: EngineProject; files: SessionEdits['files']; needle: string
  inspect: (path: string, selection: GitSelection) => void
}) {
  const result = useQuery({
    queryKey: ['git-view', project?.id, project?.runtimeId, sessionId],
    queryFn: ({ signal }) => (project ? project.session(sessionId).edits : api.engine.workspaceEdits(sessionId)).gitView(signal),
    gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const refresh = () => void result.refetch()
  if (result.isFetching || result.isPending) return <Loading />
  if (result.error) return <ErrorBox error={result.error} retry={refresh} />
  const view = result.data.workspace
  const matches = view?.files.filter(file => file.path.toLowerCase().includes(needle)) ?? []
  const recorded = new Set(files.map(file => file.path))
  const name = (file: GitWorkspaceFile) => <>
    <span className="diff-path"><bdi dir="ltr">{file.path}</bdi></span>
    <small>{recorded.has(file.path) ? t.recorded : t.unknown}</small>
  </>
  return <>
    <div className="git-view-branch">
      {view ? <span>{view.branch ?? t.detached} · {view.head?.slice(0, 8) ?? t.initial}</span> : <span>{t.unavailable}</span>}
      <IconButton type="button" variant="ghost" size="1" aria-label={t.refresh} title={t.refresh} onClick={refresh}><RefreshCw size={14} /></IconButton>
    </div>
    {view && <>
      <small>{t.description}</small>
      {!!view.omitted && <small role="status">{t.omitted(view.omitted)}</small>}
      <div className="changed-files git-view-files">
        {!matches.length && <small role="status">{needle ? editCopy.noChangesFound : t.clean}</small>}
        {(['conflict', 'staged', 'unstaged', 'untracked'] as const).map(group => {
          const rows = matches.filter(file => file[group])
          if (!rows.length) return null
          const readOnly = group === 'conflict' || group === 'untracked'
          return <section key={group} data-layer={group}>
            <strong>{t[group]} · {rows.length}{readOnly && ` · ${t.pathOnly}`}</strong>
            {rows.map(file => readOnly ? <div key={file.path} className="git-view-row" title={file.path}>{name(file)}</div>
              : <button key={file.path} type="button" title={file.path} className="diff-link"
                onClick={() => inspect(file.path, { branch: view.branch, head: view.head, layer: group })}>
                <span>{t.status[file[group]!] ?? file[group]}</span>{name(file)}
              </button>)}
          </section>
        })}
      </div>
    </>}
  </>
}
