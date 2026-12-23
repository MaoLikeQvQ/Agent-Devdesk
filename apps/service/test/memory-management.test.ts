import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { test } from 'node:test'
import type { MemoryEntry } from '@agent-devdesk/contracts'
import {
  memoryOverviewPageSize, type MemoryOverview, type MemoryImportResult, type MemoryExport,
} from '@agent-devdesk/contracts/engine/memory-management.js'
import { localKnowledgeFixture, manual, release } from './local-knowledge-fixture.js'

const api = '/api/resources/memory/'
const item = { title: '发布', content: '部署前检查', category: 'fact', enabled: false }

test('memory imports validate the entire file, require explicit ownership and never partially commit', async t => {
  const { post, store, checkout, close } = await localKnowledgeFixture()
  t.after(close)
  const first = { ...item, projectId: checkout.id }
  const count = () => store.db.prepare("SELECT count(*) FROM records WHERE kind='memory'").pluck().get()
  const before = count()
  for (const invalid of [
    { ...first, enabled: 'false' }, { ...first, title: 12 }, { ...first, content: {} },
    { ...first, category: 'invalid' }, { ...first, target: 'other' }, { ...first, title: 'x'.repeat(501) },
    { ...first, id: randomUUID(), version: 1 }, { ...first, projectId: '' }, item,
  ]) {
    await post(api + 'import', { memories: [first, invalid] }, 400)
    assert.equal(count(), before)
  }
  await post(api + 'import', [first, { ...first, projectId: randomUUID() }], 409)
  assert.equal(count(), before)
  assert.deepEqual(await post(api + 'import', [first, first]), { imported: 1, skipped: 1 })
  assert.deepEqual(await post(api + 'import', [first]), { imported: 0, skipped: 1 })
  assert.equal(count(), Number(before) + 1)
  const stored = store.db.prepare("SELECT body FROM records WHERE kind='memory' AND json_extract(body, '$.title')=?").pluck().get(item.title)
  assert.equal(JSON.parse(String(stored)).enabled, false)
  assert.equal(JSON.parse(String(stored)).projectId, checkout.id)
  assert.equal(JSON.parse(String(stored)).target, 'main')
})

test('export and retry preserve identifiers, versions and grants without overwriting local changes', async t => {
  const { post, checkout, store, app, headers, close } = await localKnowledgeFixture()
  t.after(close)
  const original = await post<MemoryEntry>('/api/resources/memory', { ...item, projectId: checkout.id, target: 'worker', version: 0 })
  const updated = await post<MemoryEntry>('/api/resources/memory', { ...original, enabled: true })
  const result = await app.inject({ url: api + 'export', headers })
  assert.equal(result.statusCode, 200, result.body)
  assert.equal(result.headers['cache-control'], 'no-store')
  const file = result.json<MemoryExport>()
  assert.deepEqual(file.memories.find(row => row.id === updated.id), updated)
  const retry = () => post<MemoryImportResult>(api + 'import', file)
  assert.deepEqual(await retry(), { imported: 0, skipped: file.memories.length })
  await post(api + 'remove', updated)
  assert.equal((await retry()).imported, 1)
  const record = () => JSON.parse(String(store.db.prepare("SELECT body FROM records WHERE kind='memory' AND id=?").pluck().get(updated.id)))
  assert.deepEqual(record(), updated)
  const changed = await post<MemoryEntry>('/api/resources/memory', { ...updated, title: '变更' })
  const injected = { ...updated, id: randomUUID() }
  for (const conflict of [updated, { ...changed, projectId: null }, { ...changed, target: 'main' }]) {
    await post(api + 'import', { ...file, memories: [injected, conflict] }, 409)
    assert.deepEqual(record(), changed)
    assert.equal(store.db.prepare("SELECT body FROM records WHERE kind='memory' AND id=?").get(injected.id), undefined)
  }
})

