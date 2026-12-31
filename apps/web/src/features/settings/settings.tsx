import { Highlight, HighlightItem } from '@animate-ui/react/primitives/effects/highlight'
import { Badge, Button, TextField } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Activity, Archive, ArchiveRestore, ArrowLeft, ArrowUpRight, BookOpen, Download, FolderClosed, Globe, KeyRound, MessageSquare, Moon, Network, RefreshCw, Search, Sun, Trash2, UserRoundCog, X } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../shared/api/client'
import type { ChatSession, Project, Snapshot } from '../../shared/api/types'
import { copy, date } from '../../shared/i18n/zh-CN'
import { desktop } from '../../shared/platform/desktop'
import { desktopUpdates } from '../../shared/platform/desktop-update'
import { Empty, ErrorBox, LoadingLabel } from '../../shared/ui/ui'
import { useUi } from '../workbench/workbench-state'
import { RequestLogSetting } from '../request-logs/request-logs'
import { WebAccessSettings } from '../web-access'
import { MediaSettings } from '../media'
import { piCopy } from '../pi/zh-CN'
import { Plug } from 'lucide-react'
import { ComputeSettings } from '../compute/compute-settings'
import { computeCopy } from '../compute/zh-CN'
import { KnowledgeScope, useKnowledgeScope, workspaceLibrary } from '../knowledge/workspace-library'
import { KnowledgeSettings } from '../runtime/knowledge/settings'
import { t as knowledge } from '../runtime/knowledge/zh-CN'
import { ModelConnections } from './model-connections'
import { RolesSettings } from './role-settings'
import { TaskTrashSettings } from './task-trash'
import { UpdateSettings } from './update-settings'

const updates = desktopUpdates()
const navigation = [
  { title: copy.agentSettings, items: [
    { id: 'model', title: copy.modelConnections, icon: KeyRound },
    { id: 'external', title: piCopy.global, icon: Plug, keywords: piCopy.keywords },
    { id: 'compute', title: computeCopy.title, icon: Network },
    { id: 'globalRoles', title: copy.roles, icon: UserRoundCog },
  ] },
  { title: copy.workspaceSettings, items: [
    { id: 'memory', title: copy.knowledgeBase, icon: BookOpen,
      keywords: [knowledge.tabs.settings, knowledge.tabs.documents, knowledge.enabled, knowledge.recall, knowledge.policy] },
    { id: 'requestLogs', title: copy.requestLog.title, icon: Activity },
    { id: 'archived', title: copy.archivedMenu, icon: Archive },
    { id: 'trash', title: copy.taskTrash, icon: Trash2 },
    { id: 'runtime', title: copy.runtime, icon: Globe },
    { id: 'appearance', title: copy.appearance, icon: Sun },
    ...(updates ? [{ id: 'updates', title: copy.updates.title, icon: RefreshCw,
      keywords: [copy.updates.check, copy.updates.autoDownload, copy.updates.current] } as const] : []),
  ] },
] as const

const sections = navigation.flatMap(group => [...group.items])
type VisibleSettingsTab = (typeof sections)[number]['id']

function resolveActiveTab(tab: string): VisibleSettingsTab {
  if (tab === 'harness' || tab === 'projectSettings') return 'globalRoles'
  return sections.find(item => item.id === tab)?.id ?? 'model'
}

export function SettingsNavigation({ onBack, onChoose }: { onBack: () => void; onChoose?: () => void }) {
  const { settingsTab, set } = useUi()
  const activeTab = resolveActiveTab(settingsTab)
  const [search, setSearch] = useState('')
  const needle = search.trim().toLocaleLowerCase()
  const groups = navigation.map(({ title, items }) => ({
    title,
    items: items.filter((item) => (title + item.title).toLocaleLowerCase().includes(needle) ||
      ('keywords' in item && item.keywords.some(keyword => keyword.toLocaleLowerCase().includes(needle)))),
  })).filter((group) => group.items.length)

  return <div className="project-sidebar-content settings-navigation">
    <Button type="button" variant="ghost" className="sidebar-row settings-back" onClick={onBack}>
      <ArrowLeft size={17} /><span>{copy.settingsBack}</span>
    </Button>
    <TextField.Root type="search" radius="full" placeholder={copy.searchSettings} aria-label={copy.searchSettings}
      value={search} onChange={(event) => setSearch(event.target.value)}>
      <TextField.Slot><Search size={15} /></TextField.Slot>
    </TextField.Root>
    <nav className="settings-nav" aria-label={copy.settings}>
      {groups.map((group) => <div className="settings-nav-group" key={group.title}>
        <h2>{group.title}</h2>
        {group.items.map(({ id, title, icon: Icon }) => <Button type="button" variant="ghost" key={id} className="sidebar-row"
          aria-current={activeTab === id ? 'page' : undefined} onClick={() => { set({ settingsTab: id }); onChoose?.() }}>
          <Icon size={17} /><span>{title}</span>
        </Button>)}
      </div>)}
      {!groups.length && <p className="sidebar-empty">{copy.noSettingsFound}</p>}
    </nav>
  </div>
}

