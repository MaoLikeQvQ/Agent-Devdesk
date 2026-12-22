import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AgentTarget, MemoryEntry, MemoryProposal, ResourceUse, AgentHarness } from '@agent-devdesk/contracts'
import Fastify from 'fastify'
import { AppError } from '../src/domain/domain.js'
import { MemoryContext, selectMemory } from '../src/resources/memory-context.js'
import { registerResourceRoutes } from '../src/resources/resources.js'
import { memoryTools } from '../src/resources/memory-tools.js'
import { Store } from '../src/storage/store.js'
import { MemoryService } from '../src/engine/memory.js'

function fixture(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), 'devdesk-memory-'))
  const store = new Store(':memory:')
  const app = Fastify()
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) return reply.code(error.status).send({ code: error.code })
    throw error
  })
  registerResourceRoutes(app, store, data)
  t.after(async () => {
    await app.close()
    store.db.close()
    rmSync(data, { recursive: true, force: true })
  })
  const project = () => store.saveProject({ id: randomUUID(), path: data, branch: 'main', name: 'test' }).id
  const projectId = project()
  const other = project()
  const runId = randomUUID()
  const sessionId = store.createSession(projectId).id
  const another = store.createSession(projectId).id
  const session = async (id = sessionId) => (await app.inject('/api/sessions/' + id + '/memory?projectId=' + projectId))
    .json<{ proposals: MemoryProposal[]; usage: ResourceUse[] }>()
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: '/api/resources/' + path, payload })
  const get = async (target = 'main', id = projectId) =>
    (await app.inject('/api/resources?target=' + target + '&projectId=' + id))
      .json<{ memories: MemoryEntry[]; proposals: MemoryProposal[]; usage: ResourceUse[]; harness: AgentHarness }>()
  const tools = (target: AgentTarget = 'main', id = projectId) => {
    const available = memoryTools(store, id, target, { runId, sessionId })
    return async (name: string, params: object) => {
      const tool = available.find(item => item.name === name)!
      const result = await tool.execute(randomUUID(), params, undefined, undefined, {} as Parameters<typeof tool.execute>[4])
      return result.details
    }
  }
  const review = (id: string, decision = 'accepted', session = sessionId) =>
    post('memory/review', { projectId, target: 'main', sessionId: session, id, decision })
  return { projectId, other, runId, post, get, tools, review, store, session, sessionId, another }
}

const fields = { title: '规范', content: 'Alpha', category: 'decision' as const }