test('the management overview resolves all stores once, including inactive entries, with no projection into Agent grants', async t => {
  const { post, checkout, store, active, learned, disabled, stockEntry, stockDir, close } = await localKnowledgeFixture()
  t.after(close)
  const native = store.workspaceMemory!(checkout.id)!
  const project = native.create({ role: 'worker', scope: 'project', type: 'fact', title: '项目', content: '内部版本' })
  const global = native.create({ role: 'taskLead', scope: 'global', type: 'decision', title: '全局', content: '全局版本' })
  const ungrouped = store.workspaceMemory!(null)!.knowledge!
  ungrouped.manage({ action: 'create', kind: 'fact', title: '未分组', content: '仅自己', tags: [], topic: '', roles: [] })
  const privateEntry = ungrouped.search({ q: '' }).hits[0]
  const inactive = manual(active.index, '暂停召回的资料')
  active.manage({ action: 'disable', id: inactive.id, expectedVersion: inactive.version })
  const original = await post<MemoryEntry>('/api/resources/memory', { ...item, projectId: checkout.id, target: 'worker', version: 0, enabled: true })
  const query = (q: string) => post<MemoryOverview>(api + 'overview', { q })
  const result = await query('')
  assert.equal(result.failures, 0)
  for (const record of [original, disabled, learned, project, global, privateEntry]) {
    assert.equal(result.items.filter(m => m.entry.id === record.id).length, 1)
  }
  const copies = result.items.filter(m => m.entry.id === stockEntry.id)
  assert.equal(new Set(copies.map(m => m.key)).size, 2)
  assert.ok(copies.some(m => m.family === 'knowledge' && m.projectId === checkout.id && m.entry.status === 'disabled'))
  assert.ok(copies.some(m => m.family === 'knowledge' && m.projectId !== checkout.id && m.entry.content === release.stock))
  assert.deepEqual(readdirSync(stockDir).filter(name => name.endsWith('.sqlite')), ['knowledge.sqlite'])
  assert.equal(result.items.find(m => m.entry.id === privateEntry.id)?.owner, '未分组')
  assert.equal(result.items.find(m => m.entry.id === global.id)?.owner, '全局')
  assert.equal((await query('回归')).items.some(m => m.entry.content.includes(release.checkout)), true)
  assert.equal(active.learning.status().pending, 1)
  assert.ok(!native.selectForRequest('main').index.some(m => m.id.endsWith(original.id)))
  assert.equal(ungrouped.agentMatches({ role: 'main' }, '仅自己').length, 0)
  await post(api + 'overview', { q: '', target: 'main' }, 400)
})

test('overview paginates a mixed import with tied timestamps across owners without losing or repeating entries', async t => {
  const { post, checkout, store, close } = await localKnowledgeFixture()
  t.after(close)
  const [other] = store.projects().filter(p => p.id !== checkout.id)
  const ids = [checkout.id, other.id, null]
  const memories = Array.from({ length: 2 * memoryOverviewPageSize + 1 }, (_, i) => ({
    ...item, title: '示例导入-' + i, target: i % 2 ? 'worker' : 'taskLead', projectId: ids[i % ids.length],
  }))
  await post(api + 'import', { memories })
  const query = (after?: MemoryOverview['next']) => post<MemoryOverview>(api + 'overview', { q: '示例导入-', after })
  const first = await query()
  const second = await query(first.next)
  const last = await query(second.next)
  assert.ok(first.next && second.next && !last.next)
  assert.deepEqual([first, second, last].map(page => page.items.length), [memoryOverviewPageSize, memoryOverviewPageSize, 1])
  const entries = [...first.items, ...second.items, ...last.items]
  assert.deepEqual(entries.map(i => i.key), entries.map(i => i.key).sort())
  assert.deepEqual(new Set(entries.map(i => i.entry.title)), new Set(memories.map(i => i.title)))
})

test('editing through overview targets the original native store, preserves grants and checks the current version', async t => {
  const { post, checkout, store, running, unloaded, close } = await localKnowledgeFixture()
  t.after(close)
  const service = store.workspaceMemory!(checkout.id)!
  for (const scope of ['project', 'global'] as const) {
    const entry = service.create({ role: 'worker', scope, type: 'decision', title: '首选', content: '原始' })
    const ref = { ownerId: scope === 'project' ? running.id : 'global', id: entry.id, expectedVersion: entry.version }
    const edit = { ...ref, action: 'edit', title: '改名', content: '已编辑' }
    await post(api + 'engine', { ...edit, role: 'main' }, 400)
    await post(api + 'engine', { ...edit, ownerId: unloaded.id }, 503)
    await post(api + 'engine', { ...edit, ownerId: scope === 'project' ? 'global' : running.id }, 503)
    assert.deepEqual(service.get(entry.id), entry)
    await post(api + 'engine', edit)
    const saved = service.get(entry.id)
    assert.deepEqual(saved, { ...entry, title: edit.title, content: edit.content, version: 2, updatedAt: saved.updatedAt })
    await post(api + 'engine', edit, 409)
    await post(api + 'engine', { ...ref, action: 'remove' }, 409)
    await post(api + 'engine', { ...ref, action: 'remove', expectedVersion: saved.version })
    assert.throws(() => service.get(entry.id))
  }
})
