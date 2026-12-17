import { Badge, Button, IconButton, TextField } from '@radix-ui/themes'
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, FolderClosed, Play, Plus, Search, Square, Trash2, X } from 'lucide-react'
import type { ProjectSummary } from '@agent-devdesk/contracts/engine/projects.js'
import type { Project } from '../../../shared/api/types'
import { api } from '../../../shared/api/client'
import { ErrorBox, Modal } from '../../../shared/ui/ui'
import { desktop } from '../../../shared/platform/desktop'
import { copy } from '../../../shared/i18n/zh-CN'
import { runtime, work } from '../zh-CN'

export function projectUrl(id?: string) {
  const url = new URL(window.location.href)
  if (id) url.searchParams.set('project', id)
  else url.searchParams.delete('project')
  return url.href
}

export function ProjectTabs({ projects, active, open, remove }: {
  projects: Project[]; active: string; open: (id: string) => void; remove: (id: string) => void
}) {
  if (projects.length < 2) return null
  return <nav className="runtime-tabs" aria-label={work.projectTabs}>
    {projects.map(item => <div key={item.id} data-active={active === item.id}>
      <Button size="1" variant="ghost" aria-current={active === item.id} onClick={() => open(item.id)} title={item.path}>{item.name}</Button>
      <IconButton variant="ghost" size="1" aria-label={work.closeTab + ' ' + item.name} onClick={() => remove(item.id)}><X size={12}/></IconButton>
    </div>)}
  </nav>
}

export function ProjectManager({ projects, runtimes, current, close, open, add, stopped, error }: {
  projects: Project[]; runtimes: ProjectSummary[]; current?: string; close: () => void; open: (id: string) => void
  add: () => void; stopped: (id: string) => void; error?: unknown
}) {
  const [q, search] = useState('')
  const [confirm, setConfirm] = useState<{kind:'stop'|'remove'; item:Project}>()
  const client = useQueryClient()
  const matches = projects.filter(p => [p.name,p.path].some(value => value.toLowerCase().includes(q.trim().toLowerCase())))
  const action = useMutation({
    mutationFn: async ({kind, item}: {kind:'start'|'stop'|'remove'; item:Project}) => {
      const summary = runtimes.find(r => r.path === item.path)
      if (kind === 'start') await api.engine.openFromWorkspace(item.id)
      if (kind === 'stop' && summary) await api.engine.stop(summary.id, true)
      if (kind === 'remove') {
        if (summary) await api.engine.remove(summary.id, true)
        await api.removeProject(item.id)
      }
    },
    onSuccess: (_, {kind,item}) => {
      setConfirm(undefined)
      if (kind !== 'start') stopped(item.id)
    },
    onSettled: async () => {
      await Promise.all(['project-runtimes','snapshot'].map(key => client.invalidateQueries({queryKey:[key]})))
    },
  })
  return <Modal title={work.projects} className="project-manager-modal" onClose={() => {if (!action.isPending) close()}}>
    <div className="runtime-project-manager">
      <div className="project-manager-toolbar">
        <TextField.Root
          size="2"
          type="search"
          aria-label={work.find}
          placeholder={work.find}
          value={q}
          onChange={e=>search(e.target.value)}
        >
          <TextField.Slot><Search size={14} aria-hidden="true" /></TextField.Slot>
        </TextField.Root>
        <Button size="2" variant="solid" disabled={action.isPending} onClick={add}>
          <Plus size={14} aria-hidden="true" />{work.add}
        </Button>
      </div>
      <ErrorBox error={error ?? action.error}/>
      {confirm ? <section className="project-confirm-card">
        <div className="project-confirm-body">
          <strong>{confirm.item.name}</strong>
          <p>{confirm.kind === 'stop' ? runtime.stopHint : work.removeHint}</p>
        </div>
        <div className="dialog-actions">
          <Button size="2" variant="soft" color="gray" disabled={action.isPending} onClick={()=>setConfirm(undefined)}>{copy.cancel}</Button>
          <Button size="2" color="red" disabled={action.isPending} onClick={()=>action.mutate(confirm)}>{work[confirm.kind]}</Button>
        </div>
      </section> : <div className="project-manager-list">
        {!matches.length && <p className="project-manager-empty">{work.empty}</p>}
        {matches.map(item => {
          const summary = runtimes.find(s=>s.path === item.path)
          const status = summary?.status ?? 'unloaded'
          const running = status === 'running'
          const busy = action.isPending || status === 'starting' || status === 'stopping'
          const isCurrent = item.id === current
          return <section key={item.id} className="project-manager-item" data-running={running || undefined} data-current={isCurrent || undefined}>
            <div className="project-item-main">
              <div className="project-item-head">
                <FolderClosed size={14} className="project-item-icon" aria-hidden="true" />
                <strong className="project-item-name" title={item.name}>{item.name}</strong>
                {isCurrent && <Badge size="1" variant="soft" color="gray">{work.here}</Badge>}
                <span className={'project-status-pill status-' + status}>
                  <span className="project-status-dot" aria-hidden="true" />
                  {work.status[status]}
                  {summary?.activeTasks != null && summary.activeTasks > 0 && ' · ' + work.active(summary.activeTasks)}
                </span>
              </div>
              <code className="project-item-path" title={item.path}>{item.path}</code>
              <ErrorBox error={summary?.error}/>
            </div>
            <div className="project-item-actions">
              <Button size="1" variant={running ? 'solid' : 'soft'} disabled={busy || isCurrent && running} onClick={()=>open(item.id)}>{work.open}</Button>
              {running && !desktop.available() && <Button size="1" variant="soft" color="gray" asChild>
                <a href={projectUrl(item.id)} target="_blank" rel="noopener noreferrer"><ExternalLink size={12} aria-hidden="true" />{work.newTab}</a>
              </Button>}
              {running ? <Button size="1" variant="outline" color="gray" disabled={busy} onClick={()=>setConfirm({kind:'stop',item})}>
                <Square size={11} aria-hidden="true" />{work.stop}
              </Button> : <>
                <Button size="1" variant="outline" color="gray" disabled={busy} onClick={()=>action.mutate({kind:'start',item})}>
                  <Play size={11} aria-hidden="true" />{work.start}
                </Button>
                <IconButton size="1" variant="ghost" color="gray" className="project-remove-btn" aria-label={work.remove} title={work.remove}
                  disabled={busy || !!error} onClick={()=>setConfirm({kind:'remove',item})}>
                  <Trash2 size={13} aria-hidden="true" />
                </IconButton>
              </>}
            </div>
          </section>
        })}
      </div>}
    </div>
  </Modal>
}
