import type { MemoryEntry } from '@agent-devdesk/contracts'
import {
  memoryExportSchema, memoryFileLimit, memoryImportSchema, type MemoryImport, type MemoryImportResult,
} from '@agent-devdesk/contracts/engine/memory-management.js'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { AppError, now } from '../domain/domain.js'
import type { Store } from '../storage/store.js'

type Item = MemoryImport['memories'][number]
export const owner = (entry: Pick<MemoryEntry, 'projectId' | 'target'>) => (entry.projectId ?? 'global') + '/' + entry.target
const contents = (entry: Item) => JSON.stringify([
  entry.projectId, entry.target, entry.category, entry.title, entry.content, entry.enabled,
])

function* workspaceEntries(store: Store, projects: Set<string>) {
  const rows = store.db.prepare<[], { id: string; owner: string; body: string }>(
    "SELECT id, owner, body FROM records WHERE kind='memory' ORDER BY rowid")
  for (const row of rows.iterate()) {
    const entry: MemoryEntry = JSON.parse(row.body)
    if (entry.projectId !== null && !projects.has(entry.projectId)) continue
    if (entry.id !== row.id || owner(entry) !== row.owner) {
      throw new AppError(409, 'MEMORY_OWNER', '记忆归属与原记录不一致，请核对后重试')
    }
    yield entry
  }
}

function importMemories(store: Store, { memories }: MemoryImport): MemoryImportResult {
  const projects = new Set(store.projects().map(p => p.id))
  const legacy = new Set<string>()
  for (const entry of memories) {
    if (entry.projectId !== null && !projects.has(entry.projectId))
      throw new AppError(409, 'MEMORY_PROJECT', '找不到记忆所属的项目，未导入任何记录')
    if (!('id' in entry)) legacy.add(contents(entry))
  }
  // A legacy file has no IDs. Keep only its candidate set in memory, never
  // duplicate the entire local library to detect a retry.
  if (legacy.size) {
    for (const existing of workspaceEntries(store, projects)) {
      legacy.delete(contents(existing))
      if (!legacy.size) break
    }
  }
  const read = store.db.prepare<[string], { owner: string; body: string }>(
    "SELECT owner, body FROM records WHERE kind='memory' AND id=?")
  const insert = store.db.prepare("INSERT INTO records(kind,id,owner,body) VALUES ('memory',?,?,?)")
  const stamp = now()
  let imported = 0
  for (const entry of memories) {
    if ('id' in entry) {
      const row = read.get(entry.id)
      if (row) {
        const current: MemoryEntry = JSON.parse(row.body)
        if (row.owner !== owner(entry) || current.id !== entry.id || current.version !== entry.version || contents(current) !== contents(entry))
          throw new AppError(409, 'MEMORY_CONFLICT', '记忆与已有版本或归属冲突，未导入任何记录')
        continue
      }
    } else if (!legacy.delete(contents(entry))) continue
    const saved = 'id' in entry ? entry : { ...entry, id: randomUUID(), version: 1, createdAt: stamp, updatedAt: stamp }
    insert.run(saved.id, owner(entry), JSON.stringify(saved))
    imported++
  }
  return { imported, skipped: memories.length - imported }
}

export function registerMemoryTransfer(app: FastifyInstance, store: Store) {
  app.post('/api/resources/memory/import', { bodyLimit: memoryFileLimit }, request => {
    const input = memoryImportSchema.safeParse(request.body)
    if (!input.success) throw new AppError(400, 'MEMORY_FILE', '记忆格式或归属无效，未导入任何记录')
    return store.db.transaction(() => importMemories(store, input.data))()
  })
  app.get('/api/resources/memory/export', (_, reply) => {
    reply.header('Cache-Control', 'no-store')
    const memories = [...workspaceEntries(store, new Set(store.projects().map(p => p.id)))]
    if (!memories.length) throw new AppError(404, 'MEMORY_EMPTY', '暂无可导出的工作台记忆')
    const file = memoryExportSchema.parse({ format: 'devdesk-workspace-memory-v2', exportedAt: now(), memories })
    if (Buffer.byteLength(JSON.stringify(file)) > memoryFileLimit)
      throw new AppError(413, 'MEMORY_SIZE', '记忆文件超过 16 MB，无法一次导出')
    return file
  })
}
