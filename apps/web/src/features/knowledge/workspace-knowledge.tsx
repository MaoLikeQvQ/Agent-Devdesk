import type { ChatSession, Project } from '@agent-devdesk/contracts'
import * as React from 'react'
import type { ProjectView } from '../runtime/knowledge/common'
import { KnowledgeHome } from './local-knowledge'

const WorkspaceManagement = React.lazy(() => import('./workspace-management'))
const ProjectManagement = React.lazy(async () => ({ default: (await import('../runtime/knowledge')).Knowledge }))

export type WorkspaceKnowledgeProps = {
  projects: Project[]
  sessions: ChatSession[]
  initialProjectId: string | null
  openSession: (id: string, projectId: string | null) => void
}

export function WorkspaceKnowledge(props: WorkspaceKnowledgeProps) {
  return <KnowledgeHome><WorkspaceManagement {...props} /></KnowledgeHome>
}

export function ProjectKnowledge(props: ProjectView) {
  const { id, runtimeId } = props.project
  return <KnowledgeHome key={id + '/' + runtimeId}><ProjectManagement {...props} /></KnowledgeHome>
}
