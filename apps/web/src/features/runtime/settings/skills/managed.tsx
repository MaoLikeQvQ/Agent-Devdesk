import { Button, IconButton, TextField, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FilePlus, Trash2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useState } from 'react'
import { create } from 'zustand'
import type { ResourceFileNode, ResourceMutationResult } from '@agent-devdesk/contracts/engine/agent-resources.js'
import { api } from '../../../../shared/api/client'
import { Choice, ErrorBox, Field, Loading, Modal } from '../../../../shared/ui/ui'
import { t } from '../zh-CN'
import { AddSkill } from './add'
import { s } from './zh-CN'
import '../../../editor/editor.css'

const Editor = lazy(() => import('../../../editor/editor'))
const key = ['engine-skills', 'managed']
const mainFile = 'SKILL.md'
type Edit = { id: string; path: string; version: string; content: string }
const useEdit = create<{ draft?: Edit }>(() => ({}))
type Remove = { path?: string; name: string; version: string }

function Tree({ nodes, path, disabled, select, remove }: {
  nodes: ResourceFileNode[]
  path: string
  disabled: boolean
  select: (path: string) => void
  remove: (target: Remove) => void
}) {
  return <ul>{nodes.map(node => <li key={node.path}>
    {node.path !== mainFile && <Tooltip content={s.removePath(node.path)}>
      <IconButton variant="ghost" type="button" size="1" disabled={disabled} aria-label={s.removePath(node.path)}
        onClick={() => remove({ name: node.path, path: node.path, version: node.version })}><Trash2 size={14} /></IconButton>
    </Tooltip>}
    {node.kind === 'directory' ? <details open>
      <summary title={node.path}>{node.name}</summary>
      <Tree nodes={node.children ?? []} path={path} disabled={disabled} select={select} remove={remove} />
    </details> : <Button type="button" variant={node.path === path ? 'soft' : 'ghost'} title={node.path}
      disabled={disabled} size="1" onClick={() => select(node.path)}>{node.name}</Button>}
  </li>)}</ul>
}

