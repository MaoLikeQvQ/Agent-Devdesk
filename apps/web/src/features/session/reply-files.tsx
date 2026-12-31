import { useQuery } from '@tanstack/react-query'
import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react'
import type { EngineProject } from '../../engine'
import { api, ApiError } from '../../shared/api/client'
import type { Project } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { ReplyFiles } from '../../shared/ui/reply-links'
import type { FileReference } from '../../shared/ui/reply-references'
import { ErrorBox, Loading, Modal } from '../../shared/ui/ui'

const Editor = lazy(() => import('../editor/editor'))

type Selection = { file: FileReference; trigger: HTMLButtonElement; owner: string }

export function ReplyFileHost({ project, runtime, children }: {
  project?: Project; runtime?: EngineProject; children: ReactNode
}) {
  const [selected, select] = useState<Selection>()
  const owner = runtime?.runtimeId ?? project?.id
  const root = project?.path
  const files = useMemo(() => root && owner ? {
    root, open: (file: FileReference, trigger: HTMLButtonElement) => select({ file, trigger, owner }),
  } : null, [root, owner])
  return <ReplyFiles.Provider value={files}>
    {children}
    {project && selected && selected.owner === owner && <Modal className="reply-file-modal"
      title={copy.replyFileTitle(selected.file.path)} onClose={() => {
        select(undefined)
        requestAnimationFrame(() => selected.trigger.focus({ preventScroll: true }))
      }}>
      <FileContent projectId={project.id} runtime={runtime} file={selected.file} />
    </Modal>}
  </ReplyFiles.Provider>
}

function FileContent({ projectId, runtime, file }: {
  projectId: string; runtime?: EngineProject; file: FileReference
}) {
  const { path, line, column } = file
  const [imageFailed, setImageFailed] = useState(false)
  const { data, error } = useQuery({
    queryKey: ['reply-file', projectId, runtime?.runtimeId, path],
    queryFn: ({ signal }) => (runtime ?? api.engine.workspaceFiles(projectId)).previewFile(path, signal),
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  })
  if (error) {
    const status = error instanceof ApiError ? error.status : undefined
    if (status === 413) return <ErrorBox error={copy.replyFileLarge} />
    if (status === 415) return <ErrorBox error={copy.replyFileType} />
    return <ErrorBox error={status === 404 || status === 400 ? copy.replyFileMissing : error} />
  }
  if (!data) return <Loading />
  if (data.kind === 'image') return imageFailed ? <ErrorBox error={copy.replyFileType} />
    : <img alt={path} src={'data:' + data.mimeType + ';base64,' + data.base64} onError={() => setImageFailed(true)} />
  return <Suspense fallback={<Loading />}>
    {line && line > data.text.split(/\r\n?|\n/).length && <small role="status">{copy.replyLineMissing}</small>}
    <Editor path={path} content={data.text} disabled line={line} column={column} />
  </Suspense>
}