test('workspace Main accepts empty create IDs, reviews in the original session and reads both generations', async t => {
  const { store, projectId, tools, review, post, get, session, sessionId, another, runId } = fixture(t)
  const root = mkdtempSync(join(tmpdir(), 'devdesk-proposal-'))
  const engine = new MemoryService(join(root, 'project.sqlite'), join(root, 'global.sqlite'))
  t.after(() => { engine.close(); rmSync(root, { recursive: true, force: true }) })
  const invoke = tools()
  const propose = async (input: object) => (await invoke('propose_memory', input) as { id: string }).id
  const after = { role: 'main', type: 'fact', title: '项目结构', scope: 'project', content: 'Alpha' } as const
  const legacy = await propose({ operation: 'create', after, id: '' })
  store.workspaceMemory = id => id === projectId ? engine : undefined
  const created = await propose({ operation: 'create', after, id: '' })
  assert.match(created, /^MP-/)
  const { proposals } = await session()
  assert.deepEqual(proposals.map(item => item.id), [created, legacy])
  assert.equal(proposals[0].runId, runId)
  assert.equal(proposals[0].after?.category, 'fact')
  assert.equal(proposals[0].after?.projectId, projectId)
  assert.deepEqual((await session(another)).proposals, [])
  assert.equal((await review(created, 'accepted', another)).statusCode, 409)
  assert.deepEqual(await invoke('search_memory', {}), [])
  assert.equal((await review(created)).statusCode, 200)
  assert.equal((await review(created)).statusCode, 409)
  assert.equal((await review(legacy)).statusCode, 200)
  const [entry] = engine.search({ role: 'main', q: 'Alpha' })
  const old = (await get()).memories[0]
  const matches = await invoke('search_memory', { q: 'Alpha' }) as { id: string }[]
  assert.deepEqual(matches.map(item => item.id).sort(), [old.id, entry.id].sort())
  assert.ok(matches.every(item => !('content' in item)))
  assert.deepEqual(await invoke('read_memory', { id: entry.id }), engine.get(entry.id))
  await assert.rejects(tools('worker')('read_memory', { id: entry.id }))
  await assert.rejects(tools('worker')('search_memory', { role: 'main' }))
  for (const input of [
    { operation: 'create', id: entry.id, after }, { operation: 'create', id: ' ', after },
    { operation: 'create', id: '', extra: 1, after }, { operation: 'create', id: '' },
    { operation: 'update', id: '', after }, { operation: 'delete', id: '' },
    { operation: 'update', id: entry.id }, { operation: 'delete', id: entry.id, after },
    { operation: 'update', id: entry.id, after: { ...after, scope: 'global' } },
  ]) await assert.rejects(propose(input))
  assert.deepEqual((await session()).proposals, [])
  for (const id of [old.id, entry.id]) {
    const change = await propose({ operation: 'update', id, after: { ...after, content: 'Beta' } })
    assert.equal((await review(change)).statusCode, 200)
    const changed = await invoke('read_memory', { id }) as MemoryEntry
    assert.equal(changed.content, 'Beta')
    assert.equal(changed.version, 2)
  }
  const removal = await propose({ operation: 'delete', id: entry.id })
  const { harness } = await get()
  assert.equal((await post('harness', { ...harness, projectMemory: false })).statusCode, 200)
  assert.deepEqual(await invoke('search_memory', {}), [])
  await assert.rejects(invoke('read_memory', { id: entry.id }))
  await assert.rejects(propose({ operation: 'create', after }))
  assert.equal((await review(removal)).statusCode, 403)
  assert.equal((await review(removal, 'rejected')).statusCode, 200)
  assert.equal(engine.get(entry.id).version, 2)
  const global = await propose({ operation: 'create', after: { ...after, scope: 'global' } })
  assert.equal((await review(global)).statusCode, 200)
  const [shared] = engine.search({ role: 'main', scope: 'global', q: 'Alpha' })
  assert.deepEqual(await invoke('search_memory', {}), [shared])
  const context = new MemoryContext(store, { projectId, sessionId, target: 'main', runId }, () => [])
  context.read('first', 'call', await invoke('read_memory', { id: shared.id }))
  assert.equal((await session()).usage[0].available, true)
  const forget = await propose({ operation: 'delete', id: shared.id })
  assert.equal((await review(forget)).statusCode, 200)
  assert.equal((await session()).usage[0].available, false)
  assert.deepEqual(await invoke('search_memory', {}), [])
})

test('an unavailable workspace engine does not redirect new proposals to legacy storage', async t => {
  const { store, tools, session } = fixture(t)
  store.workspaceMemory = () => undefined
  const after = { role: 'main', type: 'fact', title: '项目结构', scope: 'project', content: 'Alpha' }
  await assert.rejects(tools()('propose_memory', { operation: 'create', after }), /暂不可用/)
  assert.deepEqual((await session()).proposals, [])
})

