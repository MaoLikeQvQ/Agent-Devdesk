import { Knowledge } from '../runtime/knowledge'
import { useUi } from '../workbench/workbench-state'
import { RoleMemoryGraph } from './knowledge-page'
import type { WorkspaceKnowledgeProps } from './workspace-knowledge'
import { KnowledgeScope, useKnowledgeScope, workspaceLibrary } from './workspace-library'

export default function WorkspaceManagement({ projects, sessions, initialProjectId, openSession }: WorkspaceKnowledgeProps) {
  const sessionId = useUi(state => state.sessionId)
  const projectId = useKnowledgeScope(projects, initialProjectId ?? (sessionId ? null : 'overview'), true)
  const scope = <KnowledgeScope projects={projects} projectId={projectId} overview />

  // 角色记忆总览不对应可调整学习设置的知识库。
  if (projectId === 'overview') return <RoleMemoryGraph projects={projects} scope={scope} />

  const project = workspaceLibrary(projectId)
  const available = sessions.filter(session => session.projectId === projectId && session.target === 'main' && !session.archived)
  return <Knowledge key={project.id} project={project} scope={scope} snapshot={{ tasks: [], sessions: available }} go={view => {
    if (view.page === 'chat' && available.some(item => item.id === view.id)) openSession(view.id, projectId)
  }} />
}
