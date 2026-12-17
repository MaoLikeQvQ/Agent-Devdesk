import { Button as AnimatedButton } from '@animate-ui/react/primitives/buttons/button'
import { Button, Dialog, IconButton, Theme, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, Boxes, Columns3, FolderClosed, FolderTree, GitBranch, Home, MessageSquare, PanelLeft, Plus, Settings2, X } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { RuntimeWorkspace, type Destination } from '../runtime'
import { readLayout, readProjectTabs, restoredView, saveProjectTabs } from '../runtime/views/navigation'
import { ProjectManager, ProjectTabs, projectUrl } from '../runtime/views/projects'
import { SkillLibrary } from '../runtime/settings/skills'
import { runtime as labels, work } from '../runtime/zh-CN'
import { ApiError, api } from '../../shared/api/client'
import { useTaskEvents } from '../../shared/api/task-events'
import { activeStatuses } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { desktop, watchWindowDrag } from '../../shared/platform/desktop'
import { PanelRight } from '../../shared/ui/animate-ui/panel-right'
import { SunMoon } from '../../shared/ui/animate-ui/sun-moon'
import { ErrorBox, Loading, Modal } from '../../shared/ui/ui'
import { Conversation } from '../session/conversation'
import { useDrafts } from '../session/drafts'
import { Settings, SettingsNavigation } from '../settings/settings'
import { SkillsPage } from '../skills/skills-page'
import { KnowledgePage } from '../knowledge/knowledge-page'
import { SessionEvolutionPanel, SessionFilesPanel } from './session-inspector'
import { TaskDetails } from '../task-detail/task-detail'
import { ProjectForm } from '../project-setup/project-form'
import { TaskBoard } from '../task-board/task-board'
import { ChatWindow } from '../session/chat-window'
import { MainConversation } from '../session/main-conversation'
import { ProjectSidebar } from './project-sidebar'
import { SidebarResize } from './sidebar-resize'
import { useTheme } from './theme'
import { useUi, type SettingsTab } from './workbench-state'
import { WorkspaceHome } from './workspace-home'

function handleContextMenu(event: MouseEvent) {
  if (event.defaultPrevented) return
  const target = event.target
  if (target instanceof Element && target.closest('input, textarea, .cm-content')) return
  if (target instanceof HTMLElement && target.isContentEditable) return

  // Keep Copy available on selected messages and logs, even when the text is read-only.
  const selection = window.getSelection()
  if (selection?.rangeCount && !selection.isCollapsed) {
    const rects = selection.getRangeAt(0).getClientRects()
    if (Array.from(rects).some(rect => event.clientX >= rect.left && event.clientX <= rect.right &&
      event.clientY >= rect.top && event.clientY <= rect.bottom)) return
  }
  event.preventDefault()
}