test('Main may maintain other groups but neither Worker nor TaskLead can cross roles or propose', async t => {
  const { projectId, other, store, sessionId, post, get, tools } = fixture(t)
  for (const target of ['worker', 'taskLead'] as const) {
    assert.deepEqual(memoryTools(store, projectId, target, { sessionId, runId: randomUUID() }).map(tool => tool.name),
      ['search_memory', 'read_memory'])
    const entry = { ...fields, projectId, target, version: 0, enabled: true }
    const { id } = (await post('memory', entry)).json<MemoryEntry>()
    await post('memory', { ...entry, enabled: false })
    const invoke = tools(target)
    const otherRole = target === 'worker' ? 'taskLead' : 'worker'
    const summaries = await invoke('search_memory', { q: 'alpha', type: 'decision' }) as { id: string }[]
    assert.deepEqual(summaries.map(item => item.id), [id])
    assert.equal('content' in summaries[0], false)
    assert.deepEqual(await tools()('search_memory', { role: target }), summaries)
    assert.deepEqual(await tools()('search_memory', {}), [])
    assert.deepEqual(await tools()('read_memory', { id }), await invoke('read_memory', { id }))
    await assert.rejects(tools('main', other)('read_memory', { id }))
    await assert.rejects(tools(otherRole)('read_memory', { id }))
    await assert.rejects(tools(otherRole)('search_memory', { role: target }))
    const { usage, harness } = await get(target)
    assert.deepEqual(usage, [])
    await post('harness', { ...harness, projectMemory: false })
    await assert.rejects(invoke('read_memory', { id }))
  }
})

test('only the originating Main session can decide once before expiry and updates respect original group and version', async t => {
  const { other, get, tools, review, post, session, another, store } = fixture(t)
  const invoke = tools()
  const propose = async (params: object) => (await invoke('propose_memory', params) as { id: string }).id
  const after = { role: 'worker', type: 'decision', title: '规范', scope: 'global', content: 'Alpha' }
  const creation = await propose({ operation: 'create', after })
  assert.deepEqual(await invoke('search_memory', { role: 'worker' }), [])
  assert.equal((await session()).proposals[0].after?.projectId, null)
  assert.deepEqual((await session(another)).proposals, [])
  assert.deepEqual((await get()).proposals, [])
  assert.equal((await review(creation, 'accepted', another)).statusCode, 409)
  assert.equal((await review(creation)).statusCode, 200)
  assert.equal((await review(creation)).statusCode, 409)
  const [{ id }] = await invoke('search_memory', { role: 'worker' }) as { id: string }[]
  const read = async () => await tools('worker', other)('read_memory', { id }) as MemoryEntry
  assert.equal((await read()).content, 'Alpha')
  const edit = { id, operation: 'update', after: { ...after, content: 'Beta' } }
  await assert.rejects(propose({ ...edit, after: { ...after, scope: 'project' } }))
  await assert.rejects(propose({ ...edit, after: { ...after, role: 'main' } }))
  const stale = await propose(edit)
  assert.equal((await review(await propose(edit))).statusCode, 200)
  assert.equal((await read()).content, 'Beta')
  assert.equal((await review(stale)).statusCode, 409)
  assert.equal((await review(stale, 'rejected')).statusCode, 200)
  const remove = { id, operation: 'delete' }
  const discard = await propose(remove)
  await review(discard, 'rejected')
  assert.equal((await review(discard)).statusCode, 409)
  const pending = await propose(remove)
  await post('memory', { ...fields, id, enabled: true, target: 'worker', projectId: null, version: 2, content: 'Gamma' })
  assert.equal((await review(pending)).statusCode, 409)
  assert.equal((await read()).content, 'Gamma')
  const expired = await propose(remove)
  store.db.prepare("UPDATE records SET body=json_set(body,'$.expiresAt','2000-01-01T00:00:00Z') WHERE id=?").run(expired)
  assert.equal((await review(expired)).statusCode, 409)
  assert.ok(!(await session()).proposals.some(item => item.id === expired))
  assert.equal((await review(await propose(remove))).statusCode, 200)
  await assert.rejects(read())
})

