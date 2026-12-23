import { Button, Dialog, DropdownMenu, IconButton, TextField, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Bell, BookOpen, ChevronDown, Columns3, Files, GitBranch, Columns2, PanelsTopLeft, MessageSquare, PanelLeft, Pencil, Power, Settings2, SquarePen, X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { ProjectSummary } from '@agent-devdesk/contracts/engine/projects.js'
import type { EngineProject } from '../../engine'
import { api } from '../../shared/api/client'
import type { Project } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { desktop } from '../../shared/platform/desktop'
import { ErrorBox, Loading, Modal } from '../../shared/ui/ui'
import { PreviewControls } from '../previews/PreviewControls'
import { SessionList } from './chat/session-list'
import { activeMain } from '../workbench/session-navigation'
import { Board } from './board'
import { RequestLogLink, RequestLogs } from '../request-logs/request-logs'
import { ProjectKnowledge } from '../knowledge/workspace-knowledge'
import { ProjectFiles } from './views/files'
import { Panes } from './views/panes'
import { Evolution } from './views/evolution'
import { SidebarResize } from '../workbench/sidebar-resize'
import { RuntimeChat } from './chat'
import { useAlerts } from './settings/alerts'
import { RuntimeSettings } from './settings'
import { RuntimeTask } from './task'
import { t } from './task/zh-CN'
import { useRuntime } from './use-runtime'
import { runtime as text, work } from './zh-CN'
import './runtime.css'

import { readLayout, saveLayout, type WorkPage, type WorkspaceView as View } from './views/navigation'
import { SkillGuide } from './settings/skill-guide'

export type Destination = { project: EngineProject; workspaceId: string; view: View }
type Props = {
  destination: Destination
  projects: Project[]
  manage: () => void
  tabs: ReactNode
  compact: boolean
  back: () => void
  open: (id: string) => void
  navigate: (view: View) => void
}

export function RuntimeWorkspace({ destination, projects, compact, back, open, navigate, manage, tabs }: Props) {
  const client = useQueryClient()
  const { project, workspaceId, view } = destination
  const { snapshot, refresh, offline, expired } = useRuntime(project)
  const data = snapshot.data
  const [visible, setVisible] = useState(true)
  const [drawer, setDrawer] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [name, setName] = useState<string>()
  const current = projects.find(item => item.id === workspaceId)
  const [remove, setRemove] = useState<string>()
  const [layout] = useState(() => readLayout(project.id))
  const [lastChat, setLastChat] = useState(layout.chat)
  const [workPage, setWorkPage] = useState<WorkPage>(view.page === 'files' || view.page === 'graph' || view.page === 'board' ? view.page : layout.panel)
  const [paired, pair] = useState(layout.paired)
  const [wide, setWide] = useState(false)
  const [container, mount] = useState<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!container) return
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 840))
    observer.observe(container)
    return () => observer.disconnect()
  }, [container])
  const workView = view.page === 'board' || view.page === 'files' || view.page === 'graph'
  const currentMain = view.page === 'chat' && data?.sessions.find(item => item.id === view.id && activeMain(item))
  useEffect(() => {
    // Explicit task records are transient, never the default chat or split pane.
    if (!data || (!workView && !currentMain)) return
    const chat = currentMain ? currentMain.id : data.sessions.find(item => item.id === lastChat && activeMain(item))?.id ?? ''
    if (chat !== lastChat) setLastChat(chat)
    saveLayout(project.id, { chat, panel: workPage, paired, showChat: !!currentMain })
  }, [project.id, data, currentMain, lastChat, workPage, paired, workView])
  const last = data?.sessions.find(item => item.id === lastChat && activeMain(item))
    ?? data?.sessions.find(activeMain)
  const dual = wide && paired && !!last && (workView || view.page === 'chat')
  const session = view.page === 'chat' ? data?.sessions.find(item => item.id === view.id) : dual ? last : undefined
  const task = view.page === 'task' && data?.tasks.find(item => item.id === view.id)
  const title = session ? session.name : task ? task.title : view.page === 'settings' ? text.settings
    : view.page === 'requestLogs' ? copy.requestLog.title
    : view.page === 'knowledge' ? copy.knowledgeBase
    : view.page === 'skills' ? copy.skills : view.page === 'inbox' ? text.inbox
    : view.page === 'files' ? work.files : view.page === 'graph' ? work.graph : text.board
  const models = useQuery({
    queryKey: ['runtime-settings', project.id, project.runtimeId, 'models'],
    queryFn: ({ signal }) => project.models.settings(signal),
    enabled: !!session && !expired,
  })
  const role = session && session.target === 'task' ? 'taskLead' : 'main'
  const model = models.data?.effective[role].model?.replace(/^[^/]+\//, '')
  useEffect(() => { if (!compact) setDrawer(false) }, [compact])
  function go(next: View) {
    setDrawer(false)
    if (next.page === 'board' || next.page === 'files' || next.page === 'graph') setWorkPage(next.page)
    navigate(next)
  }
  const chat = (id: string) => go({ page: 'chat', id })
  const showTask = (id: string, revision?: number) => go({ page: 'task', id, revision })
  useAlerts(project, expired ? undefined : data, ({message}) => {
    if (message.reviewAttention) showTask(message.reviewAttention.taskId, message.reviewAttention.revision)
    else go({page:'chat', id:message.sessionId, messageId:message.id})
  })
  const [, mark] = useState(0)
  const [readError, warn] = useState(false)
  const pending = project.inbox.unread(data?.pendingMainActionIds ?? [])
  const deletion = useMutation({
    mutationFn: (id: string) => project.task(id).delete(),
    onSuccess: async () => {
      setRemove(undefined)
      go({page:'board'})
      await snapshot.refetch()
    },
  })
  const create = useMutation({
    mutationFn: () => project.createSession(),
    onSuccess: async next => {
      await snapshot.refetch()
      chat(next.id)
    },
  })
  const archive = useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) => project.session(id).setArchived(archived),
    onSuccess: async item => {
      if (item.archived && session && session.id === item.id) go({ page: 'board' })
      await snapshot.refetch()
    },
  })
  const archiveProps = {
    disabled: expired || archive.isPending,
    change: (id: string, archived: boolean) => archive.mutate({ id, archived }),
  }
  const stop = useMutation({
    mutationFn: () => api.engine.stop(project.id, true),
    onSuccess: async stopped => {
      await client.cancelQueries({ queryKey: ['project-runtimes'] })
      client.setQueryData<ProjectSummary[]>(['project-runtimes'], list =>
        list?.map(item => item.id === stopped.id ? stopped : item))
      back()
    },
  })
  const rename = useMutation({
    mutationFn: ({ id, value }: { id: string; value: string }) => project.session(id).rename(value),
    onSuccess: () => { refresh(); setName(undefined) },
  })
  const toggle = <IconButton type="button" variant="ghost" className="sidebar-toggle"
    aria-label={compact || !visible ? copy.showSidebar : copy.hideSidebar}
    onClick={() => compact ? setDrawer(true) : setVisible(!visible)}><PanelLeft size={19} /></IconButton>
  const sidebar = <div className="project-sidebar-content">
    <header className="sidebar-brand">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger><Button className="sidebar-row sidebar-switcher" variant="ghost" title={current?.path}>
          <span>{current?.name ?? data?.project}</span><ChevronDown size={14} />
        </Button></DropdownMenu.Trigger>
        <DropdownMenu.Content className="sidebar-project-menu">
          <DropdownMenu.Item onSelect={() => { setDrawer(false); manage() }}><PanelsTopLeft size={15}/>{work.projects}</DropdownMenu.Item>
          <DropdownMenu.Separator />
          {projects.map(p => <DropdownMenu.Item key={p.id} disabled={p.id === workspaceId} title={p.path}
            onSelect={() => { setDrawer(false); open(p.id) }}>{p.name}</DropdownMenu.Item>)}
          <DropdownMenu.Separator />
          <DropdownMenu.Item onSelect={() => { setDrawer(false); setConfirm(true); stop.reset() }}>
            <Power size={15} />{text.stop}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </header>
    <nav className="sidebar-actions" aria-label={copy.navigation}>
      <Button variant="ghost" className="sidebar-row" onClick={back}><ArrowLeft size={16} />{text.back}</Button>
      <Button variant="ghost" className="sidebar-row" disabled={expired || create.isPending}
        onClick={() => create.mutate()}><SquarePen size={16} />{copy.newSession}</Button>
      {!session && last && <Button variant="ghost" className="sidebar-row" onClick={()=>chat(last.id)}><MessageSquare size={16}/>{work.chat}</Button>}
      {(['board','graph','files'] as const).map(page => <Button key={page} variant="ghost" className="sidebar-row"
        aria-current={(view.page === page || dual && workPage === page) ? 'page' : undefined} onClick={() => go({page})}>
        {page === 'board' ? <Columns3 size={16} /> : page === 'graph' ? <GitBranch size={16}/> : <Files size={16}/>}
        {page === 'board' ? text.board : work[page]}
      </Button>)}
      <Button variant="ghost" className="sidebar-row" aria-label={copy.knowledgeBase} aria-current={view.page === 'knowledge' ? 'page' : undefined}
        onClick={() => go({ page: 'knowledge' })}><BookOpen size={16} />{copy.knowledgeBase}</Button>
      <RequestLogLink active={view.page === 'requestLogs'} open={() => go({ page: 'requestLogs' })} />
      <Button variant="ghost" className="sidebar-row" aria-current={view.page === 'inbox' ? 'page' : undefined}
        onClick={() => go({ page: 'inbox' })}><Bell size={16} />{text.inbox}
        {pending.length > 0 && <small>{pending.length}</small>}
      </Button>
    </nav>
    <nav className="sidebar-projects" aria-label={text.sessions}>
      <div className="sidebar-section-heading"><h2>{text.sessions}</h2></div>
      <ErrorBox error={archive.error} />
      <SessionList sessions={data?.sessions ?? []} busy={data?.busySessionIds ?? []} active={session?.id} onSession={chat} {...archiveProps} />
    </nav>
    <footer className="sidebar-footer">
      <Button variant="ghost" className="sidebar-row" aria-current={view.page === 'settings' ? 'page' : undefined}
        onClick={() => go({ page: 'settings' })}><Settings2 size={16} />{text.settings}</Button>
    </footer>
  </div>
  const togglePair = () => {
    if (dual && last) chat(last.id)
    pair(!dual)
  }
  const panel = (page: WorkPage) => !data ? null : page === 'graph'
    ? <Evolution project={project} snapshot={data} onTask={showTask} />
    : page === 'files' ? <ProjectFiles project={project} cacheId={project.runtimeId} />
    : <Board project={project} snapshot={data} onTask={showTask} offline={offline} />
  return <div className="workbench-shell runtime-shell" data-sidebar-visible={visible} data-macos={desktop.macOS}>
    <aside className="project-sidebar" id="project-sidebar" hidden={!visible}>
      <SidebarResize>
        {desktop.macOS && <div className="window-controls" data-tauri-drag-region={desktop.dragRegion}>{toggle}</div>}
        <div className="sidebar-view">{sidebar}</div>
      </SidebarResize>
    </aside>
    <main className="workspace" data-session={!!session}>
      <header className="workspace-header" data-tauri-drag-region={desktop.dragRegion}>
        {(!desktop.macOS || !visible || compact) && toggle}
        {view.page === 'task' && <IconButton variant="ghost" aria-label={text.board} onClick={() => go({ page: workPage })}><ArrowLeft size={16} /></IconButton>}
        <div className="workspace-title"><strong>{title}</strong></div>
        <div className="workspace-controls">
          {wide && last && (view.page === 'chat' || workView) && <Tooltip content={dual ? work.closeSplit : work.split}>
            <IconButton variant="ghost" aria-label={dual ? work.closeSplit : work.split} aria-pressed={dual} onClick={togglePair}><Columns2 size={16}/></IconButton>
          </Tooltip>}
          {session && session.target === 'main' && <PreviewControls projectId={workspaceId} runtime />}
          {session && <Tooltip content={text.rename}><IconButton variant="ghost" aria-label={text.rename}
            onClick={() => { rename.reset(); setName(session.name) }}><Pencil size={15} /></IconButton></Tooltip>}
          {session && session.taskId && <Button variant="soft" onClick={() => showTask(session.taskId!)}>{text.task}</Button>}
        </div>
      </header>
      {tabs}
      {session && !expired && <SkillGuide open={()=>go({page:'skills'})} />}
      {offline && !expired && <div role="status">{text.offline}</div>}
      <ErrorBox error={create.error ?? snapshot.error} retry={refresh} />
      {session && models.data?.source === 'unconfigured' && <Button className="runtime-setup" variant="soft"
        onClick={() => go({ page: 'settings' })}>{text.model}</Button>}
      <div ref={mount} className="workspace-content">
        {expired ? <Button variant="soft" onClick={() => open(workspaceId)}>{text.unavailable}</Button> :
          !data ? snapshot.isPending && <Loading label={copy.connecting} /> :
          view.page === 'settings' || view.page === 'skills' ? <RuntimeSettings key={view.page} initial={view.page === 'skills' ? 'skills' : 'models'} project={project} snapshot={data} refresh={refresh} /> :
          view.page === 'requestLogs' ? <RequestLogs /> :
          view.page === 'knowledge' ? <ProjectKnowledge project={project} snapshot={data} go={go} /> :
          view.page === 'inbox' ? <Inbox project={project} snapshot={data} go={go} unread={pending} warning={readError}
            acknowledge={()=>{warn(!project.inbox.acknowledge(pending).saved);mark(value=>value+1)}} /> :
          view.page === 'task' ? <RuntimeTask revision={view.revision} project={project} snapshot={data} refresh={refresh} taskId={view.id}
            onSession={chat} onDelete={() => {deletion.reset(); setRemove(view.id)}} /> :
          <Panes projectId={project.id} scope={JSON.stringify([project.runtimeId, session?.id, view.page, workPage, paired])}
            conversation={session && <RuntimeChat
              messageId={view.page === 'chat' ? view.messageId : undefined} model={model} project={project} snapshot={data}
              refresh={refresh} sessionId={session.id} onTask={showTask} onNew={() => {if (!create.isPending) create.mutate()}}
              onModel={() => go({page:'settings'})} onSession={chat} />}>
            {(dual || workView) && panel(workPage)}
          </Panes>}
      </div>
    </main>
    <Dialog.Root open={drawer} onOpenChange={setDrawer}>
      <Dialog.Content className="project-dialog" maxWidth="390px" aria-describedby={undefined}>
        <div className="project-dialog-heading"><Dialog.Title>{copy.navigation}</Dialog.Title>
          <Dialog.Close><IconButton variant="ghost" aria-label={copy.close}><X size={18} /></IconButton></Dialog.Close></div>
        {sidebar}
      </Dialog.Content>
    </Dialog.Root>
    {remove && <Modal title={work.delete} onClose={() => {if (!deletion.isPending) setRemove(undefined)}}>
      <p>{data?.tasks.find(item=>item.id===remove)?.title} · {remove}</p>
      <p>{work.deleteHint}</p><ErrorBox error={deletion.error}/>
      <div className="dialog-actions">
        <Button variant="soft" disabled={deletion.isPending} onClick={()=>setRemove(undefined)}>{copy.cancel}</Button>
        <Button color="red" disabled={deletion.isPending} onClick={()=>deletion.mutate(remove)}>{work.delete}</Button>
      </div>
    </Modal>}
    {confirm && <Modal title={text.stopping} onClose={() => setConfirm(false)}>
      <p>{text.stopHint}</p><ErrorBox error={stop.error} />
      <div className="dialog-actions">
        <Button variant="soft" disabled={stop.isPending} onClick={() => setConfirm(false)}>{copy.cancel}</Button>
        <Button disabled={stop.isPending} onClick={() => stop.mutate()}>{text.stop}</Button>
      </div>
    </Modal>}
    {name !== undefined && session && <Modal title={text.rename} onClose={() => setName(undefined)}>
      <form className="form-stack" onSubmit={event => {
        event.preventDefault()
        if (name.trim() && !rename.isPending) rename.mutate({ id: session.id, value: name.trim() })
      }}>
        <TextField.Root autoFocus maxLength={100} aria-label={copy.sessionName} value={name} onChange={event => setName(event.target.value)} />
        <ErrorBox error={rename.error} />
        <Button type="submit" disabled={rename.isPending || !name.trim()}>{copy.save}</Button>
      </form>
    </Modal>}
  </div>
}