export function Workbench() {
  useEffect(watchWindowDrag, [])
  const ui = useUi()
  const { theme, toggle } = useTheme()
  const reduceMotion = useReducedMotion()
  const client = useQueryClient()
  const [modal, setModal] = useState<'project' | 'choose'>()
  const [nativeDrop, setNativeDrop] = useState<{ path?: string }>()
  const [nativeDragging, setNativeDragging] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [sidePanel, setSidePanel] = useState<'board' | 'evolution' | 'files' | null>(null)
  const toggleSidePanel = (target: 'board' | 'evolution' | 'files') => {
    ui.set({ panelOpen: false })
    setSidePanel(current => current === target ? null : target)
  }
  const [sessionSidebar, setSessionSidebar] = useState(() => window.innerWidth >= 1230)
  const creating = useRef(false)
  const [manager, showManager] = useState(false)
  const [library, showLibrary] = useState(false)
  const [tabs, setTabs] = useState(readProjectTabs)
  useEffect(() => saveProjectTabs(tabs), [tabs])
  const [destination, setDestination] = useState<Destination>()
  const [restoreId, setRestoreId] = useState(() => new URL(location.href).searchParams.get('project'))
  const [stopped, setStopped] = useState(false)
  function activate(next: Destination) {
    setDestination(next)
    setTabs(list => list.includes(next.workspaceId) ? list : [...list, next.workspaceId])
    ui.selectProject(next.workspaceId)
    setStopped(false)
    if (!desktop.available()) history.replaceState(null, '', projectUrl(next.workspaceId))
  }
  const runtimes = useQuery({
    queryKey: ['project-runtimes'], queryFn: ({ signal }) => api.engine.projects(signal),
    refetchInterval: 12000,
  })
  const activePaths = new Set(runtimes.data?.filter(item => item.runtimeId).map(item => item.path))
  const enter = useMutation({
    mutationFn: async ({ id, startNew, taskId }: { id: string; startNew: boolean; taskId?: string }) => {
      const summary = await api.engine.openFromWorkspace(id).catch(error => {
        if (!taskId && error instanceof ApiError && error.code === 'PROJECT_FOLDER_ONLY') return null
        throw error
      })
      if (!summary) return null
      const project = api.engine.project(summary)
      if (taskId) return { project, workspaceId: id, view: { page: 'task' as const, id: taskId } }
      const snapshot = await project.snapshot()
      if (!startNew && readLayout(project.id).chat) {
        return { project, workspaceId:id, view:restoredView(project.id, snapshot.sessions) }
      }
      const main = snapshot.sessions.filter(item => item.target === 'main' && !item.archived)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
      // The runtime creates one empty Main when a project first starts.
      const reuse = main && (!startNew || !main.sdkSessionFile && !main.pendingQuestionId &&
        !main.pendingProposal && !snapshot.busySessionIds.includes(main.id) &&
        !(await project.session(main.id).messages()).length &&
        !useDrafts.getState()['runtime/' + project.id + '/' + main.id])
      const session = reuse ? main : await project.createSession()
      return { project, workspaceId: id, view: { page: 'chat' as const, id: session.id } }
    },
    onSuccess: (next, { id, startNew }) => {
      if (!next) return openFolderSession(id, startNew)
      activate(next)
    },
    onSettled: () => { void runtimes.refetch() },
  })
  function openProject(id: string, startNew = false, taskId?: string) {
    if (enter.isPending) return
    setRestoreId(null)
    showManager(false)
    setSidebarOpen(false)
    enter.mutate({ id, startNew, taskId })
  }
  function leaveRuntime() {
    if (!desktop.available()) history.replaceState(null, '', projectUrl())
    setDestination(undefined)
    ui.selectProject(null)
    void runtimes.refetch()
    void snapshot.refetch()
  }
  const [compact, setCompact] = useState(() => window.innerWidth <= 700)
  const snapshot = useQuery({
    queryKey: ['snapshot'],
    queryFn: ({ signal }) => api.snapshot(signal),
    refetchInterval: (query) => query.state.data?.busySessionIds?.length || query.state.data?.tasks.some((task) => activeStatuses.includes(task.status)) ? 1900 : 6500,
  })
  useTaskEvents(snapshot.isSuccess)
  const model = snapshot.data
  useEffect(() => {
    if (!model) return
    const current = useUi.getState()
    if (current.projectId && !model.projects.some(item => item.id === current.projectId)) {
      current.selectProject(null)
    } else if (current.detail && !model.tasks.some(item => item.id === current.detail?.id)) {
      current.set({ detail: null, panelOpen: false })
    }
  }, [model])
  const projects = model?.projects ?? []
  // Neither refreshing the URL nor closing another tab may restart a stopped project.
  useEffect(() => {
    const id = restoreId
    if (!id || !model || !runtimes.data) return
    const owner = model.projects.find(item => item.id === id)
    const summary = runtimes.data.find(item => item.path === owner?.path)
    if (!summary?.runtimeId || summary.status !== 'running') {
      setRestoreId(null)
      setStopped(true)
      showManager(true)
      return
    }
    const reader = api.engine.project(summary)
    const request = new AbortController()
    void reader.snapshot(request.signal).then(data => {
      if (request.signal.aborted) return
      setRestoreId(null)
      activate({ project: reader, workspaceId: id, view: restoredView(reader.id, data.sessions) })
    }).catch(() => {
      if (request.signal.aborted) return
      setRestoreId(null)
      setStopped(true)
      showManager(true)
    })
    return () => request.abort()
  }, [model, runtimes.data, restoreId])
  const tabProjects = tabs.flatMap(id => projects.filter(p => p.id === id))
  function closeTab(id: string, switchToNext = true) {
    const others = tabProjects.filter(p => p.id !== id)
    setTabs(others.map(p => p.id))
    if (destination?.workspaceId !== id) return
    leaveRuntime()
    const next = others.findLast(item => activePaths.has(item.path))
    if (switchToNext && next) setRestoreId(next.id)
  }
  const project = projects.find((item) => item.id === ui.projectId)
  const allTasks = [...(model?.tasks ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const tasks = allTasks.filter((task) => !ui.projectId || ui.projectId === task.projectId)
  const sessions = model?.sessions ?? []
  const session = sessions.find(item => item.id === ui.sessionId)
  const mainSessions = sessions.filter(item => item.target === 'main').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const emptyIds = new Set(model?.emptySessionIds)
  // Only reuse untouched project blanks. Explicitly restored and ungrouped chats stay visible.
  const unused = (item: typeof mainSessions[number]) => {
    const draft = useDrafts.getState()[item.id]
    return item.projectId !== null && item.archived === undefined && !item.nameIsManual && emptyIds.has(item.id)
      && !item.preferences?.connectionId && !item.preferences?.thinkingLevel && !draft?.text && !draft?.files.length
  }
  const selected = tasks.find(task => task.id === (ui.detail?.id ?? session?.taskId))
  const taskSession = selected && sessions.find(item => item.taskId === selected.id)
  const panelOpen = !!selected && ui.panelOpen
  const detailProject = projects.find((item) => item.id === selected?.projectId)
  const settings = ui.view === 'settings'
  const skillsView = ui.view === 'skills'
  const knowledgeView = ui.view === 'knowledge'
  const fullPageView = skillsView || knowledgeView
  const status = snapshot.isError ? 'offline' : snapshot.isPending ? 'connecting' : 'online'
  const panelToggle = useRef<HTMLButtonElement>(null)
  const boardHeading = useRef<HTMLHeadingElement>(null)
  const addProject = useCallback(() => { setSidebarOpen(false); setNativeDrop(undefined); setModal('project') }, [])
  const openSettings = useCallback((settingsTab: SettingsTab = 'model') => {
    setSidebarOpen(false)
    useUi.setState({ view: 'settings', settingsTab })
  }, [])
  const backToWorkspace = () => {
    setSidebarOpen(false)
    ui.set({ view: 'workspace' })
  }
  useEffect(() => {
    if (!desktop.available()) return
    document.addEventListener('contextmenu', handleContextMenu)
    return () => document.removeEventListener('contextmenu', handleContextMenu)
  }, [])
  useEffect(() => {
    const query = window.matchMedia('(max-width: 700px)')
    const update = () => setCompact(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    if (!desktop.available()) return
    let active = true
    const listening = desktop.onFolderDrop((event) => {
      if (!active || modal === 'choose') return
      if (modal === 'project') setNativeDragging(event.type === 'enter' || event.type === 'over')
      if (!modal && !sidebarOpen) {
        const position = event.type === 'leave' ? null : event.position
        const target = position && document.elementFromPoint(position.x / devicePixelRatio, position.y / devicePixelRatio)?.closest('.composer')
        document.querySelectorAll('.composer').forEach(form => form.toggleAttribute('data-dragging', form === target && event.type !== 'drop'))
        if (event.type === 'drop' && target) {
          target.dispatchEvent(new CustomEvent('attachment-drop', { detail: event.paths }))
          return
        }
      }
      if (event.type !== 'drop') return
      if (!modal && !sidebarOpen && document.querySelector('[role="dialog"][data-state="open"]')) return
      setSidebarOpen(false)
      setModal('project')
      setNativeDrop({ path: event.paths.length === 1 ? event.paths[0] : undefined })
    }).catch(() => {
      if (active) setNativeDragging(false)
    })
    function handleOpen(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.shiftKey || event.altKey) return
      if (!(event.metaKey || event.ctrlKey)) return
      const key = event.key.toLowerCase()
      if (key !== 'o' && key !== ',') return
      event.preventDefault()
      if (modal || document.querySelector('[role="dialog"][data-state="open"]')) return
      if (key === 'o') addProject()
      else if (destination) setDestination({ ...destination, view: { page: 'settings' } })
      else openSettings()
    }
    window.addEventListener('keydown', handleOpen)
    return () => {
      active = false
      window.removeEventListener('keydown', handleOpen)
      void listening.then((unlisten) => unlisten?.())
    }
  }, [addProject, modal, openSettings, sidebarOpen, destination])
  const create = useMutation({
    mutationFn: api.createSession,
    onSuccess: async next => {
      await client.invalidateQueries({ queryKey: ['snapshot'] })
      ui.selectSession(next.id, next.projectId)
    },
    onSettled: () => { creating.current = false },
  })
  const addProjectSession = (id: string | null) => {
    if (creating.current || enter.isPending) return
    setSidebarOpen(false)
    setModal(undefined)
    if (id !== null) {
      const selected = projects.find(item => item.id === id)
      if (selected && activePaths.has(selected.path)) return openProject(id, true)
      return openFolderSession(id, true)
    }
    creating.current = true
    create.mutate(null)
  }
  const chooseSession = () => {
    if (!projects.length) return addProjectSession(null)
    setSidebarOpen(false)
    setModal('choose')
  }
  function openFolderSession(targetId: string, startNew = false) {
    enter.reset()
    if (!desktop.available()) history.replaceState(null, '', projectUrl())
    setDestination(undefined)
    const folderSessions = mainSessions.filter(item => item.projectId === targetId && !item.archived)
    const existing = startNew ? folderSessions.find(unused) : folderSessions.find(item => !unused(item)) ?? folderSessions[0]
    if (existing) {
      ui.selectSession(existing.id, targetId)
      if (existing.id === ui.sessionId) document.querySelector<HTMLTextAreaElement>('.main-conversation textarea')?.focus()
      return
    }
    creating.current = true
    create.mutate(targetId)
  }
  const addSession = () => (session || ui.projectId) ? addProjectSession(ui.projectId) : chooseSession()
  const sessionLayout = !!session?.projectId && !!sidePanel && !settings && !fullPageView
  const visible = sessionLayout ? sessionSidebar : sidebarVisible
  const toggleSidebar = () => {
    if (compact) setSidebarOpen(true)
    else if (sessionLayout) setSessionSidebar(!sessionSidebar)
    else setSidebarVisible(!sidebarVisible)
  }
  const close = () => { setModal(undefined); setNativeDrop(undefined); setNativeDragging(false) }
  const closeTaskPanel = () => {
    ui.set({ panelOpen: false })
    if (session) panelToggle.current?.focus()
    else requestAnimationFrame(() => boardHeading.current?.focus())
  }

  const sidebarLabel = !compact && visible ? copy.hideSidebar : copy.showSidebar
  const sidebarInTitleBar = desktop.macOS && visible && !compact
  const sidebarToggle = <Tooltip content={sidebarLabel}>
    <IconButton type="button" variant="ghost" className="sidebar-toggle" aria-label={sidebarLabel} aria-controls={compact ? undefined : 'project-sidebar'} onClick={toggleSidebar}><PanelLeft size={19} /></IconButton>
  </Tooltip>
  const sidebarFooter = <footer className="sidebar-footer">
    <Button type="button" variant="ghost" className="sidebar-row" aria-keyshortcuts={desktop.available() ? 'Meta+, Control+,' : undefined} onClick={() => openSettings()}><Settings2 size={17} /><span>{copy.settings}</span></Button>
    <span className={'service-status service-' + status} aria-label={copy[status]} title={copy[status]} role="status" />
    <Tooltip content={theme === 'dark' ? copy.lightTheme : copy.darkTheme}>
      <AnimatedButton type="button" className="animated-icon-button" tapScale={0.94} aria-label={theme === 'dark' ? copy.lightTheme : copy.darkTheme} onClick={toggle}>
        <SunMoon size={19} aria-hidden="true" animateOnHover={!reduceMotion} />
      </AnimatedButton>
    </Tooltip>
  </footer>
  const sidebarProps = {
    projects, sessions: sessions.filter(item => item.target === 'task' || item.id === ui.sessionId || !unused(item))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), busySessionIds: model?.busySessionIds ?? [],
    addProject, addSession: chooseSession, addProjectSession, openProject, activePaths, footer: sidebarFooter,
    openSkills: () => {
      setSidebarOpen(false)
      useUi.setState({ view: 'skills', detail: null, panelOpen: false })
    },
    openKnowledge: () => {
      setSidebarOpen(false)
      useUi.setState({ view: 'knowledge', detail: null, panelOpen: false })
    },
    openProjectSettings: (id: string) => {
      if (id !== ui.projectId) ui.selectProject(id)
      openSettings('globalRoles')
    },
  }

  return <Theme appearance={theme} accentColor="gray" grayColor="slate" radius="large" className="workbench-theme">
    {destination ? <RuntimeWorkspace key={destination.project.runtimeId} destination={destination}
      projects={projects} compact={compact} back={leaveRuntime} open={openProject} manage={()=>showManager(true)}
      tabs={<ProjectTabs projects={tabProjects} active={destination.workspaceId} open={openProject} remove={closeTab} />}
      navigate={view => setDestination(current => current?.project === destination.project ? { ...current, view } : current)} /> :
    <div className="workbench-shell" data-sidebar-visible={visible} data-macos={desktop.macOS}>
      <aside className="project-sidebar" id="project-sidebar" hidden={!visible}>
        <SidebarResize>
          {desktop.macOS && <div className="window-controls" data-tauri-drag-region={desktop.dragRegion}>
            {!settings && sidebarToggle}
          </div>}
          <div className="sidebar-view" hidden={settings}><ProjectSidebar {...sidebarProps} /></div>
          {settings && <SettingsNavigation onBack={backToWorkspace} />}
        </SidebarResize>
      </aside>
      {settings && <main className="workbench-settings">
        {(compact || !sidebarVisible) && <header className="workspace-header settings-shell-header" data-tauri-drag-region={desktop.dragRegion}>
          {sidebarToggle}<Button variant="ghost" color="gray" onClick={backToWorkspace}>{copy.settingsBack}</Button>
        </header>}
        {model ? <Settings snapshot={model} theme={theme} toggleTheme={toggle} /> : snapshot.isError
          ? <ErrorBox error={snapshot.error} retry={() => void snapshot.refetch()} />
          : <Loading label={copy.connecting} />}
      </main>}
      <div hidden={settings} className={'work-area' + (panelOpen && !fullPageView ? ' with-board' : '')}>
        <main className="workspace" data-session={!!session && !fullPageView}>
          <header className="workspace-header" data-tauri-drag-region={desktop.dragRegion}>
            {!sidebarInTitleBar && sidebarToggle}
            {skillsView
              ? <div className="workspace-title"><Boxes size={18} /><strong>{copy.skills}</strong></div>
              : knowledgeView
                ? <div className="workspace-title"><BookOpen size={18} /><strong>{copy.knowledgeBase}</strong></div>
              : <>
                <div className="workspace-title">{!session && <Home size={20} />}<strong>{session?.name ?? copy.home}</strong></div>
                <Button type="button" variant="soft" color="gray" className="workspace-project" onClick={() => setSidebarOpen(true)}>
                  {session?.projectId === null
                    ? <><MessageSquare size={15} /><span>{copy.ungrouped}</span></>
                    : <><FolderClosed size={15} /><span>{project?.name ?? copy.allProjects}</span></>}
                </Button>
                <div className="workspace-controls">
                  {!session && <Button variant="soft" size="1" onClick={()=>showManager(true)}>{work.projects}</Button>}
                  {!session && <Button variant="soft" size="1" onClick={()=>showLibrary(true)}>{work.library}</Button>}
                  {session?.projectId && <div className="workspace-side-group" role="group" aria-label={copy.board}>
                    <Tooltip content={sidePanel === 'board' ? copy.closeBoard : copy.openBoard}>
                      <IconButton type="button" variant="ghost" aria-label={sidePanel === 'board' ? copy.closeBoard : copy.openBoard}
                        aria-pressed={sidePanel === 'board'} onClick={() => toggleSidePanel('board')}>
                        <Columns3 size={16} />
                      </IconButton>
                    </Tooltip>
                    <Tooltip content={sidePanel === 'evolution' ? copy.closeEvolution : copy.openEvolution}>
                      <IconButton type="button" variant="ghost" aria-label={sidePanel === 'evolution' ? copy.closeEvolution : copy.openEvolution}
                        aria-pressed={sidePanel === 'evolution'} onClick={() => toggleSidePanel('evolution')}>
                        <GitBranch size={16} />
                      </IconButton>
                    </Tooltip>
                    <Tooltip content={sidePanel === 'files' ? copy.closeProjectFiles : copy.openProjectFiles}>
                      <IconButton type="button" variant="ghost" aria-label={sidePanel === 'files' ? copy.closeProjectFiles : copy.openProjectFiles}
                        aria-pressed={sidePanel === 'files'} onClick={() => toggleSidePanel('files')}>
                        <FolderTree size={16} />
                      </IconButton>
                    </Tooltip>
                  </div>}
                  {session && <Tooltip content={copy.newSession}><IconButton type="button" variant="ghost" aria-label={copy.newSession} onClick={addSession}><Plus size={19} /></IconButton></Tooltip>}
                  {selected && <Tooltip content={panelOpen ? copy.hideTaskDetails : copy.showTaskDetails}>
                    <AnimatedButton ref={panelToggle} type="button" className="animated-icon-button" tapScale={0.94} aria-controls="task-panel" aria-expanded={panelOpen}
                      aria-label={panelOpen ? copy.hideTaskDetails : copy.showTaskDetails} onClick={() => ui.set({ panelOpen: !panelOpen })}>
                      <PanelRight size={19} aria-hidden="true" animateOnHover={!reduceMotion} />
                    </AnimatedButton>
                  </Tooltip>}
                </div>
              </>}
          </header>
          <div className="workspace-content">
            <ErrorBox error={create.error} />
            {snapshot.isPending && <Loading label={copy.connecting} />}
            {snapshot.isError && <ErrorBox error={snapshot.error} retry={() => void snapshot.refetch()} />}
            {model && (skillsView
              ? <SkillsPage skills={model.skills} projects={projects} />
              : knowledgeView
                ? <KnowledgePage projects={projects} initialProjectId={ui.projectId} />
              : session ? <ChatWindow board={session?.projectId && sidePanel && !panelOpen && (
                sidePanel === 'board'
                  ? <TaskBoard tasks={tasks} projects={projects} showProject={false}
                      awaitingAnswerTaskIds={model.awaitingAnswerTaskIds ?? []} openTask={ui.openTask} headingRef={boardHeading} embedded />
                  : sidePanel === 'evolution'
                    ? <SessionEvolutionPanel tasks={tasks} project={project ?? projects.find(p => p.id === session.projectId)} openTask={ui.openTask} addSession={addSession} />
                    : <SessionFilesPanel project={project ?? projects.find(p => p.id === session.projectId)} />
              )}>
              {session.target === 'main' ? <MainConversation key={session.id} id={session.id} tasks={tasks} openTask={ui.openTask}
                  openLead={id => {
                    const target = sessions.find(item => item.taskId === id)
                    if (target) ui.selectSession(target.id, target.projectId)
                    else ui.openTask(id, 'execution')
                  }}
                  awaiting={model.awaitingAnswerTaskIds ?? []} connections={model.connections} openModels={() => openSettings('model')} />
                : <Conversation key={session.id} id={session.taskId} openDetails={() => ui.openTask(session.taskId)}
                  onOrigin={selected?.originMainSessionId ? () => ui.selectSession(selected.originMainSessionId!, selected.projectId) : undefined} />}
            </ChatWindow>
              : <WorkspaceHome tasks={tasks} projects={projects} usage={model.usage} showProject={!ui.projectId} awaitingAnswerTaskIds={model.awaitingAnswerTaskIds ?? []} openTask={ui.openTask} boardHeading={boardHeading} />)}
          </div>
        </main>
        <aside className="task-panel" id="task-panel" hidden={!panelOpen || fullPageView} aria-label={copy.taskSections}>
          <motion.div className="task-panel-content" initial={false}
            animate={panelOpen ? { opacity: 1, x: 0 } : { opacity: 0, x: reduceMotion ? 0 : 8 }}
            transition={{ duration: reduceMotion ? 0 : 0.16 }}>
            {selected && <TaskDetails key={selected.id} id={selected.id} project={detailProject} initialTab={ui.detail?.tab}
              onBack={closeTaskPanel}
              onOpenSession={taskSession && taskSession.id !== session?.id ? () => ui.selectSession(taskSession.id, selected.projectId) : undefined} />}
          </motion.div>
        </aside>
      </div>

      <Dialog.Root open={sidebarOpen} onOpenChange={setSidebarOpen}>
        <Dialog.Content className="project-dialog" maxWidth="390px" aria-describedby={undefined}>
          <div className="project-dialog-heading"><Dialog.Title>{settings ? copy.settings : copy.projects}</Dialog.Title>
            <Dialog.Close><IconButton type="button" variant="ghost" aria-label={copy.close}><X size={19} /></IconButton></Dialog.Close>
          </div>
          {settings ? <SettingsNavigation onBack={backToWorkspace} onChoose={() => setSidebarOpen(false)} />
            : <ProjectSidebar {...sidebarProps} onChoose={() => setSidebarOpen(false)} />}
        </Dialog.Content>
      </Dialog.Root>
    </div>}
      {manager && <ProjectManager projects={projects} runtimes={runtimes.data ?? []} current={destination?.workspaceId}
        close={() => {showManager(false);setStopped(false)}} open={openProject} error={runtimes.error ?? (stopped ? work.stopped : null)}
        add={() => {showManager(false);addProject()}} stopped={id => closeTab(id,false)} />}
      {library && <Modal title={work.library} className="skill-library-modal" onClose={() => showLibrary(false)}>
        <div className="skill-library-body"><SkillLibrary refresh={()=>void snapshot.refetch()} /></div>
      </Modal>}
      {enter.isPending && <Modal title={labels.opening} onClose={() => {}}><Loading /></Modal>}
      {enter.isError && <Modal title={labels.open} onClose={enter.reset}>
        <ErrorBox error={enter.error} retry={() => enter.mutate(enter.variables)} />
        {enter.error instanceof ApiError && enter.error.code === 'PROJECT_ROOT' && <div className="form-stack">
          <p>{labels.legacyHint}</p>
          <Button onClick={() => openFolderSession(enter.variables.id, enter.variables.startNew)}>{labels.legacy}</Button>
        </div>}
      </Modal>}
      {modal === 'project' && <ProjectForm close={close} nativeDrop={nativeDrop} nativeDragging={nativeDragging} onCreated={created => {
        close()
        void snapshot.refetch()
        openFolderSession(created.id, true)
      }} />}
      {modal === 'choose' && <Modal title={copy.chooseSessionProject} onClose={close}>
        <div className="form-stack">
          <Button variant="soft" onClick={() => addProjectSession(null)}><MessageSquare size={16} />{copy.newUngrouped}</Button>
          {projects.map(item => <Button key={item.id} variant="soft" title={item.path} onClick={() => addProjectSession(item.id)}>
          <FolderClosed size={16} />{item.name}</Button>)}</div>
      </Modal>}
  </Theme>
}
