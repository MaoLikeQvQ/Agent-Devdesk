import { createServer } from 'node:http'
import { once } from 'node:events'
import { runAgent } from '../src/agent/agent.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AgentHarness, MemoryEntry, ResourceUse, Skill, SkillDirectory } from '@agent-devdesk/contracts'
import { createApi } from '../src/http/api.js'
import { memoryTools } from '../src/resources/memory-tools.js'
import { prepareResources } from '../src/resources/resources.js'
import { Store } from '../src/storage/store.js'
import { Workflow } from '../src/workflow/workflow.js'

function fixture(t: TestContext) {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'devdesk-resources-')))
  const store = new Store(':memory:')
  const workflow = new Workflow(store, data)
  const app = createApi(workflow)
  t.after(async () => {
    await app.close()
    await workflow.close()
    store.db.close()
    rmSync(data, { recursive: true, force: true })
  })
  const project = () => store.saveProject({ id: randomUUID(), path: data, branch: 'main', name: 'test' }).id
  const projectId = project()
  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: '/api/resources/' + path, payload })
  const get = async (target = 'worker') => (await app.inject('/api/resources?target=' + target + '&projectId=' + projectId))
    .json<{ memories: MemoryEntry[]; harness: AgentHarness; usage: ResourceUse[] }>()
  const input = { target: 'worker' as const, projectId, runId: randomUUID(), taskId: randomUUID(), skills: [] }
  return { project, data, store, app, input, get, post }
}

test('memory is scoped, versioned and captured only when handed to the agent', async t => {
  const { app, input, store, get, post, project } = fixture(t)
  const entry = { projectId: input.projectId, target: 'worker', title: '规范', category: 'preference', content: 'project-secret', version: 0, enabled: true }
  const saved = (await post('memory', entry)).json<MemoryEntry>()
  assert.equal(saved.version, 1)
  await post('memory', { ...entry, projectId: null, content: 'global-shared' })
  await post('memory', { ...entry, content: 'disabled', enabled: false })
  const another = project()
  assert.equal((await post('memory', { ...saved, projectId: another })).statusCode, 409)
  assert.equal(prepareResources(store, { ...input, target: 'main' }).instructions, '')
  assert.equal(prepareResources(store, { ...input, projectId: another }).instructions.includes('project-secret'), false)
  const prepared = prepareResources(store, input)
  assert.equal(prepared.instructions, '')
  const signal = new AbortController().signal
  const context = prepared.memory.prepare({ type: 'context', messages: [] }, signal)!
  const payload = { messages: context.messages.map(message => ({ ...message, role: 'user' })) }
  assert.match(JSON.stringify(payload), /project-secret[\s\S]*global-shared/)
  assert.doesNotMatch(JSON.stringify(payload), /disabled/)
  const observer = prepared.memory.observe(signal)!
  assert.doesNotMatch(JSON.stringify(observer.prepare(payload)), /devdesk-memory:/)
  assert.deepEqual((await get()).usage, [])
  prepared.onResourcesUsed()
  prepared.onResourcesUsed()
  assert.deepEqual((await get()).usage, [])
  observer.confirm()
  observer.confirm()
  assert.equal((await post('memory', { ...saved, content: 'edited' })).statusCode, 200)
  assert.equal((await post('memory/remove', saved)).statusCode, 409)
  assert.equal((await post('memory/remove', { ...saved, version: 2 })).statusCode, 200)
  const task = store.saveTask({ id: input.taskId, projectId: input.projectId, title: 'test', goal: 'test', status: 'draft', revision: 0, createdAt: '', updatedAt: '' })
  const other = store.saveTask({ ...task, id: randomUUID() })
  const taskUsage = async (id: string) => (await app.inject('/api/tasks/' + id + '/resources')).json<ResourceUse[]>()
  assert.equal((await taskUsage(task.id)).length, 3)
  assert.equal((await taskUsage(task.id)).find(item => item.resourceId === saved.id)?.available, false)
  assert.deepEqual(await taskUsage(other.id), [])
  const { usage, harness } = await get()
  assert.equal(usage.length, 3)
  assert.ok(usage.some(item => item.memory?.content === 'project-secret'))
  assert.equal((await post('harness', { ...harness, instructions: 'worker only', globalMemory: false })).statusCode, 200)
  assert.equal((await post('harness', harness)).statusCode, 409)
  assert.equal(prepareResources(store, input).instructions, 'worker only')
  assert.equal(prepareResources(store, { ...input, target: 'taskLead' }).instructions, '')
})

