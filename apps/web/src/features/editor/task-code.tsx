import { Button } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FileCode2, Folder, FolderTree, GitCompareArrows, Save } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { create } from 'zustand'
import { api, ApiError } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { activeStatuses, isMerged, type FileContent, type Task } from '../../shared/api/types'
import { Empty, ErrorBox, Loading, LoadingLabel } from '../../shared/ui/ui'

const Editor = lazy(() => import('./editor'))

type Drafts = Record<string, Record<string, FileContent>>
type EditorUi = {
  selected: Record<string, string>
  opened: Record<string, string[]>
  drafts: Drafts
  diffs: Record<string, boolean>
  select: (id: string, path: string) => void
  revise: (id: string, path: string, value: FileContent) => void
  discard: (id: string, path: string) => void
  showDiff: (id: string, shown: boolean) => void
}

const useEditorUi = create<EditorUi>((set) => ({
  selected: {}, opened: {}, drafts: {}, diffs: {},
  select: (id, path) => set((state) => ({
    selected: { ...state.selected, [id]: path },
    opened: { ...state.opened, [id]: [...new Set([...(state.opened[id] ?? []), path])] },
    diffs: { ...state.diffs, [id]: false },
  })),
  revise: (id, path, value) => set((state) => ({
    drafts: { ...state.drafts, [id]: { ...state.drafts[id], [path]: value } },
  })),
  discard: (id, path) => set((state) => {
    const next = { ...state.drafts[id] }
    delete next[path]
    return { drafts: { ...state.drafts, [id]: next } }
  }),
  showDiff: (id, shown) => set((state) => ({ diffs: { ...state.diffs, [id]: shown } })),
}))

interface Node { path: string; name: string; children?: Node[] }

function tree(files: string[]) {
  const roots: Node[] = []
  for (const file of files.sort((a, b) => a.localeCompare(b))) {
    let nodes = roots
    let path = ''
    const parts = file.split('/')
    for (const [index, part] of parts.entries()) {
      path = path ? path + '/' + part : part
      const folder = index < parts.length - 1
      let node = nodes.find((item) => item.name === part)
      if (!node) {
        node = { path, name: part, children: folder ? [] : undefined }
        nodes.push(node)
      }
      if (node.children) nodes = node.children
    }
  }
  return roots
}

function FileTree({ nodes, selected, choose }: { nodes: Node[]; selected?: string; choose: (path: string) => void }) {
  return <div className="file-tree">
    {nodes.map((node) => node.children ? <details key={node.path} open>
      <summary><Folder size={15} /><span>{node.name}</span></summary>
      <FileTree nodes={node.children} selected={selected} choose={choose} />
    </details> : <Button type="button" variant="ghost" className="file-button" aria-current={selected === node.path} title={node.path} key={node.path} onClick={() => choose(node.path)}>
      <FileCode2 size={15} /><span>{node.name}</span>
    </Button>)}
  </div>
}

function FileEditor({ task, path }: { task: Task; path: string }) {
  const client = useQueryClient()
  const workspace = task.id + '/' + (task.goalVersion ?? 1)
  const { revise, discard } = useEditorUi()
  const draft = useEditorUi((state) => state.drafts[workspace]?.[path])
  const [reloadVersion, setReloadVersion] = useState(0)
  const queryKey = ['file', task.id, task.worktree, task.goalVersion, path]
  const file = useQuery({ queryKey, queryFn: ({ signal }) => api.file(task.id, path, signal), staleTime: Infinity })
  const save = useMutation({
    mutationFn: (value: FileContent) => api.saveFile(task, path, value.content, value.version),
    onSuccess: async (result, submitted) => {
      if (result?.version) client.setQueryData(queryKey, { content: result.content ?? submitted.content, version: result.version })
      else await client.fetchQuery({ queryKey, queryFn: ({ signal }) => api.file(task.id, path, signal), staleTime: 0 })
      discard(workspace, path)
      void client.invalidateQueries({ queryKey: ['diff', task.id] })
      void client.invalidateQueries({ queryKey: ['changes', task.id] })
    }
  })
  const workspaceLocked = !!(task.plan && !task.plan.integration && task.status === 'ready') || !task.worktree || activeStatuses.includes(task.status) || isMerged(task) || task.status === 'review'
  const readonly = workspaceLocked || save.isPending
  const content = draft?.content ?? file.data?.content
  const conflicting = (draft && file.data?.version !== draft.version) || (save.error instanceof ApiError && save.error.code === 'FILE_CHANGED')

  async function reload() {
    if (draft && !window.confirm(copy.confirmReload)) return
    const result = await file.refetch()
    if (result.isSuccess) {
      discard(workspace, path)
      setReloadVersion((version) => version + 1)
      save.reset()
    }
  }

  return <>
    <div className="file-path editor-bar">
      <code>{path}</code>
      <div className="grouper">
        {draft && <small>{copy.unsaved}</small>}
        <Button type="button" variant="ghost" className="button button-small" disabled={save.isPending} onClick={() => void reload()}>{copy.fileReload}</Button>
        <Button type="button" variant="ghost" className="button button-small button-primary" disabled={!draft || readonly || !!conflicting} onClick={() => { if (draft) save.mutate(draft) }}>
          <Save size={15} /><LoadingLabel pending={save.isPending}>{copy.save}</LoadingLabel>
        </Button>
      </div>
    </div>
    {workspaceLocked && <div className="context-line">{copy.editorReadOnly}</div>}
    <ErrorBox error={conflicting ? copy.fileConflict : save.error ?? file.error} />
    {file.isPending && !draft ? <Loading /> : content !== undefined && <Suspense fallback={<Loading />}>
      <Editor key={path + ':' + file.data?.version + ':' + reloadVersion} content={content} path={path} disabled={readonly} onChange={(updated) => {
        const initial = file.data
        if (!initial) return
        if (updated === initial.content) discard(workspace, path)
        else revise(workspace, path, { content: updated, version: draft?.version ?? initial.version })
      }} />
    </Suspense>}
  </>
}

