import { Button, DropdownMenu, IconButton, TextField, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Bell, Columns2, Ellipsis, MessageSquare, PanelsTopLeft, Pencil, Plus, Settings2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../engine'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading, Modal } from '../../shared/ui/ui'
import { PreviewControls } from '../previews/PreviewControls'
import { SessionList } from '../runtime/chat/session-list'
import { activeMain } from './session-navigation'
import { Board } from '../runtime/board'
import { ProjectKnowledge } from '../knowledge/workspace-knowledge'
import { ProjectFiles } from '../runtime/views/files'
import { Panes } from '../runtime/views/panes'
import { Evolution } from '../runtime/views/evolution'
import { RuntimeChat } from '../runtime/chat'
import { useAlerts } from '../runtime/settings/alerts'
import { ProjectSettings } from '../runtime/settings'
import { RuntimeTask } from '../runtime/task'
import { useRuntime } from '../runtime/use-runtime'
import { runtime as text, work } from '../runtime/zh-CN'
import { readLayout, saveLayout, type WorkPage, type WorkspaceView as View } from '../runtime/views/navigation'
import { SkillGuide } from '../runtime/settings/skill-guide'
import { PanelButtons, WorkspaceHeader } from './workspace-header'
import '../runtime/runtime.css'

export type Destination = { project: EngineProject; workspaceId: string; view: View }
type Props = {
  destination: Destination
  projectName: string
  toggle: ReactNode
  chooseProject: () => void
  manage: () => void
  library: () => void
  tabs: ReactNode
  open: (id: string) => void
  navigate: (view: View) => void
}

export function ProjectContent({ destination, projectName, toggle, chooseProject, manage, library, tabs, open, navigate }: Props) {
  const [dialog, setDialog] = useState<'sessions' | 'settings'>()
  const { project, workspaceId, view } = destination
  const { snapshot, refresh, offline, expired } = useRuntime(project)
  const data = snapshot.data
  const [name, setName] = useState<string>()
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
  const title = session ? session.name : task ? task.title : view.page === 'knowledge' ? copy.knowledgeBase
    : view.page === 'inbox' ? text.inbox : view.page === 'files' ? work.files : view.page === 'graph' ? work.graph : text.board
  const models = useQuery({
    queryKey: ['runtime-settings', project.id, project.runtimeId, 'models'],
    queryFn: ({ signal }) => project.models.settings(signal),
    enabled: !!session && !expired,
  })
  const role = session && session.target === 'task' ? 'taskLead' : 'main'
  const model = models.data?.source === 'unconfigured' ? null : models.data?.effective[role].model?.replace(/^[^/]+\//, '')
  function go(next: View) {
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
  const rename = useMutation({
    mutationFn: ({ id, value }: { id: string; value: string }) => project.session(id).rename(value),
    onSuccess: () => { refresh(); setName(undefined) },
  })
  const togglePair = () => {
    if (dual && last) chat(last.id)
    pair(!dual)
  }
  const panel = (page: WorkPage) => !data ? null : page === 'graph'
    ? <Evolution project={project} snapshot={data} onTask={showTask} />
    : page === 'files' ? <ProjectFiles project={project} cacheId={project.runtimeId} />
    : <Board project={project} snapshot={data} onTask={showTask} offline={offline} />
  const activePage = dual || workView ? workPage : null
  return <>
    <WorkspaceHeader toggle={toggle} title={title} projectName={projectName} chooseProject={chooseProject}>
      {session?.target === 'main' && <PreviewControls projectId={workspaceId} runtime />}
      {!session && last && <Tooltip content={work.chat}>
        <IconButton variant="ghost" aria-label={work.chat} onClick={() => chat(last.id)}><MessageSquare size={16} /></IconButton>
      </Tooltip>}
      <PanelButtons active={activePage === 'graph' ? 'evolution' : activePage} toggle={panel => {
        const page = panel === 'evolution' ? 'graph' : panel
        if (page === activePage && last) {
          pair(false)
          chat(last.id)
        } else go({ page })
      }} />
      {!session && <Tooltip content={copy.newSession}>
        <IconButton variant="ghost" aria-label={copy.newSession} disabled={expired || create.isPending}
          onClick={() => create.mutate()}><Plus size={19} /></IconButton>
      </Tooltip>}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          <IconButton variant="ghost" aria-label={text.actions}><Ellipsis size={18} /></IconButton>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          <DropdownMenu.Item onSelect={() => setDialog('sessions')}><MessageSquare size={15} />{text.sessions}</DropdownMenu.Item>
          {session && <DropdownMenu.Item onSelect={() => { rename.reset(); setName(session.name) }}>
            <Pencil size={15} />{text.rename}
          </DropdownMenu.Item>}
          {session?.taskId && <DropdownMenu.Item onSelect={() => showTask(session.taskId!)}>{text.task}</DropdownMenu.Item>}
          {wide && last && (view.page === 'chat' || workView) && <DropdownMenu.Item onSelect={togglePair}>
            <Columns2 size={15} />{dual ? work.closeSplit : work.split}
          </DropdownMenu.Item>}
          <DropdownMenu.Item onSelect={() => go({ page: 'inbox' })}>
            <Bell size={15} />{text.inbox}{pending.length > 0 && <small>{pending.length}</small>}
          </DropdownMenu.Item>
          <DropdownMenu.Item onSelect={() => setDialog('settings')}><Settings2 size={15} />{text.settings}</DropdownMenu.Item>
          <DropdownMenu.Item onSelect={manage}><PanelsTopLeft size={15} />{work.projects}</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </WorkspaceHeader>
    {tabs}
    {session && !expired && <SkillGuide open={library} />}
    {offline && !expired && <div role="status">{text.offline}</div>}
    <ErrorBox error={create.error ?? snapshot.error} retry={refresh} />
    <div ref={mount} className="workspace-content">
      {expired ? <Button variant="soft" onClick={() => open(workspaceId)}>{text.unavailable}</Button> :
        !data ? snapshot.isPending && <Loading label={copy.connecting} /> :
        view.page === 'knowledge' ? <ProjectKnowledge project={project} snapshot={data} go={go} /> :
        view.page === 'inbox' ? <Inbox project={project} snapshot={data} go={go} unread={pending} warning={readError}
          acknowledge={()=>{warn(!project.inbox.acknowledge(pending).saved);mark(value=>value+1)}} /> :
        view.page === 'task' ? <RuntimeTask revision={view.revision} project={project} snapshot={data} refresh={refresh} taskId={view.id}
          onSession={chat} onDelete={() => {deletion.reset(); setRemove(view.id)}} /> :
        <Panes projectId={project.id} scope={JSON.stringify([project.runtimeId, session?.id, view.page, workPage, paired])}
          conversation={session && <RuntimeChat
            messageId={view.page === 'chat' ? view.messageId : undefined} model={model} project={project} snapshot={data}
            refresh={refresh} sessionId={session.id} onTask={showTask} onNew={() => {if (!create.isPending) create.mutate()}}
            onModel={() => setDialog('settings')} onSession={chat} />}>
          {(dual || workView) && panel(workPage)}
        </Panes>}
    </div>
    {dialog === 'sessions' && data && <Modal title={text.sessions} onClose={() => setDialog(undefined)}>
      <div className="runtime-resume">
        <ErrorBox error={archive.error} />
        <SessionList sessions={data.sessions} busy={data.busySessionIds} active={session?.id}
          onSession={id => { setDialog(undefined); chat(id) }} {...archiveProps} />
      </div>
    </Modal>}
    {dialog === 'settings' && data && <Modal title={text.settings} className="project-settings-dialog" onClose={() => setDialog(undefined)}>
      <ProjectSettings project={project} snapshot={data} refresh={refresh} />
    </Modal>}
    {remove && <Modal title={work.delete} onClose={() => {if (!deletion.isPending) setRemove(undefined)}}>
      <p>{data?.tasks.find(item=>item.id===remove)?.title} · {remove}</p>
      <p>{work.deleteHint}</p><ErrorBox error={deletion.error}/>
      <div className="dialog-actions">
        <Button variant="soft" disabled={deletion.isPending} onClick={()=>setRemove(undefined)}>{copy.cancel}</Button>
        <Button color="red" disabled={deletion.isPending} onClick={()=>deletion.mutate(remove)}>{work.delete}</Button>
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
  </>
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
