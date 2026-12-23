import type { AgentTarget, Project } from '@agent-devdesk/contracts'
import type { ManagedMemory, ManagedMemoryMutation } from '@agent-devdesk/contracts/engine/memory-management.js'
import type { KnowledgeHit } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, Checkbox, TextArea, TextField } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { useState } from 'react'
import { send } from '../../shared/api/client'
import { Choice, ErrorBox, Field, Loading, Modal } from '../../shared/ui/ui'
import { resources as t } from '../resources/zh-CN'
import { useLibraryStatus } from '../runtime/knowledge/common'
import { Detail } from '../runtime/knowledge/detail'
import { t as labels } from '../runtime/knowledge/zh-CN'
import type { WorkspaceKnowledgeProps } from './workspace-knowledge'
import { workspaceLibrary } from './workspace-library'

type Editable = Exclude<ManagedMemory, { family: 'knowledge' }>

export function MemoryEditor({ item, initialProjectId, projects, close, saved }: {
  item: Editable | 'new'
  initialProjectId: string | null
  projects: Project[]
  close: () => void
  saved: () => void
}) {
  const client = useQueryClient()
  const existing = item === 'new' ? undefined : item
  const [owner, select] = useState(initialProjectId ?? '')
  const [target, setTarget] = useState<AgentTarget>('main')
  const [title, setTitle] = useState(existing?.entry.title ?? '')
  const [content, setContent] = useState(existing?.entry.content ?? '')
  const [enabled, enable] = useState(existing?.family === 'workspace' ? existing.entry.enabled : true)
  const [confirm, showConfirm] = useState(false)
  const scope = existing?.ownerId ?? owner
  const options: [string, string][] = projects.map(({ id, name }) => [id, name])
  options.push(['global', t.global])
  const ready = !!title.trim() && (!!existing || options.some(([id]) => owner === id))
  const save = useMutation({
    mutationFn: (remove: boolean) => {
      if (existing?.family === 'memory') {
        const ref = { ownerId: existing.ownerId, id: existing.entry.id, expectedVersion: existing.entry.version }
        const input: ManagedMemoryMutation = remove ? { ...ref, action: 'remove' } : { ...ref, action: 'edit', title, content }
        return send('/api/resources/memory/engine', input)
      }
      const original = existing?.entry ?? { projectId: owner === 'global' ? null : owner, target, category: 'fact', version: 0 }
      return send('/api/resources/memory' + (remove ? '/remove' : ''), { ...original, title, content, enabled })
    },
    onSuccess: async () => {
      saved()
      await Promise.all(['resources', 'runtime-settings', 'runtime-knowledge'].map(name =>
        client.invalidateQueries({ queryKey: [name] })))
    },
  })
  return <Modal title={existing ? t.edit : labels.add} onClose={() => { if (!save.isPending) close() }}>
    <form className="form-stack" onSubmit={event => {
      event.preventDefault()
      if (!save.isPending && ready && !confirm) save.mutate(false)
    }}>
      {existing ? <strong>{existing.owner}</strong> :
        <Field label={t.scope}>
          <Choice label={t.scope} value={owner} options={options} placeholder={labels.selectOwner} onChange={select} />
        </Field>}
      {scope === 'global' && <small>{labels.globalHint}</small>}
      <Field label={t.title}>
        <TextField.Root autoFocus required maxLength={500} value={title} onChange={e => setTitle(e.target.value)} />
      </Field>
      <Field label={t.content}>
        <TextArea rows={7} maxLength={50000} value={content} onChange={e => setContent(e.target.value)} />
      </Field>
      {existing ? <small>{labels.permissions} · {labels.uses[existing.family === 'workspace' ? existing.entry.target : existing.entry.role]}</small> : <details>
        <summary>{labels.permissions} · {labels.uses[target]}</summary>
        <Choice label={labels.permissions} value={target} options={Object.entries(labels.uses)}
          onChange={value => setTarget(value as AgentTarget)} />
      </details>}
      {existing?.family !== 'memory' && <label className="option-label">
        <Checkbox checked={enabled} onCheckedChange={value => enable(value === true)} />
        <span>{t.enabled}</span>
      </label>}
      <ErrorBox error={save.error} />
      {confirm ? <>
        <p>{t.confirm}</p>
        <div className="dialog-actions">
          <Button type="button" color="gray" variant="soft" disabled={save.isPending} onClick={() => showConfirm(false)}>{t.cancel}</Button>
          <Button type="button" color="red" disabled={save.isPending} onClick={() => save.mutate(true)}>{t.remove}</Button>
        </div>
      </> : <div className="dialog-actions">
        {existing && <Button type="button" color="red" variant="soft" style={{ marginRight: 'auto' }}
          disabled={save.isPending} onClick={() => showConfirm(true)}><Trash2 size={14} />{t.remove}</Button>}
        <Button type="button" variant="soft" color="gray" disabled={save.isPending} onClick={close}>{t.cancel}</Button>
        <Button type="submit" disabled={save.isPending || !ready}>{t.save}</Button>
      </div>}
    </form>
  </Modal>
}

export function KnowledgeEditor({ projectId, initial, sessions, openSession, close }: Pick<WorkspaceKnowledgeProps, 'sessions' | 'openSession'> & {
  projectId: string | null; initial: KnowledgeHit; close: () => void
}) {
  const project = workspaceLibrary(projectId)
  const status = useLibraryStatus(project)
  const [selected, open] = useState<Pick<KnowledgeHit, 'id' | 'version'>>({ id: initial.id, version: initial.version })
  if (!status.data) return <Modal title={labels.detail} onClose={close}>
    {status.isPending ? <Loading /> : <ErrorBox error={status.error} retry={() => void status.refetch()} />}
  </Modal>
  const available = sessions.filter(item => item.projectId === projectId && item.target === 'main' && !item.archived)
  return <Detail key={selected.id} project={project} snapshot={{ sessions: available, tasks: [] }}
    selected={selected} learning={status.data.settings.enabled} revision={status.data.revision}
    close={close} open={item => open({ id: item.id, version: item.version })} go={view => {
      if (view.page === 'chat' && available.some(item => item.id === view.id)) openSession(view.id, projectId)
    }} />
}