test('skill copies preserve source, binary files and stale versions, and distinguish reads from delegation', async t => {
  const { app, input, store, get, post } = fixture(t)
  const source = mkdtempSync(join(tmpdir(), 'devdesk-source-'))
  t.after(() => rmSync(source, { recursive: true, force: true }))
  const text = '---\nname: review\ndescription: Review\n---\nOriginal'
  writeFileSync(join(source, 'SKILL.md'), text)
  writeFileSync(join(source, 'asset.bin'), Buffer.from([0, 255]))
  const skill = (await post('skills', { path: source })).json<Skill>()
  assert.notEqual(skill.path, source)
  const path = 'skills/' + skill.id
  const { version } = (await app.inject('/api/resources/' + path)).json<SkillDirectory>()
  assert.ok(version)
  assert.equal((await post(path, { action: 'create', file: '../bad', content: 'no', version })).statusCode, 400)
  const edit = { action: 'edit', version, file: 'SKILL.md', content: text + ' changed' }
  const saved = (await post(path, edit)).json<Skill>()
  assert.notEqual(saved.path, skill.path)
  assert.equal(readFileSync(join(source, 'SKILL.md'), 'utf8'), text)
  assert.equal(readFileSync(join(skill.path, 'SKILL.md'), 'utf8'), text)
  assert.deepEqual(readFileSync(join(saved.path, 'asset.bin')), Buffer.from([0, 255]))
  assert.equal((await post(path, edit)).statusCode, 409)
  const harness = { ...(await get()).harness, skillIds: [skill.id], inheritSkills: false }
  assert.equal((await post('harness', harness)).statusCode, 200)
  const prepared = prepareResources(store, input)
  prepared.onResourcesUsed()
  prepared.onSkillRead(join(source, 'SKILL.md'))
  assert.deepEqual((await get()).usage.map(item => item.source), ['harness'])
  prepared.onSkillRead(join(saved.path, 'SKILL.md'))
  assert.throws(() => prepareResources(store, { ...input, delegatedSkillIds: ['missing'] }))
  const delegated = prepareResources(store, { ...input, delegatedSkillIds: [skill.id] })
  assert.match(delegated.instructions, /Original changed/)
  delegated.onResourcesUsed()
  prepareResources(store, { ...input, text: 'use $review' }).onResourcesUsed()
  assert.deepEqual((await get()).usage.filter(item => item.name === 'review').map(item => item.source), ['reference', 'delegated', 'read'])
  symlinkSync(join(source, 'SKILL.md'), join(source, 'link'))
  assert.equal((await post('skills', { path: source })).statusCode, 422)
})

test('Pi sends the scoped memory, loads only the Skill index and records successful reads', async t => {
  const { input, data, store, get, post } = fixture(t)
  const skill = (await post('skills', { name: 'review-plan' })).json<Skill>()
  await post('memory', { projectId: input.projectId, target: 'worker', title: 'test', category: 'preference', content: 'scoped-fact', version: 0, enabled: true })
  const indexed = (await post('memory', { projectId: input.projectId, target: 'worker', title: 'indexed title', category: 'fact', content: 'read-on-demand', version: 0, enabled: true })).json<MemoryEntry>()
  const resources = prepareResources(store, { ...input, skills: [skill] })
  const messages: string[] = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    messages.push(JSON.stringify(JSON.parse(body).messages))
    const done = messages.length > 3
    const file = messages.length === 1 ? 'missing.md' : 'SKILL.md'
    const delta = done ? { role: 'assistant', content: 'OK' } : {
      role: 'assistant', tool_calls: [{ index: 0, id: 'read' + messages.length, type: 'function',
        function: messages.length === 3 ? { name: 'read_memory', arguments: JSON.stringify({ id: indexed.id }) } : { name: 'read', arguments: JSON.stringify({ path: join(skill.path, file) }) } }],
    }
    const packet = (value: unknown, reason: string | null) => 'data: ' + JSON.stringify({
      id: 'local', object: 'chat.completion.chunk', created: 0, model: 'fixture',
      choices: [{ index: 0, delta: value, finish_reason: reason }],
    }) + '\n\n'
    response.setHeader('Content-Type', 'text/event-stream')
    response.end(packet(delta, null) + packet({}, done ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const output = await runAgent({
    role: 'worker', writePaths: [], extraTools: memoryTools(store, input.projectId, 'worker', input), memory: resources.memory, instructions: resources.instructions, prompt: 'test', cwd: data,
    sessionDir: join(data, 'sessions', input.taskId, input.runId),
    model: { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:' + address.port + '/v1', modelId: 'fixture', apiKey: '' },
    skillPaths: resources.skills.map(item => item.path), extensionPaths: [], tools: ['read'],
    onResourcesUsed: resources.onResourcesUsed, onSkillRead: resources.onSkillRead,
  }, AbortSignal.timeout(12000), () => {})
  assert.equal(output, 'OK')
  assert.ok(messages.every(message => message.includes('scoped-fact') && !message.includes('devdesk-memory:')))
  assert.doesNotMatch(messages[0], /# review-plan/)
  assert.match(messages[2], /# review-plan/)
  assert.match(messages[0], /indexed title/)
  assert.doesNotMatch(messages[0], /read-on-demand/)
  assert.match(messages[3], /read-on-demand/)
  const { usage } = await get()
  assert.equal(usage[0].memory?.content, 'read-on-demand')
  assert.equal(usage[0].callId, 'read3')
  assert.ok(usage[0].messageId)
  assert.deepEqual(usage.map(item => [item.source, item.file]), [
    ['read', undefined], ['read', 'SKILL.md'], ['memoryIndex', undefined], ['memory', undefined], ['memoryCollection', undefined],
  ])
})