function Inbox({ project, snapshot, go, unread, acknowledge, warning }: { unread:string[]; acknowledge:()=>void; warning:boolean; project: EngineProject; snapshot: Snapshot; go: (view: View) => void }) {
  const [cursors, setCursors] = useState<string[]>([])
  const cursor = cursors.at(-1)
  const result = useQuery({
    queryKey: ['runtime-center', project.runtimeId, cursor],
    queryFn: ({ signal }) => project.messageCenter(cursor, signal),
  })
  const { refetch } = result
  useEffect(() => { void refetch() }, [refetch, snapshot.lastSeq])
  const data = result.data
  if (!data) return result.isPending ? <Loading /> : <ErrorBox error={result.error} retry={() => void refetch()} />
  const items = cursor ? data.history : [...data.pending, ...data.history]
  const next = data.nextCursor

  return <div className="runtime-board">
    {!!unread.length && <Button variant="soft" onClick={acknowledge}>{work.read}</Button>}
    {warning && <p role="alert">{work.readError}</p>}
    {!items.length && <p>{text.noMessages}</p>}
    <section>
      {items.map(item => <Button key={item.id} variant="ghost" onClick={() => {
        const target = project.inbox.destination(item)
        go(target.kind === 'review' ? { page: 'task', id: target.taskId, revision: target.revision }
          : { page: 'chat', id: target.sessionId, messageId: target.messageId })
      }}>
        <span>{unread.includes(item.id) && '• '}{item.sessionName} · {item.summary}</span>
        {item.pending && <small>{text.pending}</small>}
      </Button>)}
    </section>
    {cursor && <Button variant="soft" onClick={() => setCursors(cursors.slice(0, -1))}>{text.previous}</Button>}
    {next && <Button variant="soft" onClick={() => setCursors([...cursors, next])}>{text.next}</Button>}
  </div>
}
