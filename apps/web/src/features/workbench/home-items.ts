import type { Snapshot } from '@agent-devdesk/contracts'
import type { Snapshot as EngineSnapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { ProjectSummary } from '@agent-devdesk/contracts/engine/projects.js'
import { taskCardStatus } from '../../engine/board'
import { t } from '../runtime/task/zh-CN'
import { runtime } from '../runtime/zh-CN'
import { boardStatus, boardStatusLabel, taskGroup } from '../task-board/task-sections'
import { homeItemText as text } from './home-items-zh-CN'
import { activeMain } from './session-navigation'
import type { TaskTab } from './workbench-state'

type Engine = { projectId: string; engineProjectId: string; runtimeId: string; data: EngineSnapshot }
export type HomeRuntime = Omit<Engine, 'data'> & { kind: 'runtime';
  view: { page: 'chat'; id: string } | { page: 'task'; id: string; revision?: number } | { page: 'board' } }
export type HomeTarget =
  | { kind: 'session'; id: string; projectId: string | null }
  | { kind: 'task'; id: string; tab: TaskTab }
  | HomeRuntime

export function homeProjects(projects: Snapshot['projects'], projectId: string | null, summaries: ProjectSummary[]) {
  const owners = new Map(projects.filter(p => !projectId || p.id === projectId).map(p => [p.path, p]))
  return summaries.flatMap(summary => {
    const owner = owners.get(summary.path)
    if (!owner || summary.status !== 'running' || !summary.runtimeId) return []
    return [{ owner, summary, identity: { projectId: owner.id, engineProjectId: summary.id, runtimeId: summary.runtimeId } }]
  })
}

// A dashboard link is never permission to restart an engine or redirect to a replacement object.
export function homeViewAvailable({ view }: HomeRuntime, data: EngineSnapshot) {
  if (view.page === 'board') return true
  if (view.page === 'chat') return data.sessions.some(session => session.id === view.id && activeMain(session))
  return data.tasks.some(task => task.id === view.id && !task.deletedAt && (view.revision === undefined ||
    (task.status === 'pending_review' && task.deliverySummary?.revision === view.revision)))
}
export type HomeItem = { key: string; title: string; project: string; status: string; updatedAt: string; target: HomeTarget }
export type HomeGroups = Record<'attention' | 'recent' | 'running' | 'done', HomeItem[]>

function chatKey(id: string, engine?: Pick<Engine, 'projectId' | 'engineProjectId'>) {
  return engine ? JSON.stringify(['chat', engine.projectId, engine.engineProjectId, id]) : `session:${id}`
}

export function homeItems(snapshot: Snapshot, projectId: string | null, engines: Engine[]): HomeGroups {
  const groups: HomeGroups = { attention: [], recent: [], running: [], done: [] }
  const projects = new Map(snapshot.projects.filter(p => projectId === null || p.id === projectId).map(p => [p.id, p.name]))
  const awaiting = new Set(snapshot.awaitingAnswerTaskIds)
  for (const task of snapshot.tasks) {
    const project = projects.get(task.projectId)
    if (project === undefined) continue
    const pending = awaiting.has(task.id)
    const status = boardStatus(task, pending)
    const group = taskGroup(task, pending)
    if (group === 'queued' || status === 'awaitingDependency' || status === 'awaitingIntegration') continue
    const section = group === 'done' ? 'done' : group === 'progress' ? 'running' : 'attention'
    const tab = status === 'ready' || status === 'delivered' ? 'acceptance'
      : status === 'review' || status === 'dependencyBlocked' ? 'plan' : 'execution'
    groups[section].push({ key: `task:${task.id}`, project, title: task.title, updatedAt: task.updatedAt,
      status: boardStatusLabel[status], target: { kind: 'task', id: task.id, tab } })
  }

  // Recents supply timestamps only. Resolve identity and current state from the owning snapshot.
  const messages = new Map<string, string>()
  for (const entry of snapshot.recentSessions ?? []) {
    const engine = 'engineProjectId' in entry ? entry : undefined
    if (engine && engine.target !== 'main') continue
    const key = chatKey(entry.id, engine)
    const previous = messages.get(key)
    if (entry.lastMessageAt && (!previous || previous < entry.lastMessageAt)) messages.set(key, entry.lastMessageAt)
  }
  function addChat(key: string, session: { name: string; updatedAt: string }, project: string,
    target: HomeTarget, busy: boolean, action?: string) {
    const last = messages.get(key)
    if (!action && !busy && !last) return
    const section = action ? 'attention' : busy ? 'running' : 'recent'
    groups[section].push({ key, title: session.name, project, target,
      status: action ?? (busy ? runtime.running : runtime.main), updatedAt: action || busy ? session.updatedAt : last! })
  }
  const empty = new Set(snapshot.emptySessionIds)
  const busy = new Set(snapshot.busySessionIds)
  for (const session of snapshot.sessions) {
    if (!activeMain(session) || empty.has(session.id)) continue
    const project = session.projectId === null ? (projectId === null ? text.ungrouped : undefined) : projects.get(session.projectId)
    if (project === undefined) continue
    addChat(chatKey(session.id), session, project,
      { kind: 'session', id: session.id, projectId: session.projectId }, busy.has(session.id))
  }
  for (const { data, projectId, engineProjectId, runtimeId } of engines) {
    const identity = { projectId, engineProjectId, runtimeId }
    const project = projects.get(identity.projectId)
    if (project === undefined || !identity.runtimeId || !identity.engineProjectId) continue
    const running = new Set(data.busySessionIds)
    for (const session of data.sessions) {
      if (!activeMain(session)) continue
      const action = session.pendingQuestionId ? boardStatusLabel.awaitingAnswer
        : session.pendingProposal ? text.proposal : data.browserHandoffs?.[session.id] ? text.handoff : undefined
      addChat(chatKey(session.id, identity), session, project,
        { kind: 'runtime', ...identity, view: { page: 'chat', id: session.id } }, running.has(session.id), action)
    }
    for (const task of data.tasks) {
      const status = taskCardStatus(task)
      if (task.deletedAt || status === 'queued') continue
      const section = status === 'completed' ? 'done' : status === 'running' || status === 'pausing' ? 'running' : 'attention'
      const review = status === 'pending_review' && task.deliverySummary
      groups[section].push({ key: JSON.stringify(['task', identity.projectId, identity.engineProjectId, task.id]),
        title: task.title, project, status: t.status[status],
        updatedAt: status === 'completed' ? deliveryTime(task.result?.deliveredAt) : task.updatedAt,
        target: { kind: 'runtime', ...identity, view: { page: 'task', id: task.id, ...(review && { revision: review.revision }) } } })
    }
  }
  for (const items of [groups.attention, groups.recent, groups.running]) {
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  groups.done.sort((a, b) => {
    const left = Date.parse(a.updatedAt)
    const right = Date.parse(b.updatedAt)
    if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0
    return Number.isFinite(right) ? right - left : -1
  })
  return groups
}

function deliveryTime(value?: string | null) {
  return value && Number.isFinite(Date.parse(value)) ? value : ''
}