export function Managed({ refresh }: { refresh: () => void }) {
  const client = useQueryClient()
  const draft = useEdit(state => state.draft)
  const [selection, setSelection] = useState(draft?.id ?? '')
  const [path, setPath] = useState(draft?.path ?? mainFile)
  const [target, setTarget] = useState<Remove>()
  const [newPath, setNewPath] = useState<string>()
  const [reset, setReset] = useState(0)
  const [notice, setNotice] = useState('')
  const list = useQuery({
    queryKey: key, queryFn: ({ signal }) => api.engine.skills.list(signal), retry: false,
  })
  const managed = list.data?.skills.filter(skill => skill.ownership === 'managed') ?? []
  const id = draft?.id ?? (selection || managed[0]?.id || '')
  const detail = useQuery({
    queryKey: [...key, id], enabled: !!id, retry: false,
    queryFn: ({ signal }) => api.engine.skills.detail(id, signal),
  })
  const skill = detail.data
  const fileKey = [...key, id, path]
  const file = useQuery({
    queryKey: fileKey, enabled: !!skill, retry: false,
    queryFn: ({ signal }) => api.engine.skills.file(id, path, signal),
  })

  function refreshLibrary() {
    void client.invalidateQueries({ queryKey: key })
    refresh()
  }
  function openSkill(id: string) {
    setSelection(id)
    setPath(mainFile)
    setNotice('')
    write.reset()
  }
  const write = useMutation({
    mutationFn: (input: Edit) => input.version
      ? api.engine.skills.saveFile(input.id, { path: input.path, content: input.content, expectedVersion: input.version })
      : api.engine.skills.createFile(input.id, { path: input.path, content: input.content }),
    onSuccess: (saved, input) => {
      client.setQueryData([...key, input.id, saved.path], saved)
      if (input === useEdit.getState().draft) useEdit.setState({ draft: undefined })
      setPath(saved.path)
      setNotice(s.saved)
      setNewPath(undefined)
      refreshLibrary()
    },
    onError: () => { void file.refetch() },
  })
  const remove = useMutation({
    mutationFn: (item: Remove): Promise<ResourceMutationResult> => item.path
      ? api.engine.skills.deleteTarget(id, { path: item.path, expectedVersion: item.version, confirmed: true })
      : api.engine.skills.deleteSkill(id, { expectedVersion: item.version, confirmed: true }),
    onSuccess: (result, item) => {
      if (!item.path) openSkill(managed.find(other => other.id !== id)?.id ?? '')
      else if (path === item.path || path.startsWith(item.path + '/')) setPath(mainFile)
      setTarget(undefined)
      setNotice(result.cleanup.ok ? '' : result.cleanup.message ?? s.cleanup)
      refreshLibrary()
    },
    onError: () => { void detail.refetch() },
  })
  const pending = write.isPending || remove.isPending
  const locked = pending || !!draft
  const selected = file.data
  const editing = draft?.id === id && draft.path === path ? draft : undefined
  const conflict = !!editing && (file.isError || !!selected && selected.version !== editing.version)

  useEffect(() => {
    if (!draft) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [!!draft])

  return <>
    <AddSkill disabled={locked} created={next => { openSkill(next); refreshLibrary() }} />
    <p>{s.scope}</p>
    <ErrorBox error={list.error || detail.error || file.error} retry={refreshLibrary} />
    {list.isPending && <Loading />}
    {list.data && !managed.length && !draft && <p>{t.empty}</p>}
    {(id || draft) && <>
      <div className="library-row">
        <Choice label={s.select} options={managed.map(item => [item.id, item.name])}
          value={id} onChange={openSkill} disabled={locked} />
        <Button variant="outline" disabled={locked || !skill} onClick={() => { write.reset(); setNewPath('') }}>
          <FilePlus size={14} />{s.fileNew}
        </Button>
        {skill?.contentVersion && <Button color="red" variant="ghost" disabled={locked}
          onClick={() => { remove.reset(); setTarget({ name: skill.name, version: skill.contentVersion! }) }}>{s.removeSkill}</Button>}
      </div>
      {skill && <small>{skill.sourceDirectory && s.originated + ' · ' + skill.sourceDirectory + ' · '}{skill.directory}</small>}
      {notice && <p role="status">{notice}</p>}
      {detail.isPending && !draft && <Loading />}
      <div className="library-editor">
        <div className="library-tree">
          {skill && <Tree nodes={skill.tree.children ?? []} disabled={locked} path={path}
            select={next => { write.reset(); setPath(next); setNotice('') }}
            remove={item => { remove.reset(); setTarget(item) }} />}
        </div>
        <div className="library-file">
          <code>{path} {editing && ' · ' + s.unsaved}</code>
          {!editing && file.isLoading && <Loading />}
          {selected?.binary && !editing ? <div className="library-row">
            {s.binary}
            <Button variant="outline" asChild><a href={'data:application/octet-stream;base64,' + selected.content}
              download={path.split('/').at(-1)}>{s.download}</a></Button>
          </div> : (editing || selected) && <Suspense fallback={<Loading />}>
            <Editor key={JSON.stringify([id, path, reset, editing?.version ?? selected?.version])} path={path}
              content={editing?.content ?? selected!.content} disabled={pending || !selected || conflict}
              onChange={content => {
                if (!selected || conflict) return
                setNotice('')
                useEdit.setState({ draft: content === selected.content ? undefined : { id, path, content, version: selected.version } })
              }} />
          </Suspense>}
          {newPath === undefined && <ErrorBox error={write.error} />}
          {conflict && <p role="alert">{s.changed}</p>}
          {editing && <div className="library-row">
            <Button disabled={pending || conflict || !selected} onClick={() => write.mutate(editing)}>{s.save}</Button>
            <Button variant="ghost" disabled={pending} onClick={() => {
              useEdit.setState({ draft: undefined })
              write.reset()
              setReset(value => value + 1)
              refreshLibrary()
            }}>{s.reset}</Button>
          </div>}
        </div>
      </div>
    </>}
    {newPath !== undefined && <Modal title={s.fileNew} onClose={() => { if (!pending) { write.reset(); setNewPath(undefined) } }}>
      <form className="form-stack" onSubmit={event => {
        event.preventDefault()
        if (!pending && newPath.trim()) write.mutate({ id, path: newPath.trim(), content: '', version: '' })
      }}>
        <Field label={s.filename} hint={s.pathHint}>
          <TextField.Root autoFocus required value={newPath} disabled={pending} onChange={event => setNewPath(event.target.value)} />
        </Field>
        <ErrorBox error={write.error} />
        <Button type="submit" disabled={pending || !newPath.trim()}>{s.fileNew}</Button>
      </form>
    </Modal>}
    {target && <Modal title={s.remove} onClose={() => { if (!pending) setTarget(undefined) }}>
      <p>{s.confirm(target.name)}</p>
      <ErrorBox error={remove.error} />
      <div className="dialog-actions">
        <Button variant="soft" disabled={pending} onClick={() => setTarget(undefined)}>{s.cancel}</Button>
        <Button color="red" disabled={pending} onClick={() => remove.mutate(target)}>{s.remove}</Button>
      </div>
    </Modal>}
  </>
}
