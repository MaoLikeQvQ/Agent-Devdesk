import type { MemoryEntry, MemoryProposal } from '@agent-devdesk/contracts'
import type {
  MemoryCreate, MemoryEntry as EngineMemoryEntry, MemoryProposal as EngineProposal,
} from '@agent-devdesk/contracts/engine/memory.js'

// Only the workspace run identity is stored beside the chat. The proposal,
// including its review state, remains authoritative in the engine database.
export type ProposalLink = Pick<MemoryProposal, 'projectId' | 'runId' | 'createdAt' | 'id'> & {
  sessionId: string
  expiresAt: string
}

function fields(projectId: string, value: MemoryCreate) {
  return {
    projectId: value.scope === 'project' ? projectId : null,
    target: value.role, category: value.type, enabled: true, title: value.title, content: value.content,
  }
}

export function workspaceMemoryEntry(projectId: string, entry: EngineMemoryEntry): MemoryEntry {
  return {
    ...fields(projectId, entry), id: entry.id, version: entry.version,
    createdAt: entry.createdAt, updatedAt: entry.updatedAt,
  }
}

export function workspaceProposal(link: ProposalLink, item: EngineProposal): MemoryProposal {
  return {
    ...link, target: 'main', operation: item.operation, expiresAt: item.expiresAt, status: item.status,
    before: item.before && workspaceMemoryEntry(link.projectId, item.before),
    after: item.after && fields(link.projectId, item.after),
  }
}
