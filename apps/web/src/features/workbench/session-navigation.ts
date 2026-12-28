import type { ChatSession, RecentEngineSession, RecentSession } from '@agent-devdesk/contracts'

export function newSessionProjectId(view: string, projectId: string | null, sessionId: string | null,
  sessions: Pick<ChatSession, 'id' | 'projectId'>[], workspaceId?: string) {
  if (view !== 'workspace') return null
  if (workspaceId) return workspaceId
  return sessionId ? sessions.find(item => item.id === sessionId)?.projectId ?? null : projectId
}

export function activeMain(item: { target: 'main' | 'task'; archived?: boolean }) {
  return item.target === 'main' && !item.archived
}

export type ProjectSession = Pick<RecentEngineSession, 'id' | 'name' | 'engineProjectId' | 'projectId'>
type SidebarIdentity = { id: string; projectId: string | null; engineProjectId?: string }

export function selectedSidebarRow<T extends SidebarIdentity>(active: SidebarIdentity | undefined,
  groups: { project: { id: string }; items: T[] }[], isOpen: (id: string) => boolean, recent: T[]) {
  if (!active) return
  const matches = (item: T) => item.id === active.id && item.engineProjectId === active.engineProjectId
    && item.projectId === active.projectId
  const group = groups.find(({ project }) => project.id === active.projectId)
  const row = group && isOpen(group.project.id) ? group.items.find(matches) : undefined
  return row ? { row, recent: false } : { row: recent.find(matches), recent: true }
}

type ActiveProject = {
  projectId: string
  engineProjectId: string
  sessions: { id: string; name: string; target: 'main' | 'task'; archived?: boolean }[]
}

// Workspace recents reference local sessions by ID, but Git entries carry their own target.
export function sidebarSessions(sessions: ChatSession[], entries: RecentSession[], active?: ActiveProject) {
  const projectDrafts = new Map<string, ProjectSession>()
  if (active) {
    const { projectId, engineProjectId } = active
    for (const item of active.sessions) {
      if (activeMain(item)) projectDrafts.set(item.id, { projectId, engineProjectId, id: item.id, name: item.name })
    }
  }
  const remaining = new Map(sessions.filter(activeMain).map(item => [item.id, item]))
  const recent = []
  for (const entry of entries) {
    if ('engineProjectId' in entry) {
      if (entry.target !== 'main') continue
      if (active?.engineProjectId === entry.engineProjectId && active.projectId === entry.projectId) {
        // 工程内重命名或归档后，首页摘要可能还没刷新。
        const item = projectDrafts.get(entry.id)
        if (item) recent.push(item)
        projectDrafts.delete(entry.id)
      } else recent.push(entry)
    } else {
      const item = remaining.get(entry.id)
      if (item) recent.push(item)
      remaining.delete(entry.id)
    }
  }
  return { recent, remaining, projectDrafts }
}
