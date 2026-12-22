import type { ChatSession, Project } from '@agent-devdesk/contracts'
import { Knowledge } from '../runtime/knowledge'
import { useUi } from '../workbench/workbench-state'
import { RoleMemoryGraph } from './knowledge-page'
import { KnowledgeScope, useKnowledgeScope, workspaceLibrary } from './workspace-library'

type Props = {
  projects: Project[]
  sessions: ChatSession[]
  initialProjectId: string | null
  openSession: (id: string, projectId: string | null) => void
}

export function WorkspaceKnowledge({ projects, sessions, initialProjectId, openSession }: Props) {
  const sessionId = useUi(state => state.sessionId)
  const projectId = useKnowledgeScope(projects, initialProjectId ?? (sessionId ? null : 'overview'), true)
  const scope = <KnowledgeScope projects={projects} projectId={projectId} overview />

  // 浏览全部角色记忆只使用本机的原始记录，问答和资料管理始终限定在单个知识库。
  if (projectId === 'overview') return <RoleMemoryGraph projects={projects} scope={scope} />

  const project = workspaceLibrary(projectId)
  const available = sessions.filter(session => session.projectId === projectId && session.target === 'main' && !session.archived)
  return <Knowledge key={project.id} project={project} scope={scope} snapshot={{ tasks: [], sessions: available }} go={view => {
    if (view.page === 'chat' && available.some(item => item.id === view.id)) openSession(view.id, projectId)
  }} />
}