function RuntimeSettings({ installed, runtime }: { installed?: boolean; runtime: Snapshot['browserRuntime'] }) {
  const name = runtime ? copy.browserNames[runtime] : installed ? copy.browserNames.chromium : null
  const client = useQueryClient()
  const install = useMutation({
    mutationFn: api.installChromium,
    onSuccess: () => client.invalidateQueries({ queryKey: ['snapshot'] }),
  })
  return <div className="settings-card">
    <div className="settings-card-heading runtime-heading">
      <div><h3>{copy.browserRuntime}</h3><p>{name ? copy.browserRuntimeHelp : copy.browserRuntimeMissing}</p></div>
      <Badge color={name ? 'green' : 'gray'} variant="soft">{name ?? (installed === false ? copy.chromiumMissing : copy.usagePending)}</Badge>
    </div>
    {installed === false && <div className="settings-fields settings-secondary-actions">
      <Button type="button" variant={name ? 'soft' : 'solid'} disabled={install.isPending} onClick={() => install.mutate()}>
        <Download size={15} /><LoadingLabel pending={install.isPending}>{name ? copy.installOptionalChromium : copy.installChromium}</LoadingLabel>
      </Button>
      <ErrorBox error={install.error} />
    </div>}
  </div>
}

type Theme = 'light' | 'dark'
function AppearanceSettings({ theme, toggleTheme }: { theme: Theme; toggleTheme: () => void }) {
  const options = [
    { id: 'light', title: copy.lightAppearance, Icon: Sun },
    { id: 'dark', title: copy.darkAppearance, Icon: Moon },
  ] as const
  return <section className="settings-card settings-inline-card">
    <div className="settings-inline-row">
      <div className="settings-inline-info">
        <h3>{copy.theme}</h3>
      </div>
      <div role="group" aria-label={copy.theme}>
        <Highlight
          mode="parent"
          controlledItems
          value={theme}
          click={false}
          className="appearance-option-indicator"
          containerClassName="appearance-options"
          transition={{ type: 'spring', stiffness: 420, damping: 34 }}
        >
          {options.map(({ id, title, Icon }) => <HighlightItem key={id} value={id} asChild>
            <Button size="1" variant="ghost" color="gray"
              type="button" aria-pressed={theme === id} onClick={() => { if (theme !== id) toggleTheme() }}><Icon size={14} />{title}</Button>
          </HighlightItem>)}
        </Highlight>
      </div>
    </div>
  </section>
}

