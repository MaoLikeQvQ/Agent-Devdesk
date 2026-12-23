import type { ChatSession, RecentSession } from '@agent-devdesk/contracts'

export function activeMain(item: { target: 'main' | 'task'; archived?: boolean }) {
  return item.target === 'main' && !item.archived
}

// Workspace recents reference local sessions by ID, but Git entries carry their own target.
export function sidebarSessions(sessions: ChatSession[], entries: RecentSession[]) {
  const remaining = new Map(sessions.filter(activeMain).map(item => [item.id, item]))
  const recent = []
  for (const entry of entries) {
    if ('engineProjectId' in entry) {
      if (entry.target === 'main') recent.push(entry)
    } else {
      const item = remaining.get(entry.id)
      if (item) recent.push(item)
      remaining.delete(entry.id)
    }
  }
  return { recent, remaining }
}
