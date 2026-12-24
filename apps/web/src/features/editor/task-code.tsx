import { Button } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FileCode2, Folder, FolderTree, GitCompareArrows, Save } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { create } from 'zustand'
import { api, ApiError } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { activeStatuses, isMerged, type FileContent, type Task } from '../../shared/api/types'
import { Empty, ErrorBox, Loading, LoadingLabel, Modal } from '../../shared/ui/ui'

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

function SharedUndo({ task, path }: { task: Task; path: string }) {
  const client = useQueryClient()
  const [version, setVersion] = useState<string>()
  const changes = useQuery({
    queryKey: ['changes', task.id, task.goalVersion, task.status, task.baseSha, task.worktree],
    queryFn: ({ signal }) => api.changes(task.id, signal),
  })
  const current = changes.data?.find(change => change.path === path)?.undoVersion
  const undo = useMutation({
    mutationFn: (undoVersion: string) => api.undoShared(task, path, undoVersion),
    onSuccess: async () => {
      setVersion(undefined)
      await Promise.all([
        ['task', task.id], ['snapshot'], ['files', task.id], ['changes', task.id], ['file', task.id],
        ['diff', task.id], ['file-diff', undefined, undefined, task.id],
      ].map(queryKey => client.invalidateQueries({ queryKey })))
    },
    onError: () => { void changes.refetch() },
  })
  const changed = current !== version
  return <>
    <ErrorBox error={changes.error} retry={() => void changes.refetch()} />
    {current && <Button variant="ghost" className="button button-small button-danger" disabled={undo.isPending}
      onClick={() => { undo.reset(); setVersion(current) }}>{copy.sharedUndo}</Button>}
    {version && <Modal title={copy.sharedUndoTitle} onClose={() => { if (!undo.isPending) setVersion(undefined) }}>
      <div className="form-stack">
        <code>{path}</code>
        <p className="muted">{copy.sharedUndoHelp}</p>
        <ErrorBox error={undo.error ?? (changed && copy.reviewChanged)} />
        <div className="dialog-actions">
          <Button variant="ghost" disabled={undo.isPending} onClick={() => setVersion(undefined)}>{copy.cancel}</Button>
          <Button color="red" disabled={undo.isPending || changed} onClick={() => undo.mutate(version)}>
            <LoadingLabel pending={undo.isPending}>{copy.sharedUndoConfirm}</LoadingLabel>
          </Button>
        </div>
      </div>
    </Modal>}
  </>
}

function FileEditor({ task, path, allowUndo }: { task: Task; path: string; allowUndo: boolean }) {
  const client = useQueryClient()
  const shared = task.workspaceMode === 'shared'
  const workspace = task.id + '/' + (task.goalVersion ?? 1) + (shared ? '/shared' : '')
  const { revise, discard } = useEditorUi()
  const draft = useEditorUi((state) => state.drafts[workspace]?.[path])
  const [reloadVersion, setReloadVersion] = useState(0)
  const queryKey = ['file', task.id, task.worktree, task.goalVersion, path, shared ? task.updatedAt : undefined]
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
  const workspaceLocked = shared || !!(task.plan && !task.plan.integration && task.status === 'ready') || !task.worktree || activeStatuses.includes(task.status) || isMerged(task) || task.status === 'review'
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
        <Button type="button" variant="ghost" className="button button-small" disabled={save.isPending} onClick={() => void reload()}>{shared ? copy.reloadSnapshot : copy.fileReload}</Button>
        {shared && allowUndo && (task.status === 'failed' || task.status === 'interrupted') && !task.archivePath && !path.startsWith('openspec/') &&
          <SharedUndo key={[task.id, task.revision, task.goalVersion, path].join('/')} task={task} path={path} />}
        {!shared && <Button type="button" variant="ghost" className="button button-small button-primary" disabled={!draft || readonly || !!conflicting} onClick={() => { if (draft) save.mutate(draft) }}>
          <Save size={15} /><LoadingLabel pending={save.isPending}>{copy.save}</LoadingLabel>
        </Button>}
      </div>
    </div>
    {workspaceLocked && <div className="context-line">{shared ? copy.sharedFileHint : copy.editorReadOnly}</div>}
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

export function Code({ task, projectPath, allowUndo }: { task: Task; projectPath?: string; allowUndo: boolean }) {
  const shared = task.workspaceMode === 'shared'
  const workspace = task.id + '/' + (task.goalVersion ?? 1) + (shared ? '/shared' : '')
  const { select, showDiff } = useEditorUi()
  const selected = useEditorUi((state) => state.selected[workspace])
  const tabs = useEditorUi((state) => state.opened[workspace])
  const diff = useEditorUi((state) => state.diffs[workspace] ?? false)
  const files = useQuery({ queryKey: ['files', task.id, task.worktree, task.goalVersion], queryFn: ({ signal }) => api.files(task.id, signal) })
  const opened = shared ? tabs?.filter(item => files.data?.files.includes(item)) : tabs
  const path = shared && selected && !opened?.includes(selected) ? undefined : selected
  const changes = useQuery({ queryKey: ['diff', task.id, task.goalVersion, task.worktree], queryFn: ({ signal }) => api.diff(task.id, signal), enabled: !!task.worktree && diff })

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
        <div className="file-path"><strong>{shared ? copy.sharedDiff : copy.diffContext}</strong><Button type="button" variant="ghost" className="button button-small" onClick={() => void changes.refetch()}>{copy.diffLoad}</Button></div>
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
        {path ? <FileEditor key={path} task={task} path={path} allowUndo={allowUndo} /> : <Empty title={copy.selectFile} />}
      </div>
    </div>}
  </section>
}
