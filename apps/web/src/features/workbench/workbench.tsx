import { Button as AnimatedButton } from '@animate-ui/react/primitives/buttons/button'
import { Button, Dialog, IconButton, Theme, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, BookOpen, Boxes, Home, PanelLeft, Settings2, X } from 'lucide-react'
import { SessionChangeHost } from '../session/session-changes'
import { ReplyFileHost } from '../session/reply-files'
import { motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ProjectContent, type Destination } from './project-content'
import { PanelButtons, WorkspaceHeader, type Panel } from './workspace-header'
import { readLayout, readProjectTabs, rememberKnowledge, restoredView, restoringKnowledge, saveProjectTabs } from '../runtime/views/navigation'
import { ProjectManager, ProjectTabs, projectUrl } from '../runtime/views/projects'
import { SkillLibrary } from '../runtime/settings/skills'
import { runtime as labels, work } from '../runtime/zh-CN'
import { ApiError, api } from '../../shared/api/client'
import { WorkbenchStartupError } from '../../shared/api/startup-connection'
import { useTaskEvents } from '../../shared/api/task-events'
import { activeStatuses } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { desktop, watchWindowDrag } from '../../shared/platform/desktop'
import { PanelRight } from '../../shared/ui/animate-ui/panel-right'
import { SunMoon } from '../../shared/ui/animate-ui/sun-moon'
import { ErrorBox, Loading, Modal } from '../../shared/ui/ui'
import { Conversation } from '../session/conversation'
import { useDrafts } from '../session/drafts'
import { pathCopy } from '../session/path-zh-CN'
import { Settings, SettingsNavigation } from '../settings/settings'
import { TaskTrashDialog } from '../settings/task-trash'
import { taskTrashGroups } from '../task-board/trash'
import { SkillsPage } from '../skills/skills-page'
import { RequestLogs } from '../request-logs/request-logs'
import { WorkspaceKnowledge } from '../knowledge/workspace-knowledge'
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
import { activeMain, type ProjectSession } from './session-navigation'
import { WorkspaceHome } from './workspace-home'
import { HomeDashboard, homeRuntimeKey, readHomeSnapshot } from './home-dashboard'
import { homeActionsCopy } from './home-actions-zh-CN'
import { homeViewAvailable, type HomeRuntime } from './home-items'

