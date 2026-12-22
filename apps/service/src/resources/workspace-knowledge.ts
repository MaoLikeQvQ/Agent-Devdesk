import type { AgentTarget } from '@agent-devdesk/contracts'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { z } from 'zod'
import { AppError } from '../domain/domain.js'
import type { Store } from '../storage/store.js'
import { effectiveHarness } from './resources.js'

function result(details: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details }
}

// Old task IDs cannot authorize access to an engine task. These readers have
// only the project and role grants, including after an actor is reused.
export function workspaceKnowledgeTools(store: Store, projectId: string | null, target: AgentTarget): ToolDefinition[] {
  function access() {
    if (projectId === null && target !== 'main') return
    const knowledge = store.workspaceMemory?.(projectId)?.knowledge
    if (!knowledge?.recall) return
    const harness = projectId && effectiveHarness(store, { projectId, target })
    if (harness && !harness.projectMemory) return
    return knowledge
  }
  if (!access()) return []
  const reader = { role: target }
  const unavailable = () => new AppError(404, 'KNOWLEDGE_MISSING', '资料不存在或已不可见')
  // Role memories are exposed by search_memory/read_memory under their own
  // harness grants. Ungrouped sessions have no such grants.
  const knowledgeId = /^K[SD]?-/
  return [{
    name: 'search_knowledge', label: '搜索知识库',
    description: '按关键词查找当前会话范围和角色可用的知识和案例。历史经验须在本次任务中重新核实。',
    parameters: Type.Object({ q: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }),
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const { q } = z.strictObject({ q: z.string().trim().min(1).max(500) }).parse(params)
      const knowledge = access()
      if (!knowledge) throw unavailable()
      return result(knowledge.agentMatches(reader, q).filter(entry => knowledgeId.test(entry.id))
        .map(({ id, title, version, type }) => ({ id, title, version, type })))
    },
  }, {
    name: 'read_knowledge', label: '读取知识库',
    description: '按知识库搜索结果的 ID 和版本读取知识正文。',
    parameters: Type.Object({
      id: Type.String({ minLength: 1, maxLength: 160 }), version: Type.Integer({ minimum: 1 }),
    }, { additionalProperties: false }),
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const { id, version } = z.strictObject({ id: z.string().max(160), version: z.number().int().positive() }).parse(params)
      const knowledge = access()
      if (!knowledge || !knowledgeId.test(id)) throw unavailable()
      return result(knowledge.readForAgent(reader, id, version))
    },
  }]
}
