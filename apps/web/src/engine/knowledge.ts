import type {
  KnowledgeAnswer, KnowledgeDetail, KnowledgeDocumentInput, KnowledgeHit, KnowledgeMutation,
  KnowledgeQuery, KnowledgeResults, KnowledgeSettings, KnowledgeStatus,
  WorkReviewInput, WorkReviewResult,
} from '@agent-devdesk/contracts/engine/knowledge.js'
import type { Scope } from './transport'

export function knowledge({ read, write }: Scope) {
  return {
    status: (signal?: AbortSignal) => read<KnowledgeStatus>('/knowledge/status', signal),
    search: (input: KnowledgeQuery, signal?: AbortSignal) =>
      write<KnowledgeResults>('/knowledge/search', input, 'POST', signal),
    ask: (input: KnowledgeQuery, signal: AbortSignal) =>
      write<KnowledgeAnswer>('/knowledge/ask', input, 'POST', signal),
    detail: ({ id, version }: Pick<KnowledgeHit, 'id' | 'version'>, signal?: AbortSignal) =>
      write<KnowledgeDetail>('/knowledge/detail', { id, version }, 'POST', signal),
    manage: (input: KnowledgeMutation) => write<KnowledgeStatus>('/knowledge/manage', input),
    review: (input: WorkReviewInput, signal?: AbortSignal) =>
      write<WorkReviewResult>('/knowledge/review', input, 'POST', signal),
    documents: (input: KnowledgeDocumentInput) => write<KnowledgeStatus>('/knowledge/documents', input),
    settings: (input: KnowledgeSettings) => write<KnowledgeStatus>('/knowledge/settings', input),
    retry: () => write<KnowledgeStatus>('/knowledge/retry', {}),
  }
}
