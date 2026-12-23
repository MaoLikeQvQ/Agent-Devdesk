import { useState } from 'react'
import { Knowledge } from '../runtime/knowledge'
import { MemoryGraph } from './knowledge-page'
import type { WorkspaceKnowledgeProps } from './workspace-knowledge'
import { KnowledgeScope, workspaceLibrary } from './workspace-library'

export default function WorkspaceManagement({ projects, sessions, initialProjectId, openSession }: WorkspaceKnowledgeProps) {
  // Opening management always starts at all memories. A temporary filter
  // must not silently switch the project edited in learning settings.
  const [selected, select] = useState<string | null>('overview')
  const projectId = selected === null || projects.some(project => project.id === selected) ? selected : 'overview'
  const scope = <KnowledgeScope projects={projects} projectId={projectId} filter={select} />

  if (projectId === 'overview') return <MemoryGraph projects={projects} sessions={sessions}
    initialProjectId={initialProjectId} openSession={openSession} scope={scope} />

  const project = workspaceLibrary(projectId)
  const available = sessions.filter(session => session.projectId === projectId && session.target === 'main' && !session.archived)
  return <Knowledge key={project.id} project={project} scope={scope} snapshot={{ tasks: [], sessions: available }} go={view => {
    if (view.page === 'chat' && available.some(item => item.id === view.id)) openSession(view.id, projectId)
  }} />
}
