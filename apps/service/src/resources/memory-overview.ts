import type { MemoryEntry, MemoryProposal } from '@agent-devdesk/contracts'
import type { MemoryEntry as EngineMemory } from '@agent-devdesk/contracts/engine/memory.js'
import {
  managedMemoryMutation, memoryOverviewQuery, memoryOverviewPageSize as pageSize,
  type ManagedMemory, type MemoryCursor, type MemoryOverview,
} from '@agent-devdesk/contracts/engine/memory-management.js'
import type Database from 'better-sqlite3'
import type { FastifyInstance } from 'fastify'
import { AppError } from '../domain/domain.js'
import { publicHit } from '../engine/knowledge-index.js'
import type { KnowledgeRow } from '../engine/knowledge-types.js'
import { bindings, openLocal, verifyBinding, type Binding } from '../engine/local-discovery.js'
import { memoryReader } from '../engine/local-memory.js'
import type { LocalContext } from '../engine/local-types.js'
import { validKnowledge } from '../engine/local-validity.js'
import { MemoryService } from '../engine/memory.js'
import type { ProjectRegistry } from '../engine/project-registry.js'
import type { Store } from '../storage/store.js'
import { owner as memoryOwner } from './memory-transfer.js'

const unavailable = () => new AppError(503, 'MEMORY_UNAVAILABLE', '记忆库暂不可用，请刷新后重试')

function context(store: Store, registry: ProjectRegistry | undefined, q: string): LocalContext {
  if (!registry) throw unavailable()
  const deadline = performance.now() + 5000
  return { store, registry, q, limit: pageSize, check() {
    if (performance.now() > deadline) throw unavailable()
  } }
}

// Keep only one page per source while merging. Include the storage family
// and owner in the cursor because unrelated projects can reuse a local ID.
function overview(ctx: LocalContext, after?: MemoryCursor): MemoryOverview {
  const { store, registry, q, check } = ctx
  const base = registry.config.root
  const items: ManagedMemory[] = []
  const proposals: MemoryProposal[] = []
  const time = (item: ManagedMemory) => item.entry.updatedAt ?? ''
  const compare = (a: ManagedMemory, b: ManagedMemory) => time(a) === time(b)
    ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    : (time(a) > time(b) ? -1 : 1)
  let failures = 0
  const args = { q, before: after?.updatedAt ?? null }
  const workspace = store.db.prepare<{ q: string; before: string | null; owner: string }, { id: string; body: string }>(`
    SELECT id, body, COALESCE(json_extract(body,'$.updatedAt'),'') stamp FROM records
    WHERE kind='memory' AND owner=@owner AND (@before IS NULL OR stamp<=@before)
      AND (@q='' OR instr(lower(json_extract(body,'$.title') || char(10) || json_extract(body,'$.content')),lower(@q)))
    ORDER BY stamp DESC, id`)
  const pending = store.db.prepare<[string], { body: string }>(`
    SELECT body FROM records WHERE kind='memoryProposal' AND owner=?
      AND json_extract(body,'$.status')='pending' AND json_extract(body,'$.expiresAt') IS NULL`)
  const recent = store.db.prepare<[string], { id: string; used: string }>(`
    SELECT json_extract(body,'$.memory.id') id, COALESCE(json_extract(body,'$.lastAt'),json_extract(body,'$.createdAt')) used
    FROM records WHERE kind='resourceUse' AND owner=? ORDER BY rowid DESC LIMIT 100`)
  const usage = new Map<string, { count: number; last: string }>()
  for (const binding of bindings(ctx).values()) {
    check()
    const { owner: { name: owner, scope, id: ownerId }, workspaceId } = binding
    const identity = (family: ManagedMemory['family'], id: string) => ({ key: family + '/' + ownerId + '/' + id, owner, ownerId })
    function add(item: ManagedMemory) {
      if (after && time(item) === after.updatedAt && item.key <= after.key) return false
      items.push(item)
      return true
    }
    function trim() {
      items.sort(compare)
      if (items.length > pageSize + 1) items.length = pageSize + 1
    }
    try { verifyBinding(binding) }
    catch { failures++; continue }
    if (scope === 'global' || workspaceId) {
      for (const target of ['main', 'taskLead', 'worker'] as const) {
        const key = memoryOwner({ projectId: workspaceId ?? null, target })
        let count = 0
        for (const row of workspace.iterate({ ...args, owner: key })) {
          const entry: MemoryEntry = JSON.parse(row.body)
          if (entry.id !== row.id || entry.target !== target || entry.projectId !== (workspaceId ?? null)) continue
          if (add({ ...identity('workspace', entry.id), family: 'workspace', entry, usageCount: 0 }) && ++count > pageSize) break
        }
        if (!workspaceId) continue
        for (const row of pending.iterate(key)) proposals.push(JSON.parse(row.body))
        for (const { id, used } of recent.iterate(key)) {
          if (!id) continue
          const stats = usage.get(id) ?? { count: 0, last: '' }
          stats.count++
          if (used > stats.last) stats.last = used
          usage.set(id, stats)
        }
      }
      trim()
    }
    if (scope !== 'global' && !binding.storageId) continue
    if (scope !== 'ungrouped') {
      try {
        const db = openLocal(base, binding, 'memory')
        if (db) try {
          const read = memoryReader(db, binding, false)
          const rows = db.prepare<typeof args & { scope: string }, EngineMemory>(`
            SELECT id, scope, role, title, content, type, version, createdAt, updatedAt FROM memory_entries
            WHERE scope=@scope AND (@before IS NULL OR updatedAt<=@before)
              AND (@q='' OR instr(lower(title || char(10) || content),lower(@q)))
            ORDER BY updatedAt DESC, id`)
          let count = 0
          for (const entry of rows.iterate({ ...args, scope })) {
            check()
            if (!read(entry.id)) continue
            if (add({ ...identity('memory', entry.id), family: 'memory', entry }) && ++count > pageSize) break
          }
        } finally { db.close() }
      } catch { failures++ }
      trim()
    }
    if (!binding.storageId) continue
    try {
      const db = openLocal(base, binding, 'knowledge')
      if (db) try {
        readKnowledge(ctx, binding, db, args, entry => add({
          ...identity('knowledge', entry.id), family: 'knowledge', entry: publicHit(entry), projectId: workspaceId,
        }))
      } finally { db.close() }
    } catch { failures++ }
    trim()
  }
  check()
  for (const item of items) {
    if (item.family !== 'workspace') continue
    const stats = usage.get(item.entry.id)
    if (stats) { item.usageCount = stats.count; item.lastUsedAt = stats.last }
  }
  const last = items[pageSize - 1]
  const next = items.length > pageSize ? { key: last.key, updatedAt: time(last) } : undefined
  return { items: items.slice(0, pageSize), proposals, failures, next }
}