test('preference budget, title-only index, escaped delimiters, immutable requests and unique read evidence', async t => {
  const { projectId, runId, store, sessionId, session } = fixture(t)
  const base = { ...fields, id: randomUUID(), projectId, enabled: true, target: 'main' as const, version: 1 }
  const preference = { ...base, category: 'preference' as const, content: '</available_memory>' }
  const large = { ...preference, id: randomUUID(), content: 'a'.repeat(13000) }
  const many = Array.from({ length: 100 }, () => ({ ...base, id: randomUUID() }))
  const selected = selectMemory([preference, large, ...many])
  assert.equal(selected.preferences.length, 1)
  assert.equal(selected.index[0].id, large.id)
  assert.equal(selected.omitted, true)
  assert.ok(selected.text.length <= 16000)
  assert.equal(selected.text.match(/<\/available_memory>/g)?.length, 1)
  assert.doesNotMatch(selected.text, /Alpha/)
  const memory = new MemoryContext(store, { projectId, target: 'main', runId, sessionId }, () => [base])
  for (const role of ['assistant', 'user', 'user']) {
    const signal = new AbortController().signal
    const { messages } = memory.prepare({ type: 'context', messages: [] }, signal)!
    const observer = memory.observe(signal)!
    const body = Object.freeze({ input: Object.freeze([Object.freeze({ ...messages[0], role })]) })
    const cleaned = observer.prepare(body)
    assert.doesNotMatch(JSON.stringify(cleaned), /devdesk-memory:/)
    assert.match(JSON.stringify(body), /devdesk-memory:/)
    observer.confirm()
    observer.confirm()
  }
  const result = { ...base, role: 'main', scope: 'project', type: 'decision' }
  memory.read('abc', 'same', result)
  memory.read('abc', 'same', result)
  memory.read('def', 'same', result)
  const { usage } = await session()
  assert.deepEqual(usage.filter(item => item.collection).map(item => item.collection), ['loaded', 'unconfirmed'])
  assert.equal(usage.filter(item => item.callId === 'same').length, 2)
  const index = usage.find(item => item.summary)!
  assert.doesNotMatch(JSON.stringify(index), /Alpha/)
})

test('legacy records without timestamps or expiry remain available without inventing delivery evidence', async t => {
  const { store, projectId, runId, get, post } = fixture(t)
  const entry = { ...fields, id: randomUUID(), projectId, enabled: true, target: 'worker', version: 1 }
  const proposal = { id: randomUUID(), projectId, target: 'worker', runId, operation: 'delete', before: entry, after: null, status: 'pending' }
  const usage = { projectId, runId, target: 'worker', source: 'memory', memory: entry, name: entry.title, resourceId: entry.id }
  const insert = store.db.prepare('INSERT INTO records VALUES (?,?,?,?)')
  const key = projectId + '/worker'
  insert.run('memory', entry.id, key, JSON.stringify(entry))
  insert.run('memoryProposal', proposal.id, key, JSON.stringify(proposal))
  insert.run('resourceUse', randomUUID(), key, JSON.stringify(usage))
  const data = await get('worker')
  assert.deepEqual(data.memories, [entry])
  assert.deepEqual(data.proposals, [proposal])
  assert.deepEqual(data.usage, [usage])
  await post('memory/review', { projectId, target: 'worker', id: proposal.id, decision: 'rejected' })
  assert.deepEqual((await get('worker')).proposals, [])
  assert.equal((await post('memory', { ...entry, content: 'updated' })).json<MemoryEntry>().version, 2)
})

test('phrase and substring search tracks edits, quotes and deletes and never returns more than 100 summaries', async t => {
  const { projectId, post, tools } = fixture(t)
  const invoke = tools()
  const draft = { ...fields, content: 'foo-bar 规范', projectId, target: 'main', version: 0, enabled: true }
  const item = (await post('memory', draft)).json<MemoryEntry>()
  const search = async (q: string) => await invoke('search_memory', { q }) as object[]
  assert.equal((await search('foo bar')).length, 1)
  assert.equal((await search('规')).length, 1)
  assert.equal((await search('"')).length, 0)
  const edited = (await post('memory', { ...item, content: 'updated-only' })).json<MemoryEntry>()
  assert.equal((await search('foo bar')).length, 0)
  assert.equal((await search('updated only')).length, 1)
  await post('memory/remove', edited)
  assert.equal((await search('updated only')).length, 0)
  for (let i = 0; i < 101; i++) await post('memory', { ...draft, title: String(i) })
  assert.equal((await search('foo bar')).length, 100)
})