export function Code({ task, projectPath }: { task: Task; projectPath?: string }) {
  const workspace = task.id + '/' + (task.goalVersion ?? 1)
  const { select, showDiff } = useEditorUi()
  const path = useEditorUi((state) => state.selected[workspace])
  const opened = useEditorUi((state) => state.opened[workspace])
  const diff = useEditorUi((state) => state.diffs[workspace] ?? false)
  const files = useQuery({ queryKey: ['files', task.id, task.worktree, task.goalVersion], queryFn: ({ signal }) => api.files(task.id, signal) })
  const changes = useQuery({ queryKey: ['diff', task.id, task.goalVersion], queryFn: ({ signal }) => api.diff(task.id, signal), enabled: !!task.worktree && diff })

  return <section className="panel code-panel">
    <div className="panel-heading">
      <h2><FolderTree size={18} />{copy.taskFiles}</h2>
      <div className="segmented">
        <Button type="button" variant="ghost" aria-pressed={!diff} onClick={() => showDiff(workspace, false)}><FileCode2 size={15} />{copy.browseFiles}</Button>
        <Button type="button" variant="ghost" aria-pressed={diff} disabled={!task.worktree} onClick={() => showDiff(workspace, true)}><GitCompareArrows size={15} />{copy.diff}</Button>
      </div>
    </div>
    <div className="context-line"><span>{task.worktree ? copy.taskWorkspace : copy.projectDirectory}</span><code>{task.worktree ?? projectPath}</code></div>
    {diff ? (
      <div className="file-content">
        <div className="file-path"><strong>{copy.diffContext}</strong><Button type="button" variant="ghost" className="button button-small" onClick={() => void changes.refetch()}>{copy.diffLoad}</Button></div>
        {changes.isPending && <Loading />}
        <ErrorBox error={changes.error} retry={() => void changes.refetch()} />
        {changes.data && (changes.data.diff.trim() ? <Suspense fallback={<Loading />}>
          <Editor key={changes.dataUpdatedAt} path="changes.diff" patch disabled content={changes.data.diff} />
        </Suspense> : <Empty title={copy.emptyDiff} />)}
      </div>
    ) : <div className="split-pane">
      <nav className="file-rail" aria-label={copy.taskFiles}>
        {files.isPending && <Loading />}
        <ErrorBox error={files.error} retry={() => void files.refetch()} />
        {files.data && files.data.files.length === 0 && <Empty title={copy.emptyFiles} />}
        {files.data && <FileTree nodes={tree([...files.data.files])} selected={path} choose={(item) => select(workspace, item)} />}
      </nav>
      <div className="file-content">
        {opened && opened.length > 0 && <div className="file-tabs">{opened.map((item) => <Button type="button" variant="ghost" key={item} aria-pressed={item === path} title={item} onClick={() => select(workspace, item)}>{item.split('/').at(-1)}</Button>)}</div>}
        {path ? <FileEditor key={path} task={task} path={path} /> : <Empty title={copy.selectFile} />}
      </div>
    </div>}
  </section>
}
