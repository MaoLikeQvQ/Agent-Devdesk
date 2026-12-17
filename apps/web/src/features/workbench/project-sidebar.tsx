import { Button, DropdownMenu, IconButton, TextField, Tooltip } from '@radix-ui/themes'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { BookOpen, Boxes, ChevronDown, ChevronsDownUp, ChevronsUpDown, Ellipsis, FolderClosed, FolderCog, FolderMinus, FolderOpen, FolderPlus, House, LoaderCircle, MessageSquare, Plus, Search, SquarePen, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { Project, ChatSession } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { desktop } from '../../shared/platform/desktop'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../../shared/api/client'
import { DesktopContextMenu, ErrorBox, LoadingLabel, Modal } from '../../shared/ui/ui'
import { runtime as labels } from '../runtime/zh-CN'
import { ArchiveButton } from './session-archive'
import { useUi } from './workbench-state'

export function ProjectSidebar({ projects, sessions, busySessionIds, addProject, addSession, addProjectSession, openProject, activePaths: _activePaths, openSkills, openKnowledge, openProjectSettings, footer, onChoose }: {
  projects: Project[]
  sessions: ChatSession[]
  busySessionIds: string[]
  addProject: () => void
  addSession: () => void
  addProjectSession: (id: string | null) => void
  openProject: (id: string) => void
  activePaths: Set<string>
  openSkills: () => void
  openKnowledge: () => void
  openProjectSettings: (projectId: string) => void
  footer: ReactNode
  onChoose?: () => void
}) {
  const { projectId, sessionId, view, selectProject, selectSession } = useUi()
  const [editing, setEditing] = useState<ChatSession>()
  const [removing, setRemoving] = useState<Project>()
  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const searchInput = useRef<HTMLInputElement>(null)
  const searchToggle = useRef<HTMLButtonElement>(null)
  const searchOrigin = useRef<HTMLElement | null>(null)
  const sidebar = useRef<HTMLDivElement>(null)
  const reduceMotion = useReducedMotion()
  const prefix = useId()
  const needle = search.trim().toLocaleLowerCase()
  const current = projects.find(item => item.id === projectId)
  useEffect(() => {
    if (projectId || sessionId) {
      setExpanded(state => ({ ...state, [projectId ?? 'ungrouped']: true }))
      setSearch('')
    }
  }, [projectId, sessionId])
  const initialGroups = new Set(projects.slice(0, 4).map(project => project.id))
  const ungroupedOpen = !!needle || (expanded.ungrouped ?? true)
  const isOpen = (id: string) => !!needle || (expanded[id] ?? (id === projectId || initialGroups.has(id)))
  const anyOpen = projects.some((project) => isOpen(project.id))
  const toggleLabel = anyOpen ? copy.collapseProjects : copy.expandProjects
  const client = useQueryClient()
  const archive = useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) => api.setSessionArchived(id, archived),
    onSuccess: async item => {
      const current = useUi.getState()
      if (item.archived && current.sessionId === item.id) current.selectProject(item.projectId)
      await client.invalidateQueries({ queryKey: ['snapshot'] })
    },
  })
  const archiveProps = {
    disabled: archive.isPending,
    change: (id: string, archived: boolean) => archive.mutate({ id, archived }),
  }
  const sessionsByProject = new Map<string | null, ChatSession[]>()
  for (const item of sessions) {
    if (item.archived) continue
    const items = sessionsByProject.get(item.projectId) ?? []
    items.push(item)
    sessionsByProject.set(item.projectId, items)
  }

  const ungrouped = (sessionsByProject.get(null) ?? []).filter(item =>
    !needle || copy.ungrouped.includes(needle) || item.name.toLocaleLowerCase().includes(needle))
  const groups = projects.flatMap((project) => {
    const items = sessionsByProject.get(project.id) ?? []
    if (!needle || project.name.toLocaleLowerCase().includes(needle)) return [{ project, items }]
    const matches = items.filter((item) => item.name.toLocaleLowerCase().includes(needle))
    return matches.length ? [{ project, items: matches }] : []
  })

  function sessionRows(items: ChatSession[]) {
    return <>
      {items.filter(item => !item.archived).map(item => <div className="sidebar-project-line" key={item.id}>
        <Button type="button" variant="ghost" className="sidebar-row sidebar-session" title={item.name}
          aria-current={view === 'workspace' && sessionId === item.id ? 'page' : undefined}
          onClick={() => {
            selectSession(item.id, item.projectId)
            setSearch('')
            setSearchOpen(false)
            onChoose?.()
          }}>
          {item.target === 'task' && <Boxes size={13} role="img" aria-label={copy.taskSessionLabel} />}
          <span>{item.name}</span>
          {busySessionIds.includes(item.id) && <LoaderCircle className="spinner" size={13} role="img" aria-label={copy.runningAgent} />}
        </Button>
        <Tooltip content={copy.renameSession}>
          <IconButton type="button" variant="ghost" size="1" aria-label={copy.renameSessionLabel(item.name)}
            onClick={() => setEditing(item)}><SquarePen size={14} /></IconButton>
        </Tooltip>
        <ArchiveButton session={item} {...archiveProps} />
      </div>)}
    </>
  }

  function chooseProject(id: string | null) {
    if (id) openProject(id)
    else selectProject(null)
    setSearch('')
    setSearchOpen(false)
    onChoose?.()
  }

  function closeSearch() {
    setSearch('')
    setSearchOpen(false)
    const origin = searchOrigin.current
    searchOrigin.current = null
    const target = origin?.isConnected && origin.getClientRects().length && !origin.matches(':disabled') ? origin : searchToggle.current
    target?.focus({ preventScroll: true })
  }

  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
      if (!sidebar.current?.getClientRects().length || sidebar.current.closest('[aria-hidden=true]')) return
      event.preventDefault()
      if (!searchInput.current) {
        const active = document.activeElement
        searchOrigin.current = active instanceof HTMLElement && active !== document.body ? active : null
      }
      setSearchOpen(true)
      searchInput.current?.focus()
      searchInput.current?.select()
    }
    window.addEventListener('keydown', focusSearch)
    return () => window.removeEventListener('keydown', focusSearch)
  }, [])

  useEffect(() => {
    if (searchOpen) searchInput.current?.focus()
  }, [searchOpen])

  return <div className="project-sidebar-content" ref={sidebar}>
    <header className="sidebar-brand">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          <Button type="button" variant="ghost" className="sidebar-row sidebar-switcher" title={current?.path ?? copy.allProjects}>
            <span>{copy.app}</span><ChevronDown size={14} />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start" className="sidebar-project-menu" aria-label={copy.projects}>
          <DropdownMenu.RadioGroup value={current?.id ?? ''} onValueChange={id => chooseProject(id || null)}>
            <DropdownMenu.RadioItem value="">{copy.allProjects}</DropdownMenu.RadioItem>
            {projects.map(item => <DropdownMenu.RadioItem key={item.id} value={item.id} title={item.path}>
              <span>{item.name}</span>
            </DropdownMenu.RadioItem>)}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator />
          <DropdownMenu.Item onSelect={addProject}><Plus size={15} />{copy.addProject}</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
      <Tooltip content={copy.searchWorkspace}><IconButton ref={searchToggle} type="button" variant="ghost" size="1" className="sidebar-search-toggle"
          aria-label={copy.searchWorkspace} aria-expanded={searchOpen} aria-keyshortcuts="Meta+K Control+K"
          onClick={() => {
            if (searchOpen) closeSearch()
            else {
              searchOrigin.current = null
              setSearchOpen(true)
            }
          }}>{searchOpen ? <X size={17} /> : <Search size={17} />}</IconButton></Tooltip>
    </header>
    <nav className="sidebar-actions" aria-label={copy.navigation}>
      <Button variant="ghost" className="sidebar-row" onClick={addSession}><SquarePen size={16} /><span>{copy.newSession}</span></Button>
      <Button variant="ghost" className="sidebar-row" aria-current={view === 'workspace' && !sessionId && !current ? 'page' : undefined}
        onClick={() => chooseProject(null)}>
        <House size={16} /><span>{copy.home}</span>
      </Button>
      <Button variant="ghost" className="sidebar-row" aria-current={view === 'skills' ? 'page' : undefined}
        onClick={() => { openSkills(); onChoose?.() }}><Boxes size={16} /><span>{copy.skills}</span></Button>
      <Button variant="ghost" className="sidebar-row" aria-current={view === 'knowledge' ? 'page' : undefined}
        onClick={() => { openKnowledge(); onChoose?.() }}><BookOpen size={16} /><span>{copy.knowledgeBase}</span></Button>
    </nav>
    <nav className="sidebar-projects" aria-label={copy.projects}>
      <div className="sidebar-section-heading">
        <h2>{copy.projects}</h2>
        {projects.length > 1 && !needle && <Tooltip content={toggleLabel}>
          <IconButton type="button" variant="ghost" size="1" aria-label={toggleLabel}
            onClick={() => setExpanded(state => ({ ...state, ...Object.fromEntries(projects.map(({ id }) => [id, !anyOpen])) }))}>
            {anyOpen ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
          </IconButton>
        </Tooltip>}
        <Tooltip content={copy.addProject}><IconButton type="button" variant="ghost" aria-label={copy.addProject}
          aria-keyshortcuts={desktop.available() ? 'Meta+O Control+O' : undefined} onClick={addProject}><FolderPlus size={16} /></IconButton></Tooltip>
      </div>
      {searchOpen && <TextField.Root ref={searchInput} type="search" size="2" aria-label={copy.searchWorkspace} placeholder={copy.searchWorkspace}
        value={search} onChange={(event) => setSearch(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          closeSearch()
        }}>
        <TextField.Slot><Search size={14} /></TextField.Slot>
      </TextField.Root>}
      <div className="sidebar-session-list">
        <ErrorBox error={archive.error} />
        {ungrouped.length > 0 && <section className="sidebar-project" aria-label={copy.ungrouped}>
          <div className="sidebar-project-line">
            <Button type="button" variant="ghost" className="sidebar-row sidebar-project-button"
              aria-expanded={ungroupedOpen} aria-controls={ungroupedOpen ? prefix + 'ungrouped' : undefined}
              onClick={() => {
                if (needle) closeSearch()
                setExpanded(state => ({ ...state, ungrouped: !ungroupedOpen }))
              }}>
              <MessageSquare size={16} /><span>{copy.ungrouped}</span>
            </Button>
            <IconButton type="button" variant="ghost" size="1" aria-label={copy.newUngrouped}
              onClick={() => addProjectSession(null)}><SquarePen size={15} /></IconButton>
          </div>
          {ungroupedOpen && <div id={prefix + 'ungrouped'} className="sidebar-sessions">{sessionRows(ungrouped)}</div>}
        </section>}
        {groups.map(({ project, items }) => {
          const open = isOpen(project.id)
          const sessionsId = prefix + project.id
          const Folder = open ? FolderOpen : FolderClosed
          const actions = [
            { label: labels.open, icon: <FolderOpen size={15} />, onSelect: () => chooseProject(project.id) },
            { label: labels.history, icon: <House size={15} />, onSelect: () => { selectProject(project.id); onChoose?.() } },
            { label: copy.projectSettingsEntry, icon: <FolderCog size={15} />, onSelect: () => openProjectSettings(project.id) },
            { label: copy.removeProject, icon: <FolderMinus size={15} />, onSelect: () => setRemoving(project) },
          ]
          return <section className="sidebar-project" key={project.id} aria-label={project.name}>
            <DesktopContextMenu label={copy.projectActions(project.name)} actions={actions}>
              <div className="sidebar-project-line">
                <Button type="button" variant="ghost" className="sidebar-row sidebar-project-button" title={project.path}
                  aria-current={project.id === projectId && !sessionId ? 'page' : undefined}
                  aria-controls={open ? sessionsId : undefined} aria-expanded={needle ? undefined : open}
                  onClick={() => needle ? chooseProject(project.id) : setExpanded(state => ({ ...state, [project.id]: !open }))}>
                  <Folder size={16} /><span>{project.name}</span>
                </Button>
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger>
                    <IconButton type="button" variant="ghost" size="1" aria-label={copy.projectActions(project.name)}><Ellipsis size={16} /></IconButton>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Content align="start">
                    {actions.map(action => <DropdownMenu.Item key={action.label} onSelect={action.onSelect}>
                      {action.icon}{action.label}
                    </DropdownMenu.Item>)}
                  </DropdownMenu.Content>
                </DropdownMenu.Root>
                <Tooltip content={copy.newSession}>
                  <IconButton type="button" variant="ghost" size="1" aria-label={copy.newProjectSession(project.name)}
                    onClick={() => addProjectSession(project.id)}><SquarePen size={15} /></IconButton>
                </Tooltip>
              </div>
            </DesktopContextMenu>
            <AnimatePresence initial={false}>
              {open && <motion.div className="sidebar-sessions" id={sessionsId}
                initial={reduceMotion ? false : { height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
                transition={{ duration: reduceMotion ? 0 : 0.16 }}>
                {sessionRows(items)}
                {!items.length && <p className="sidebar-empty">{copy.noSessions}</p>}
              </motion.div>}
            </AnimatePresence>
          </section>
        })}
        {!groups.length && !ungrouped.length && <p className="sidebar-empty">{needle ? copy.emptyWorkspaceSearch : copy.noProjects}</p>}
      </div>
    </nav>
    {editing && <RenameSession session={editing} close={() => setEditing(undefined)} />}
    {removing && <RemoveProject project={removing} close={() => setRemoving(undefined)} />}
    {footer}
  </div>
}

function RemoveProject({ project, close }: { project: Project; close: () => void }) {
  const client = useQueryClient()
  const remove = useMutation({
    mutationFn: () => api.removeProject(project.id),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['snapshot'] })
      close()
    },
  })
  return <Modal title={copy.removeProject} onClose={() => { if (!remove.isPending) close() }}>
    <div className="form-stack remove-project">
      <div className="form-field">
        <strong>{copy.removeProjectPrompt(project.name)}</strong>
        <code className="muted">{project.path}</code>
      </div>
      <p>{copy.removeProjectHint}</p>
      <ErrorBox error={remove.error} />
      <div className="dialog-actions">
        <Button type="button" variant="soft" disabled={remove.isPending} onClick={close}>{copy.cancel}</Button>
        <Button type="button" color="red" disabled={remove.isPending} onClick={() => remove.mutate()}>
          <LoadingLabel pending={remove.isPending}>{copy.removeProject}</LoadingLabel>
        </Button>
      </div>
    </div>
  </Modal>
}