function readKnowledge(ctx: LocalContext, binding: Binding, db: Database.Database, args: { q: string; before: string | null },
  add: (row: KnowledgeRow) => boolean) {
  let raw: Database.Database | undefined
  const engine = () => raw ??= openLocal(ctx.registry.config.root, binding, 'pidone')
  const env = { db, engine, store: ctx.store, workspaceId: binding.workspaceId, root: binding.root, check: ctx.check }
  try {
    const rows = db.prepare<typeof args, { id: string; payload: string }>(`
      SELECT id, payload FROM knowledge WHERE task IS NULL AND (@before IS NULL OR updated<=@before)
        AND (@q='' OR instr(lower(json_extract(payload,'$.title') || char(10) || json_extract(payload,'$.content')), lower(@q)))
      ORDER BY updated DESC, id`)
    let count = 0
    for (const { id, payload } of rows.iterate(args)) {
      const row: KnowledgeRow = JSON.parse(payload)
      if (row.id !== id || !validKnowledge(row, env, 'manage')) continue
      if (add(row) && ++count > pageSize) break
    }
  } finally { raw?.close() }
}

export function registerMemoryOverview(app: FastifyInstance, store: Store, registry: () => ProjectRegistry | undefined) {
  app.post('/api/resources/memory/overview', request => {
    const { q, after } = memoryOverviewQuery.parse(request.body)
    return overview(context(store, registry(), q), after)
  })
  app.post('/api/resources/memory/engine', request => {
    const input = managedMemoryMutation.parse(request.body)
    const ctx = context(store, registry(), '')
    const binding = bindings(ctx).get(input.ownerId)
    if (!binding || binding.owner.scope === 'ungrouped') throw unavailable()
    try { verifyBinding(binding) } catch { throw unavailable() }
    // Verify the original store and open only that side. Looking up a global
    // ID through a random project can mask it with an unrelated local ID.
    const db = openLocal(ctx.registry.config.root, binding, 'memory')
    if (!db) throw unavailable()
    const path = db.name
    try {
      if (!memoryReader(db, binding, false)(input.id)) throw unavailable()
    } finally { db.close() }
    const memory = binding.owner.scope === 'global' ? new MemoryService(':memory:', path) : new MemoryService(path, ':memory:')
    try {
      if (input.action === 'remove') memory.delete(input.id, input.expectedVersion)
      else memory.update(input.id, {
        title: input.title, content: input.content, type: memory.get(input.id).type, expectedVersion: input.expectedVersion,
      })
      return { ok: true }
    } finally { memory.close() }
  })
}
