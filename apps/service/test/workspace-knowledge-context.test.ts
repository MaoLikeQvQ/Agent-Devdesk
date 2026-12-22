import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Fastify from 'fastify'
import type { AgentTarget, ResourceUse } from '@agent-devdesk/contracts'
import { runAgent } from '../src/agent/agent.js'
import { serverConfig } from '../src/engine/config.js'
import { Runtime } from '../src/engine/runtime.js'
import { Store as EngineStore } from '../src/engine/store.js'
import { ungroupedMemoryContext, type MemoryContext } from '../src/resources/memory-context.js'
import { prepareResources, registerResourceRoutes } from '../src/resources/resources.js'
import { workspaceKnowledgeTools } from '../src/resources/workspace-knowledge.js'
import { Store } from '../src/storage/store.js'

function fixture(t: TestContext, ungrouped = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'devdesk-workspace-memory-')))
  const store = new Store(':memory:')
  const app = Fastify()
  registerResourceRoutes(app, store, dir)
  const projectId = store.saveProject({ id: randomUUID(), path: dir, name: 'temporary', branch: 'main' }).id
  const scope = ungrouped ? null : projectId
  const sessionId = store.createSession(scope).id
  const database = new EngineStore(':memory:')
  const runtime = new Runtime(serverConfig(dir, dir, 4310), database)
  store.workspaceMemory = id => id === scope ? runtime.memory : undefined
  t.after(async () => {
    await app.close()
    await runtime.close()
    database.close()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const k = runtime.knowledge
  k.configure({ ...k.status().settings, recall: true })
  function create(target: AgentTarget) {
    const content = 'scope-' + target
    k.manage({ action: 'create', kind: 'fact', topic: '支付约定', title: '支付约定', content, roles: [target], tags: [] })
    return k.search({ q: '支付约定' }).hits.find(hit => hit.content === content)!
  }
  function context(target: AgentTarget) {
    return prepareResources(store, {
      projectId, target, sessionId, runId: randomUUID(), skills: [],
      text: '界面布局', recallQuery: '支付约定',
    }).memory
  }
  const inspect = async () => (await app.inject('/api/sessions/' + sessionId + '/memory?projectId=' + (scope ?? 'ungrouped')))
    .json<{ usage: ResourceUse[] }>().usage
  return { dir, projectId, scope, sessionId, store, app, k, memory: runtime.memory, create, context, inspect }
}

function submit(memory: MemoryContext) {
  const controller = new AbortController()
  const context = memory.prepare({ type: 'context', messages: [] }, controller.signal)
  const observer = memory.observe(controller.signal)!
  const payload = observer.prepare({ messages: context?.messages.map(message => ({ ...message, role: 'user' })) })
  observer.confirm()
  return JSON.stringify(payload)
}

function invoke(tools: ReturnType<typeof workspaceKnowledgeTools>, name: string, params: object) {
  const tool = tools.find(item => item.name === name)!
  return tool.execute(randomUUID(), params, undefined, undefined, {} as Parameters<typeof tool.execute>[4])
}

test('workspace roles receive only their permitted engine records and tools recheck on revocation', async t => {
  const { store, app, projectId, create, context, inspect, k } = fixture(t)
  const targets = ['main', 'worker', 'taskLead'] as const
  const hits = targets.map(create)
  for (const target of targets) {
    const message = submit(context(target))
    for (const hit of hits) assert.equal(message.includes(hit.content), hit.roles.includes(target))
    const tools = workspaceKnowledgeTools(store, projectId, target)
    const matches = (await invoke(tools, 'search_knowledge', { q: '支付约定' })).details
    const hit = hits.find(item => item.roles.includes(target))!
    assert.deepEqual(matches, [{ id: hit.id, version: 1, type: 'fact', title: hit.title }])
    const denied = hits.find(item => !item.roles.includes(target))!
    await assert.rejects(invoke(tools, 'read_knowledge', { id: denied.id, version: 1 }))
    await assert.rejects(invoke(tools, 'read_knowledge', { id: hit.id, version: 2 }))
  }
  assert.ok((await inspect()).some(item => item.source === 'memory' && item.available && item.memory?.id === hits[0].id))
  const tools = workspaceKnowledgeTools(store, projectId, 'main')
  const prepared = context('main')
  const { harness } = (await app.inject('/api/resources?target=main&projectId=' + projectId)).json()
  const update = await app.inject({ method: 'POST', url: '/api/resources/harness', payload: { ...harness, projectMemory: false } })
  assert.equal(update.statusCode, 200)
  assert.doesNotMatch(submit(prepared), /scope-main/)
  await assert.rejects(invoke(tools, 'read_knowledge', { id: hits[0].id, version: 1 }))
  assert.deepEqual(workspaceKnowledgeTools(store, projectId, 'main'), [])
  const worker = workspaceKnowledgeTools(store, projectId, 'worker')
  k.configure({ ...k.status().settings, recall: false })
  await assert.rejects(invoke(worker, 'search_knowledge', { q: '支付约定' }))
  assert.doesNotMatch(submit(context('worker')), /scope-worker/)
})

test('workspace role preferences and knowledge share one request budget and disabled global entries stay hidden', async t => {
  const { store, app, projectId, memory, create, context, inspect } = fixture(t)
  create('main')
  await app.inject({ method: 'POST', url: '/api/resources/memory', payload: {
    title: '旧条目', projectId, target: 'main', enabled: true, version: 0, category: 'preference', content: 'a'.repeat(7600),
  } })
  memory.create({ title: '新条目', role: 'main', scope: 'project', type: 'preference', content: 'b'.repeat(7600) })
  memory.create({ title: '支付约定', role: 'main', scope: 'global', type: 'fact', content: 'hidden-global-role' })
  const { harness } = (await app.inject('/api/resources?target=main&projectId=' + projectId)).json()
  const update = await app.inject({ method: 'POST', url: '/api/resources/harness', payload: { ...harness, globalMemory: false } })
  assert.equal(update.statusCode, 200)
  const message = submit(context('main'))
  assert.match(message, /scope-main/)
  assert.doesNotMatch(message, /hidden-global-role/)
  assert.equal(Number(message.includes('a'.repeat(7600))) + Number(message.includes('b'.repeat(7600))), 1)
  const index = (await inspect()).filter(item => item.summary)
  assert.equal(index.length, 1)
  assert.equal('content' in index[0].summary!, false)
})

test('ungrouped knowledge is local to that scope, including evidence, without role or project access', async t => {
  const { store, app, projectId, sessionId, memory, create, inspect, k } = fixture(t, true)
  const hit = create('main')
  const global = memory.create({ title: '支付约定', role: 'main', type: 'preference', scope: 'global', content: 'hidden-global-role' })
  const message = submit(ungroupedMemoryContext(store, sessionId, '支付约定')!)
  assert.match(message, /scope-main/)
  assert.doesNotMatch(message, /hidden-global-role/)
  assert.ok((await inspect()).some(item => item.source === 'memory' && item.memory?.id === hit.id && item.available))
  const otherScope = await app.inject('/api/sessions/' + sessionId + '/memory?projectId=' + projectId)
  assert.notEqual(otherScope.statusCode, 200)
  const tools = workspaceKnowledgeTools(store, null, 'main')
  await assert.rejects(invoke(tools, 'read_knowledge', { id: global.id, version: 1 }))
  assert.deepEqual(workspaceKnowledgeTools(store, null, 'worker'), [])
  k.manage({ action: 'forget', id: hit.id, expectedVersion: 1 })
  assert.ok((await inspect()).some(item => item.memory?.id === hit.id && item.available === false))
  k.configure({ ...k.status().settings, recall: false })
  assert.equal(ungroupedMemoryContext(store, sessionId, '支付约定'), undefined)
  assert.deepEqual(workspaceKnowledgeTools(store, null, 'main'), [])
})

test('a workspace SDK request receives knowledge and records a successful explicit knowledge read', async t => {
  const { dir, projectId, sessionId, store, create, context, inspect } = fixture(t)
  const hit = create('main')
  const requests: string[] = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push(JSON.stringify(JSON.parse(body).messages))
    const done = requests.length > 1
    const delta = done ? { role: 'assistant', content: 'OK' } : {
      role: 'assistant', tool_calls: [{ index: 0, id: 'read-call', type: 'function',
        function: { name: 'read_knowledge', arguments: JSON.stringify({ id: hit.id, version: 1 }) } }],
    }
    const packet = (value: unknown, reason: string | null) => 'data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture',
      choices: [{ index: 0, delta: value, finish_reason: reason }],
    }) + '\n\n'
    response.setHeader('Content-Type', 'text/event-stream')
    response.end(packet(delta, null) + packet({}, done ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  if (!server.listening) await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const output = await runAgent({
    role: 'main', instructions: '', prompt: '支付约定', cwd: dir, sessionDir: join(dir, 'sessions', sessionId),
    model: { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:' + address.port + '/v1', modelId: 'fixture', apiKey: '' },
    tools: [], skillPaths: [], extensionPaths: [], memory: context('main'),
    extraTools: workspaceKnowledgeTools(store, projectId, 'main'),
  }, AbortSignal.timeout(12000), () => {})
  assert.equal(output, 'OK')
  assert.equal(requests.length, 2)
  assert.match(requests[0], /scope-main/)
  assert.doesNotMatch(requests[0], /devdesk-memory:/)
  const reads = (await inspect()).filter(item => item.source === 'read')
  assert.equal(reads.length, 1)
  assert.equal(reads[0].memory?.content, hit.content)
  assert.equal(reads[0].available, true)
})