function RenameSession({ session, close }: { session: ChatSession; close: () => void }) {
  const client = useQueryClient()
  const [name, setName] = useState(session.name)
  const trimmed = name.trim()
  const valid = !!trimmed && Array.from(trimmed).length <= 100 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(trimmed)
  const rename = useMutation({
    mutationFn: () => api.renameSession(session, trimmed),
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['snapshot'] }),
        client.invalidateQueries({ queryKey: ['discussion', session.id] }),
      ])
    },
  })
  return <Modal title={copy.renameSession} onClose={() => { if (!rename.isPending) close() }}>
    <form className="form-stack" onSubmit={event => {
      event.preventDefault()
      if (valid && !rename.isPending) rename.mutate(undefined, { onSuccess: close })
    }}>
      <TextField.Root autoFocus aria-label={copy.sessionName} aria-invalid={!valid} value={name}
        disabled={rename.isPending} onFocus={event => event.target.select()} onChange={event => setName(event.target.value)} />
      {!valid && <p role="alert">{copy.sessionNameRule}</p>}
      {rename.error && <p role="alert">{rename.error.message}</p>}
      <div className="dialog-actions">
        <Button type="button" variant="soft" disabled={rename.isPending} onClick={close}>{copy.cancel}</Button>
        <Button type="submit" disabled={!valid || rename.isPending}>{copy.save}</Button>
      </div>
    </form>
  </Modal>
}