type OpenProjectOptions = { startNew?: boolean; launch?: boolean; recent?: ProjectSession; home?: HomeRuntime }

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
  const [projectFormOpen, setProjectFormOpen] = useState(false)
  const [nativeDrop, setNativeDrop] = useState<{ path?: string }>()
  const [nativeDragging, setNativeDragging] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [sidePanel, setSidePanel] = useState<Panel | null>(null)
  const toggleSidePanel = (target: Panel) => {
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
    setSidePanel(null)
    setDestination(next)
    setTabs(list => list.includes(next.workspaceId) ? list : [...list, next.workspaceId])
    ui.selectProject(next.workspaceId)
    setStopped(false)
    if (!desktop.available()) history.replaceState(null, '', projectUrl(next.workspaceId))
  }
  const [loadingSnapshot, setLoadingSnapshot] = useState(false)
  const retrying = useRef(false)
  const hasSnapshot = client.getQueryData(['snapshot']) !== undefined
  const snapshot = useQuery({
    queryKey: ['snapshot'],
    queryFn: ({ signal }) => client.getQueryData(['snapshot'])
      ? api.snapshot(signal) : api.startupSnapshot(signal, () => setLoadingSnapshot(true)),
    // A local service does not require an Internet connection. A failed first
    // load waits for an explicit retry; normal polling resumes after success.
    networkMode: hasSnapshot ? 'online' : 'always',
    retry: hasSnapshot ? 1 : false, retryOnMount: hasSnapshot, refetchOnReconnect: hasSnapshot,
    refetchInterval: ({ state: { data } }) => !data ? false
      : data.busySessionIds?.length || data.tasks.some(task => activeStatuses.includes(task.status)) ? 1900 : 6500,
  })
  useTaskEvents(snapshot.isSuccess)
  const model = snapshot.data
  const ready = !!model
  const reconnect = async () => {
    if (retrying.current) return
    retrying.current = true
    setLoadingSnapshot(false)
    api.resetConnection()
    try { await snapshot.refetch() } finally { retrying.current = false }
  }
  const startupLabel = desktop.available() && !loadingSnapshot ? copy.connecting : copy.startupSnapshotLoading
  const startupState = !snapshot.error ? <Loading label={startupLabel} />
    : snapshot.error instanceof WorkbenchStartupError && snapshot.error.phase === 'connection'
      ? <ErrorBox error={copy.startupReopen(snapshot.error.message)} />
      : <ErrorBox error={snapshot.error} retry={() => void reconnect()} retryLabel={copy.refresh} />
  const runtimes = useQuery({
    queryKey: ['project-runtimes'], queryFn: ({ signal }) => api.engine.projects(signal),
    enabled: ready, refetchInterval: 12000,
  })
  const activePaths = new Set(runtimes.data?.filter(item => item.runtimeId).map(item => item.path))
  async function runningProject(id: string) {
    const owner = model?.projects.find(item => item.id === id)
    if (!owner) return null
    // 常规打开和新建只查询状态，避免轮询缓存把刚停止的工程重新启动。
    const { data } = await runtimes.refetch({ throwOnError: true })
    return data?.find(item => item.path === owner.path && item.status === 'running' && item.runtimeId)
  }
  // Refresh a stale dashboard link without replaying the user's old selection.
  // A replacement instance gets its own query when the project list changes.
  async function refreshHomeProject({ engineProjectId, runtimeId }: Pick<HomeRuntime, 'engineProjectId' | 'runtimeId'>) {
    const result = await runtimes.refetch()
    if (result.isSuccess && result.data.some(item => item.status === 'running' && item.id === engineProjectId && item.runtimeId === runtimeId)) {
      await client.invalidateQueries({ queryKey: homeRuntimeKey(engineProjectId, runtimeId), exact: true })
    }
  }
  const enter = useMutation({
    mutationFn: async ({ id, startNew, launch, recent, home }: { id: string } & OpenProjectOptions) => {
      if (home) {
        const current = await runningProject(id)
        if (!current || home.projectId !== id || current.id !== home.engineProjectId || current.runtimeId !== home.runtimeId)
          throw new Error(homeActionsCopy.unavailable)
        const { project, data } = await readHomeSnapshot(current)
        if (!homeViewAvailable(home, data)) throw new Error(homeActionsCopy.unavailable)
        return { project, workspaceId: id, view: home.view }
      }
      const summary = launch || recent ? await api.engine.openFromWorkspace(id).catch(error => {
        if (!recent && error instanceof ApiError && error.code === 'PROJECT_FOLDER_ONLY') return null
        throw error
      }) : await runningProject(id)
      if (!summary) return null
      const project = api.engine.project(summary)
      const snapshot = await project.snapshot()
      if (recent) {
        if (project.id !== recent.engineProjectId || !snapshot.sessions.some(item => item.id === recent.id && activeMain(item))) {
          throw new Error(copy.recentUnavailable)
        }
        return { project, workspaceId: id, view: { page: 'chat' as const, id: recent.id } }
      }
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
      if (!next) return openWorkspaceSession(id, startNew)
      activate(next)
    },
    onSettled: (_, _error, { launch, recent }) => { if (launch || recent) void runtimes.refetch() },
  })
  function openProject(id: string, options: OpenProjectOptions = {}) {
    if (enter.isPending) return
    setRestoreId(null)
    showManager(false)
    setSidebarOpen(false)
    enter.mutate({ id, ...options })
  }
  function clearProjectView() {
    setRestoreId(null)
    if (!desktop.available()) history.replaceState(null, '', projectUrl())
    setDestination(undefined)
  }
  function leaveRuntime() {
    clearProjectView()
    ui.selectProject(null)
    void runtimes.refetch()
    void snapshot.refetch()
  }
  const [compact, setCompact] = useState(() => window.innerWidth <= 700)
  useEffect(() => {
    if (!model) return
    const current = useUi.getState()
    if (current.projectId && !model.projects.some(item => item.id === current.projectId)) {
      current.selectProject(null)
      return
    }
    if (current.sessionId && !model.sessions.some(item => item.id === current.sessionId && activeMain(item))) {
      current.set({ sessionId: null })
    }
    if (current.taskRecordId && !model.sessions.some(item => item.id === current.taskRecordId && item.target === 'task')) {
      current.set({ taskRecordId: undefined })
    }
    if (current.trashTaskId && !model.tasks.some(item => item.id === current.trashTaskId)) {
      current.set({ trashTaskId: undefined })
    }
    if (current.detail && !model.tasks.some(item => item.id === current.detail?.id)) {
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
      const view = restoringKnowledge() ? { page: 'knowledge' as const } : restoredView(reader.id, data.sessions)
      activate({ project: reader, workspaceId: id, view })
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
  const trashGroup = ui.trashTaskId && taskTrashGroups(allTasks).find(group => group.some(task => task.id === ui.trashTaskId))
  const tasks = allTasks.filter((task) => !ui.projectId || ui.projectId === task.projectId)
  const sessions = model?.sessions ?? []
  const session = sessions.find(item => item.target === 'task'
    ? item.id === ui.taskRecordId : item.id === ui.sessionId && !item.archived)
  const mainSessions = sessions.filter(item => item.target === 'main').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const emptyIds = new Set(model?.emptySessionIds)
  // Keep restored project sessions visible. Unsent ungrouped drafts reopen from New Session.
  const unused = (item: typeof mainSessions[number]) => {
    const draft = useDrafts.getState()[item.id]
    if (item.archived !== undefined || item.nameIsManual || !emptyIds.has(item.id)) return false
    return item.projectId === null || (!item.preferences?.connectionId && !item.preferences?.thinkingLevel && !draft?.text && !draft?.files.length)
  }
  const selected = tasks.find(task => task.id === (ui.detail?.id ?? session?.taskId))
  const taskSession = selected && sessions.find(item => item.taskId === selected.id)
  const panelOpen = !!selected && ui.panelOpen
  const detailProject = projects.find((item) => item.id === selected?.projectId)
  const settings = ui.view === 'settings'
  const skillsView = ui.view === 'skills'
  const knowledgeView = ui.view === 'knowledge'
  const onKnowledgePage = destination ? destination.view.page === 'knowledge' : knowledgeView
  useEffect(() => {
    if (!restoreId) rememberKnowledge(onKnowledgePage)
  }, [restoreId, onKnowledgePage])
  const logsView = ui.view === 'requestLogs'
  const fullPageView = skillsView || knowledgeView || logsView
  const status = snapshot.isError ? 'offline' : snapshot.isPending ? 'connecting' : 'online'
  const serviceLabel = status === 'connecting' ? startupLabel
    : !ready && snapshot.error instanceof WorkbenchStartupError && snapshot.error.phase === 'snapshot'
      ? snapshot.error.message : copy[status]
  const panelToggle = useRef<HTMLButtonElement>(null)
  const boardHeading = useRef<HTMLHeadingElement>(null)
  const addProject = useCallback(() => { setSidebarOpen(false); setNativeDrop(undefined); setProjectFormOpen(true) }, [])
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
    if (!ready || !desktop.available()) return
    let active = true
    let dragging: Element | null = null
    function highlight(conversation: Element | null, available = false) {
      if (dragging !== conversation) {
        dragging?.removeAttribute('data-path-drop')
        dragging = conversation
      }
      const hint = available ? pathCopy.drop : pathCopy.unavailable
      if (dragging && dragging.getAttribute('data-path-drop') !== hint) dragging.setAttribute('data-path-drop', hint)
    }
    const listening = desktop.onFolderDrop((event) => {
      if (!active) return
      const hovering = event.type === 'enter' || event.type === 'over'
      if (projectFormOpen) setNativeDragging(hovering)
      if (!projectFormOpen && !sidebarOpen) {
        const position = event.type === 'leave' ? null : event.position
        const hit = position && document.elementFromPoint(position.x / devicePixelRatio, position.y / devicePixelRatio)
        const dialog = document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], dialog[open]')
        const conversation = hit?.closest('.conversation')
        const form = hit?.closest('form.composer') ?? conversation?.querySelector('form.composer')
        const target = form && (!dialog || dialog.contains(form)) && form.querySelector('textarea:enabled:not([readonly])') ? form : null
        const zone = conversation && (!dialog || dialog.contains(conversation)) ? conversation : null
        highlight(hovering ? zone : null, !!target)
        if (event.type === 'drop' && target) {
          target.dispatchEvent(new CustomEvent<string[]>('path-drop', { detail: event.paths }))
        }
        if (conversation || form || dialog) return
      }
      if (event.type !== 'drop') return
      setSidebarOpen(false)
      setProjectFormOpen(true)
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
      if (projectFormOpen || document.querySelector('[role="dialog"][data-state="open"]')) return
      if (key === 'o') addProject()
      else openSettings()
    }
    window.addEventListener('keydown', handleOpen)
    return () => {
      active = false
      highlight(null)
      window.removeEventListener('keydown', handleOpen)
      void listening.then((unlisten) => unlisten?.())
    }
  }, [ready, addProject, projectFormOpen, openSettings, sidebarOpen])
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
    if (id !== null) return openProject(id, { startNew: true })
    openWorkspaceSession(null, true)
  }
  function openWorkspaceSession(targetId: string | null, startNew = false) {
    enter.reset()
    clearProjectView()
    const candidates = mainSessions.filter(item => item.projectId === targetId && !item.archived)
    const existing = startNew ? candidates.find(unused) : candidates.find(item => !unused(item)) ?? candidates[0]
    if (existing) {
      ui.selectSession(existing.id, targetId)
      if (existing.id === ui.sessionId) document.querySelector<HTMLTextAreaElement>('.main-conversation textarea')?.focus()
      return
    }
    creating.current = true
    create.mutate(targetId)
  }
  const addSession = () => addProjectSession(ui.projectId)
  const sessionLayout = !!session?.projectId && !!sidePanel && !settings && !fullPageView
  const visible = sessionLayout ? sessionSidebar : sidebarVisible
  const toggleSidebar = () => {
    if (compact) setSidebarOpen(true)
    else if (sessionLayout) setSessionSidebar(!sessionSidebar)
    else setSidebarVisible(!sidebarVisible)
  }
  const closeProjectForm = () => { setProjectFormOpen(false); setNativeDrop(undefined); setNativeDragging(false) }
  const homeTrigger = useRef<HTMLButtonElement | null>(null)
  const closeTaskPanel = () => {
    const trigger = homeTrigger.current
    homeTrigger.current = null
    ui.set({ panelOpen: false })
    if (session) panelToggle.current?.focus()
    else requestAnimationFrame(() => (trigger?.getClientRects().length ? trigger : boardHeading.current)?.focus())
  }

  const sessionBoard = session?.projectId && sidePanel && !panelOpen && (
    sidePanel === 'board'
      ? <TaskBoard tasks={tasks} projects={projects} showProject={false}
          awaitingAnswerTaskIds={model?.awaitingAnswerTaskIds ?? []} openTask={ui.openTask} headingRef={boardHeading} embedded />
      : sidePanel === 'evolution'
        ? <SessionEvolutionPanel tasks={tasks} awaitingAnswerTaskIds={model?.awaitingAnswerTaskIds ?? []}
            project={project ?? projects.find(p => p.id === session.projectId)} openTask={ui.openTask} addSession={addSession} />
        : <SessionFilesPanel project={project ?? projects.find(p => p.id === session.projectId)} />
  )

  const sidebarLabel = !compact && visible ? copy.hideSidebar : copy.showSidebar
  const sidebarInTitleBar = desktop.macOS && visible && !compact
  const sidebarToggle = <Tooltip content={sidebarLabel}>
    <IconButton type="button" variant="ghost" className="sidebar-toggle" aria-label={sidebarLabel} aria-controls={compact ? undefined : 'project-sidebar'} onClick={toggleSidebar}><PanelLeft size={19} /></IconButton>
  </Tooltip>
  const sidebarFooter = <footer className="sidebar-footer">
    <Button type="button" variant="ghost" className="sidebar-row" aria-keyshortcuts={desktop.available() ? 'Meta+, Control+,' : undefined} onClick={() => openSettings()}><Settings2 size={17} /><span>{copy.settings}</span></Button>
    <span className={'service-status service-' + status} aria-label={serviceLabel} title={serviceLabel} role="status" />
    <Tooltip content={theme === 'dark' ? copy.lightTheme : copy.darkTheme}>
      <AnimatedButton type="button" className="animated-icon-button" tapScale={0.94} aria-label={theme === 'dark' ? copy.lightTheme : copy.darkTheme} onClick={toggle}>
        <SunMoon size={19} aria-hidden="true" animateOnHover={!reduceMotion} />
      </AnimatedButton>
    </Tooltip>
  </footer>
  const sidebarProps = {
    ready,
    recentSessions: model?.recentSessions ?? [],
    tasks: model?.tasks ?? [],
    awaitingAnswerTaskIds: model?.awaitingAnswerTaskIds ?? [],
    destination, clearProjectView,
    openEngineSession: (item: ProjectSession) => {
      if (destination?.project.id === item.engineProjectId && destination.workspaceId === item.projectId) {
        setDestination({ ...destination, view: { page: 'chat', id: item.id } })
      } else openProject(item.projectId, { recent: item })
    },
    projects, sessions: mainSessions.filter(item => item.projectId === null
      ? !emptyIds.has(item.id)
      : item.id === ui.sessionId || !unused(item)), busySessionIds: model?.busySessionIds ?? [],
    addProject, addProjectSession, openProject, footer: sidebarFooter,
    openSkills: () => {
      clearProjectView()
      setSidebarOpen(false)
      useUi.setState({ view: 'skills', detail: null, panelOpen: false })
    },
    openKnowledge: () => {
      setSidebarOpen(false)
      if (destination) return setDestination({ ...destination, view: { page: 'knowledge' } })
      useUi.setState({ view: 'knowledge', detail: null, panelOpen: false })
    },
    openLogs: () => {
      clearProjectView()
      setSidebarOpen(false)
      useUi.setState({ view: 'requestLogs', detail: null, panelOpen: false })
    },
    openProjectSettings: (id: string) => {
      clearProjectView()
      if (id !== ui.projectId) ui.selectProject(id)
      openSettings('globalRoles')
    },
  }

  return <Theme appearance={theme} accentColor="gray" grayColor="slate" radius="large" className="workbench-theme">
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
        {model ? <Settings snapshot={model} theme={theme} toggleTheme={toggle} /> : startupState}
      </main>}
      <div hidden={settings} className={'work-area' + (panelOpen && !fullPageView ? ' with-board' : '')}>
        <ReplyFileHost project={projects.find(item => item.id === (destination?.workspaceId ?? session?.projectId))}
          runtime={destination?.project}>
        <SessionChangeHost><main className="workspace" data-session={destination ? destination.view.page === 'chat' : !!session && !fullPageView}>
          {destination ? <ProjectContent key={destination.project.runtimeId} destination={destination}
            toggle={!sidebarInTitleBar && sidebarToggle} projectName={project?.name ?? copy.allProjects}
            chooseProject={() => setSidebarOpen(true)} manage={() => showManager(true)} library={() => showLibrary(true)}
            open={openProject}
            tabs={<ProjectTabs projects={tabProjects} active={destination.workspaceId} open={openProject} remove={closeTab} />}
            navigate={view => setDestination(current => current?.project === destination.project ? { ...current, view } : current)} /> : <>
            <WorkspaceHeader toggle={!sidebarInTitleBar && sidebarToggle}
              title={skillsView ? copy.skills : knowledgeView ? copy.knowledgeBase : logsView ? copy.requestLog.title : session?.name ?? copy.home}
              icon={skillsView ? <Boxes size={18} /> : knowledgeView ? <BookOpen size={18} /> : logsView ? <Activity size={18} /> : !session && <Home size={20} />}
              chooseProject={fullPageView ? undefined : () => setSidebarOpen(true)}
              projectName={project?.name} ungrouped={session?.projectId === null}>
              {!fullPageView && <>
                {ready && !session && <Button variant="soft" size="1" onClick={()=>showManager(true)}>{work.projects}</Button>}
                {ready && !session && <Button variant="soft" size="1" onClick={()=>showLibrary(true)}>{work.library}</Button>}
                {session?.projectId && <PanelButtons active={sidePanel} toggle={toggleSidePanel} />}
                {selected && <Tooltip content={panelOpen ? copy.hideTaskDetails : copy.showTaskDetails}>
                  <AnimatedButton ref={panelToggle} type="button" className="animated-icon-button" tapScale={0.94} aria-controls="task-panel" aria-expanded={panelOpen}
                    aria-label={panelOpen ? copy.hideTaskDetails : copy.showTaskDetails} onClick={() => ui.set({ panelOpen: !panelOpen })}>
                    <PanelRight size={19} aria-hidden="true" animateOnHover={!reduceMotion} />
                  </AnimatedButton>
                </Tooltip>}
              </>}
            </WorkspaceHeader>
            <div className="workspace-content">
              <ErrorBox error={create.error} />
              {!ready && !settings && startupState}
              {ready && snapshot.isError && <ErrorBox error={snapshot.error} retry={() => void snapshot.refetch()} />}
              {model && (skillsView
                ? <SkillsPage skills={model.skills} projects={projects} />
                : knowledgeView
                  ? <WorkspaceKnowledge projects={projects} sessions={sessions} initialProjectId={ui.projectId} openSession={ui.selectSession} />
                : logsView ? <RequestLogs />
                : session?.target === 'main' ? <MainConversation key={session.id} id={session.id} tasks={tasks} openTask={ui.openTask}
                    board={sessionBoard} taskPanelOpen={panelOpen}
                    onReviewOpen={() => { setSidePanel(null); ui.set({ panelOpen: false, detail: null }) }}
                    openLead={id => {
                      const target = sessions.find(item => item.taskId === id)
                      if (target?.target === 'task') ui.openTaskRecord(target.id, target.projectId)
                      else ui.openTask(id, 'execution')
                    }}
                    awaiting={model.awaitingAnswerTaskIds ?? []} connections={model.connections} openModels={() => openSettings('model')} />
                : session ? <ChatWindow key={session.id} board={sessionBoard}>
                  <Conversation key={session.id} id={session.taskId} openDetails={() => ui.openTask(session.taskId)}
                    onOrigin={selected?.originMainSessionId ? () => ui.selectSession(selected.originMainSessionId!, selected.projectId) : undefined} />
                </ChatWindow>
                : <>
                  <HomeDashboard key={ui.projectId} snapshot={model} projectId={ui.projectId} stale={snapshot.isError}
                    runtimes={runtimes} refreshProject={refreshHomeProject} create={addSession} open={(target, trigger) => {
                      if (target.kind === 'runtime') return openProject(target.projectId, { home: target })
                      if (target.kind === 'session') {
                        clearProjectView()
                        return ui.selectSession(target.id, target.projectId)
                      }
                      homeTrigger.current = trigger
                      ui.openTask(target.id, target.tab)
                    }} />
                  <WorkspaceHome tasks={tasks} projects={projects} usage={model.usage} showProject={!ui.projectId}
                    awaitingAnswerTaskIds={model.awaitingAnswerTaskIds ?? []} boardHeading={boardHeading}
                    openTask={id => { homeTrigger.current = null; ui.openTask(id) }} />
                </>)}
            </div>
          </>}
        </main></SessionChangeHost>
        </ReplyFileHost>
        <aside className="task-panel" id="task-panel" hidden={!panelOpen || fullPageView} aria-label={copy.taskSections}>
          <motion.div className="task-panel-content" initial={false}
            animate={panelOpen ? { opacity: 1, x: 0 } : { opacity: 0, x: reduceMotion ? 0 : 8 }}
            transition={{ duration: reduceMotion ? 0 : 0.16 }}>
            {selected && <TaskDetails key={selected.id + '/' + (ui.detail?.tab ?? 'default')} id={selected.id} project={detailProject}
              initialTab={ui.detail?.tab ?? (selected.workspaceMode === 'shared' && ['failed', 'interrupted', 'implementing', 'verifying'].includes(selected.status) ? 'execution' : 'plan')}
              onBack={closeTaskPanel}
              onOpenSession={taskSession && taskSession.id !== session?.id ? () => ui.openTaskRecord(taskSession.id, selected.projectId) : undefined} />}
          </motion.div>
        </aside>
      </div>

      <Dialog.Root open={sidebarOpen} onOpenChange={setSidebarOpen}>
        <Dialog.Content className="project-dialog" maxWidth="390px" aria-describedby={undefined}>
          <div className="project-dialog-heading"><Dialog.Title>{settings ? copy.settings : copy.projectsAndSessions}</Dialog.Title>
            <Dialog.Close><IconButton type="button" variant="ghost" aria-label={copy.close}><X size={19} /></IconButton></Dialog.Close>
          </div>
          {settings ? <SettingsNavigation onBack={backToWorkspace} onChoose={() => setSidebarOpen(false)} />
            : <ProjectSidebar {...sidebarProps} onChoose={() => setSidebarOpen(false)} />}
        </Dialog.Content>
      </Dialog.Root>
    </div>
      {trashGroup && <TaskTrashDialog selection={{ action: 'trash', tasks: trashGroup }} onClose={() => ui.set({ trashTaskId: undefined })} />}
      {manager && <ProjectManager projects={projects} runtimes={runtimes.data ?? []} current={destination?.workspaceId}
        close={() => {showManager(false);setStopped(false)}} open={id => openProject(id, { launch: true })} error={runtimes.error ?? (stopped ? work.stopped : null)}
        add={() => {showManager(false);addProject()}} stopped={id => closeTab(id,false)} />}
      {library && <Modal title={work.library} className="skill-library-modal" onClose={() => showLibrary(false)}>
        <div className="skill-library-body"><SkillLibrary refresh={()=>void snapshot.refetch()} /></div>
      </Modal>}
      {enter.isPending && <Modal title={labels.opening} onClose={() => {}}><Loading /></Modal>}
      {enter.isError && <Modal title={labels.open} onClose={enter.reset}>
        <ErrorBox error={enter.error} retryLabel={enter.variables.home ? homeActionsCopy.refresh : copy.retry} retry={() => {
          const { home } = enter.variables
          if (!home) return enter.mutate(enter.variables)
          enter.reset()
          void refreshHomeProject(home)
        }} />
        {!enter.variables.home && !enter.variables.recent && enter.error instanceof ApiError && enter.error.code === 'PROJECT_ROOT' && <div className="form-stack">
          <p>{labels.legacyHint}</p>
          <Button onClick={() => openWorkspaceSession(enter.variables.id, enter.variables.startNew)}>{labels.legacy}</Button>
        </div>}
      </Modal>}
      {projectFormOpen && <ProjectForm close={closeProjectForm} nativeDrop={nativeDrop} nativeDragging={nativeDragging} onCreated={created => {
        closeProjectForm()
        void snapshot.refetch()
        addProjectSession(created.id)
      }} />}
  </Theme>
}
