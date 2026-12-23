import type { ChatSession } from '@agent-devdesk/contracts/engine/contracts.js'
import { activeMain } from '../../workbench/session-navigation'

export type WorkPage = 'board' | 'graph' | 'files'
export type WorkspaceView = { page: 'chat'; id: string; messageId?: string }
  | { page: 'task'; id: string; revision?: number }
  | { page: 'settings' | 'inbox' | 'skills' | 'knowledge' | 'requestLogs' | WorkPage }

type Layout = { chat: string; panel: WorkPage; paired: boolean; showChat: boolean }

const tabsKey = 'agent-devdesk:project-tabs'

// Remember only the page on reload, never a question, result or management scope.
const knowledgePage = 'agent-devdesk:knowledge'
export function restoringKnowledge() {
  return typeof history !== 'undefined' && history.state === knowledgePage
}

export function rememberKnowledge(active: boolean) {
  if (active === restoringKnowledge()) return
  try { history.replaceState(active ? knowledgePage : null, '') }
  catch { /* A restricted webview must still be able to ask a question. */ }
}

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
  const saved = sessions.find(s => s.id === layout.chat)
  if (saved?.target === 'task') return { page: 'board' }
  if (layout.showChat && saved && activeMain(saved)) return { page:'chat', id:layout.chat }
  return { page: layout.panel }
}