function ArchivedSessionsSettings({ sessions, projects }: { sessions: ChatSession[]; projects: Project[] }) {
  const client = useQueryClient()
  const selectSession = useUi(state => state.selectSession)
  const [search, setSearch] = useState('')
  const projectNames = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects])

  const restore = useMutation({
    mutationFn: async ({ session, openAfter }: { session: ChatSession; openAfter: boolean }) => {
      const restored = await api.setSessionArchived(session.id, false)
      await client.invalidateQueries({ queryKey: ['snapshot'] })
      if (openAfter && restored.target === 'task') useUi.getState().openTaskRecord(restored.id, restored.projectId)
      else if (openAfter) selectSession(restored.id, restored.projectId)
    },
  })

  const archived = useMemo(
    () => sessions
      .filter(item => item.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [sessions],
  )

  const needle = search.trim().toLocaleLowerCase()
  const filtered = useMemo(() => {
    if (!needle) return archived
    return archived.filter(item => {
      const projectName = item.projectId ? (projectNames.get(item.projectId) ?? '') : copy.ungrouped
      return item.name.toLocaleLowerCase().includes(needle) || projectName.toLocaleLowerCase().includes(needle)
    })
  }, [archived, needle, projectNames])

  return <section className="archived-settings" aria-label={copy.archivedSessions}>
    <p className="connection-hint">{copy.archivedSettingsHint}</p>
    <ErrorBox error={restore.error} />

    {archived.length >= 5 && <div className="models-panel-search archived-search">
      <Search size={13} aria-hidden="true" />
      <input
        type="text"
        value={search}
        placeholder={copy.searchArchivedSessions}
        aria-label={copy.searchArchivedSessions}
        onChange={e => setSearch(e.target.value)}
      />
      {search && <button type="button" aria-label={copy.clearFilters} onClick={() => setSearch('')}><X size={12} /></button>}
    </div>}

    {!filtered.length ? <div className="settings-card archived-empty-card">
      <Empty icon={<Archive size={18} />} title={needle ? copy.emptySearch : copy.noArchivedSessions} />
    </div> : <div className="connection-group archived-group">
      {filtered.map(item => {
        const projectName = item.projectId ? (projectNames.get(item.projectId) ?? copy.ungrouped) : copy.ungrouped
        const busy = restore.isPending && restore.variables?.session.id === item.id
        return <div className="archived-row" key={item.id}>
          <span className="archived-row-icon" aria-hidden="true"><MessageSquare size={15} /></span>
          <div className="archived-row-info">
            <strong title={item.name}>{item.name}</strong>
            <small>
              <FolderClosed size={11} aria-hidden="true" />
              <span>{projectName}</span>
              <span>·</span>
              <time dateTime={item.updatedAt}>{date(item.updatedAt)}</time>
            </small>
          </div>
          <div className="archived-row-actions">
            <Button
              type="button"
              size="1"
              variant="ghost"
              color="gray"
              disabled={restore.isPending}
              aria-label={copy.restoreLabel(item.name)}
              onClick={() => restore.mutate({ session: item, openAfter: false })}
            >
              <ArchiveRestore size={13} />
              <LoadingLabel pending={busy && !restore.variables?.openAfter}>{copy.restoreAction}</LoadingLabel>
            </Button>
            <Button
              type="button"
              size="1"
              variant="surface"
              color="gray"
              disabled={restore.isPending}
              onClick={() => restore.mutate({ session: item, openAfter: true })}
            >
              <LoadingLabel pending={busy && !!restore.variables?.openAfter}>{copy.restoreAndOpen}</LoadingLabel>
              <ArrowUpRight size={13} />
            </Button>
          </div>
        </div>
      })}
    </div>}
  </section>
}

function WorkspaceKnowledgeSettings({ projects }: { projects: Project[] }) {
  const currentProject = useUi(state => state.projectId)
  const projectId = useKnowledgeScope(projects, currentProject)
  return <KnowledgeSettings project={workspaceLibrary(projectId)}
    scope={<KnowledgeScope projects={projects} projectId={projectId} />} />
}

export function Settings({ snapshot, theme, toggleTheme }: {
  snapshot: Snapshot
  theme: Theme
  toggleTheme: () => void
}) {
  const { settingsTab } = useUi()
  const activeTab = resolveActiveTab(settingsTab)
  const connections = snapshot.connections ?? []
  const [visited, setVisited] = useState<Set<VisibleSettingsTab>>(() => new Set([activeTab]))
  const section = sections.find(item => item.id === activeTab)
  const page = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    setVisited((state) => state.has(activeTab) ? state : new Set(state).add(activeTab))
    page.current?.parentElement?.scrollTo(0, 0)
  }, [activeTab])

  return <div className="settings-page" ref={page} data-update-access={updates ? 'desktop' : 'unavailable'}>
    <h1 data-tauri-drag-region={desktop.dragRegion}>{section?.title}</h1>
    <div className="settings-body">
      {visited.has('model') && <div className="settings-tab" hidden={activeTab !== 'model'}>
        <ModelConnections model={snapshot.model} connections={connections} defaultConnectionId={snapshot.defaultConnectionId ?? null} />
      </div>}
      {activeTab === 'external' && <div className="settings-tab">
        <WebAccessSettings />
        <MediaSettings />
      </div>}
      {visited.has('compute') && <div className="settings-tab" hidden={activeTab !== 'compute'}>
        <ComputeSettings active={activeTab === 'compute'} />
      </div>}
      {visited.has('globalRoles') && <div className="settings-tab" hidden={activeTab !== 'globalRoles'}>
        <RolesSettings key="global" skills={snapshot.skills} global={snapshot.roles} connections={connections} />
      </div>}
      {activeTab === 'memory' && <WorkspaceKnowledgeSettings projects={snapshot.projects} />}
      {activeTab === 'requestLogs' && <RequestLogSetting />}
      {activeTab === 'archived' && <ArchivedSessionsSettings sessions={snapshot.sessions} projects={snapshot.projects} />}
      {activeTab === 'trash' && <TaskTrashSettings projects={snapshot.projects} />}
      {activeTab === 'runtime' && <RuntimeSettings runtime={snapshot.browserRuntime} installed={snapshot.chromiumInstalled} />}
      {activeTab === 'appearance' && <AppearanceSettings theme={theme} toggleTheme={toggleTheme} />}
      {activeTab === 'updates' && updates && <UpdateSettings bridge={updates} />}
    </div>
  </div>
}
