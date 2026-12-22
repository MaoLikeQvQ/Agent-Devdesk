import type { ChatSession } from '@agent-devdesk/contracts/engine/contracts.js'

export type WorkPage = 'board' | 'graph' | 'files'
export type WorkspaceView = { page: 'chat'; id: string; messageId?: string }
  | { page: 'task'; id: string; revision?: number }
  | { page: 'settings' | 'inbox' | 'skills' | 'knowledge' | 'requestLogs' | WorkPage }

type Layout = { chat: string; panel: WorkPage; paired: boolean; showChat: boolean }

const tabsKey = 'agent-devdesk:project-tabs'

export function readProjectTabs(): string[] {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(tabsKey) ?? '[]')
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return [...new Set<string>(ids)]
  } catch { /* A damaged or inaccessible session starts without restored tabs. */ }
  return []
}

export function saveProjectTabs(ids: string[]) {
  try { sessionStorage.setItem(tabsKey, JSON.stringify(ids)) }
  catch { /* Keep the tabs in memory when storage is disabled. */ }
}

export function readLayout(id: string): Layout {
  const fallback: Layout = { chat: '', panel: 'board', paired: false, showChat: false }
  try {
    const value = JSON.parse(sessionStorage.getItem('agent-devdesk:layout:' + id) ?? 'null')
    if (!value || !['files','graph','board'].includes(value.panel) || typeof value.chat !== 'string') return fallback
    return { chat: value.chat, panel: value.panel, paired: value.paired === true, showChat: value.showChat === true }
  } catch { return fallback }
}

export function saveLayout(id: string, layout: Layout) {
  try { sessionStorage.setItem('agent-devdesk:layout:' + id, JSON.stringify(layout)) }
  catch { /* The workspace remains usable in private windows. */ }
}

export function restoredView(id: string, sessions: ChatSession[]): WorkspaceView {
  const layout = readLayout(id)
  if (layout.showChat && sessions.some(s => s.id === layout.chat && !s.archived)) return { page:'chat', id:layout.chat }
  return { page: layout.panel }
}
