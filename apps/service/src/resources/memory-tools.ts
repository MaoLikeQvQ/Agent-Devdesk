import type { AgentTarget, MemoryEntry, MemoryProposal, ResourceUse } from '@agent-devdesk/contracts'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { randomUUID } from 'node:crypto'
import { Type } from 'typebox'
import { z } from 'zod'
import { AppError, now } from '../domain/domain.js'
import type { Store } from '../storage/store.js'
import { effectiveHarness, memory, owner, visibleMemories } from './resources.js'

const scope = z.enum(['project', 'global'])
const role = memory.shape.target
const category = memory.shape.category
const after = memory.pick({ title: true, content: true }).extend({ role, scope, type: category })
const id = z.string().uuid()
const proposal = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), after }).strict(),
  z.object({ operation: z.literal('update'), id, after }).strict(),
  z.object({ operation: z.literal('delete'), id }).strict(),
])
const search = z.object({
  q: z.string().max(500).default(''), scope: scope.optional(), type: category.optional(), role: role.optional(),
}).strict()

function result(details: object) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details }
}

// Use a connection-local index so existing databases need no migration.
// The authorization and enabled-state filter still applies to every match.
function phraseMatches(store: Store, q: string) {
  if (!q) return new Set<string>()
  if (!store.db.prepare("SELECT 1 FROM sqlite_temp_master WHERE name='memory_fts'").get()) {
    store.db.transaction(() => {
      store.db.exec(`
        CREATE VIRTUAL TABLE temp.memory_fts USING fts5(id UNINDEXED, title, content);
        INSERT INTO memory_fts SELECT id, json_extract(body,'$.title'), json_extract(body,'$.content')
          FROM main.records WHERE kind='memory';
        CREATE TEMP TRIGGER memory_added AFTER INSERT ON main.records WHEN NEW.kind='memory' BEGIN
          DELETE FROM memory_fts WHERE id=NEW.id;
          INSERT INTO memory_fts VALUES (NEW.id, json_extract(NEW.body,'$.title'), json_extract(NEW.body,'$.content'));
        END;
        CREATE TEMP TRIGGER memory_removed AFTER DELETE ON main.records WHEN OLD.kind='memory' BEGIN
          DELETE FROM memory_fts WHERE id=OLD.id;
        END;
      `)
    })()
  }
  const literal = '"' + q.replaceAll('"', '""') + '"'
  const rows = store.db.prepare('SELECT id FROM memory_fts WHERE memory_fts MATCH ?').all(literal) as { id: string }[]
  return new Set(rows.map(row => row.id))
}

export function memoryTools(store: Store, projectId: string, target: AgentTarget,
  context: Pick<ResourceUse, 'runId' | 'sessionId' | 'taskId'> = { runId: randomUUID() }): ToolDefinition[] {
  const { runId, sessionId } = context
  const origin = { projectId, target }
  const profile = () => effectiveHarness(store, origin)
  const entries = (requested: AgentTarget) => {
    if (target !== 'main' && target !== requested) throw new AppError(403, 'MEMORY_FORBIDDEN', '不能读取其他角色的记忆')
    return visibleMemories(store, { projectId, target: requested }, profile())
  }
  function read(key: string) {
    for (const group of target === 'main' ? role.options : [target]) {
      const entry = entries(group).find(item => item.id === key)
      if (entry) return entry
    }
    throw new AppError(404, 'MEMORY_UNAVAILABLE', '记忆不存在或当前角色不可用')
  }
  const categoryType = Type.Union(category.options.map(value => Type.Literal(value)))
  const scopeType = Type.Union(scope.options.map(value => Type.Literal(value)))
  const roleType = Type.Union(role.options.map(value => Type.Literal(value)))
  const tools: ToolDefinition[] = [{
    name: 'search_memory', label: '搜索记忆',
    description: '按标题和正文搜索记忆，最多返回最近更新的 100 条摘要。默认当前角色，只有 Main 可显式指定其他角色。',
    parameters: Type.Object({
      q: Type.Optional(Type.String({ maxLength: 500 })), scope: Type.Optional(scopeType),
      type: Type.Optional(categoryType), role: Type.Optional(roleType),
    }, { additionalProperties: false }),
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const input = search.parse(params)
      const q = input.q.toLowerCase()
      const candidates = entries(input.role ?? target)
      const phrases = phraseMatches(store, q)
      const matches = candidates.filter(entry =>
        (!input.scope || input.scope === (entry.projectId ? 'project' : 'global')) &&
        (!input.type || input.type === entry.category) &&
        (entry.title.toLowerCase().includes(q) || entry.content.toLowerCase().includes(q) || phrases.has(entry.id)))
      matches.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      return result(matches.slice(0, 100).map(summary))
    },
  }, {
    name: 'read_memory', label: '读取记忆', description: '根据搜索结果的 id 读取记忆正文和当前版本。',
    parameters: Type.Object({ id: Type.String() }, { additionalProperties: false }),
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const entry = read(z.object({ id }).strict().parse(params).id)
      return result({ ...summary(entry), content: entry.content })
    },
  }]
  if (target !== 'main' || !sessionId) return tools
  tools.push({
    name: 'propose_memory', label: '提议修改记忆',
    description: '新增填写 after，修改填写 id 和完整 after，删除仅填写 id。不能改变原角色或范围。用户须在当前主会话中于 30 分钟内确认。',
    parameters: Type.Object({
      operation: Type.Union([Type.Literal('create'), Type.Literal('update'), Type.Literal('delete')]),
      id: Type.Optional(Type.String()),
      after: Type.Optional(Type.Object({
        role: roleType, scope: scopeType, type: categoryType,
        title: Type.String({ minLength: 1, maxLength: 500 }), content: Type.String({ maxLength: 50000 }),
      }, { additionalProperties: false })),
    }, { additionalProperties: false }),
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const input = proposal.parse(params)
      const session = store.session(sessionId)
      if (session.projectId !== projectId || session.target !== 'main') throw new AppError(403, 'MEMORY_FORBIDDEN', '请在原主会话操作')
      const before = input.operation === 'create' ? null : read(input.id)
      const value = input.operation === 'delete' ? null : input.after
      if (value && before && (value.role !== before.target || value.scope !== summary(before).scope)) {
        throw new AppError(409, 'MEMORY_CONFLICT', '不能变更记忆的角色或范围')
      }
      if (value && !(value.scope === 'project' ? profile().projectMemory : profile().globalMemory)) {
        throw new AppError(403, 'MEMORY_DISABLED', '该范围已关闭记忆')
      }
      const item: MemoryProposal = {
        runId, sessionId, ...origin, id: randomUUID(), createdAt: now(), operation: input.operation, status: 'pending', before,
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        after: value ? {
          projectId: value.scope === 'global' ? null : projectId, target: value.role, enabled: true,
          title: value.title, content: value.content, category: value.type,
        } : null,
      }
      store.db.prepare('INSERT INTO records VALUES (?,?,?,?)').run('memoryProposal', item.id, owner(origin), JSON.stringify(item))
      return result({ id: item.id, status: item.status, expiresAt: item.expiresAt })
    },
  })
  return tools
}

function summary({ id, target, projectId, category, title, version, createdAt, updatedAt }: MemoryEntry) {
  return { id, role: target, scope: projectId ? 'project' : 'global', type: category, title, version, createdAt, updatedAt }
}
