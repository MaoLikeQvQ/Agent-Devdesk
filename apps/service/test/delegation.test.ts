import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runAgent } from '../src/agent/agent.js'
import { delegationParameters, prepareDelegation, validateAssignments, WorkerPool } from '../src/workflow/orchestration.js'

const single = { name: '页面', objective: '展示标题。', assignment: '按当前范围修改标题并自检。', thinkingLevel: 'low', skillIds: ['s'] }
const item = { ...single, id: 'page', dependencies: [], ownedPaths: ['src'], acceptanceCriteria: ['展示标题'], expectedArtifacts: ['src/home.ts'] }
const legacy = { id: 'check', title: '检查', goal: '复查', dependsOn: [], writePaths: [] }

test('delegate_worker rejects hybrid protocols, missing fields and unauthorized root scopes', async () => {
  for (const input of [
    single, { workers: [legacy] }, { ...single, workers: [legacy] }, { ...single, workItems: [item] }, { workers: [legacy], workItems: [item] },
    { workItems: [item], background: false }, { ...single, profile: 'other' }, { ...single, assignment: '  ' },
    { workItems: [{ ...item, acceptanceCriteria: [] }] }, { ...single, objective: 'first\nsecond' },
    { workers: [{ ...legacy, ownedPaths: [] }] }, { ...single, thinkingLevel: undefined },
  ]) assert.throws(() => prepareDelegation(input))
  for (const path of ['.', 'OpenSpec/changes', '.git', 'dir/../out']) {
    for (const payload of [[{ ...legacy, writePaths: [path] }], { workItems: [{ ...item, ownedPaths: [path] }] }]) {
      await assert.rejects(validateAssignments(process.cwd(), payload), { code: 'WORKER_PATH' })
    }
  }
})

test('empty ownedPaths reserve the worktree exclusively, including against read-only jobs', async () => {
  const cwd = process.cwd()
  const [one] = await validateAssignments(cwd, { workItems: [{ ...item, id: 'one', ownedPaths: [] }] })
  assert.deepEqual(one.writePaths, ['.'])
  assert.equal(one.goal, single.objective)
  assert.equal(one.assignment, single.assignment)
  assert.deepEqual(one.skillIds, single.skillIds)
  const [reader] = await validateAssignments(cwd, [legacy])
  assert.deepEqual(reader.writePaths, [])
  const group = await validateAssignments(cwd, { workItems: [
    item, { ...item, id: 'exclusive', ownedPaths: [] },
    { ...item, id: 'dependent', dependencies: ['exclusive'], ownedPaths: ['docs'] },
  ] })
  assert.deepEqual(group[0].writePaths, ['src'])
  assert.deepEqual(group[1].writePaths, ['.'])
  const workers = [one, ...group, reader]
  const pool = new WorkerPool({ round: 1, workers }, () => {}, value => value)
  const active: string[][] = []
  await pool.run(AbortSignal.timeout(3000), async (worker, dependencies) => {
    active.push(workers.filter(item => item.status === 'running').map(item => item.id))
    if (worker.id === 'dependent') assert.equal(dependencies[0].id, 'exclusive')
    return 'ok'
  })
  assert.deepEqual(active.filter(ids => ids.includes(one.id) || ids.includes('exclusive')), [[one.id], ['exclusive']])
  assert.ok(workers.every(worker => worker.status === 'completed'))
})

test('Pi advertises and dispatches only workItems in the background and keeps Git and OpenSpec protected for exclusive Workers', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'devdesk-delegation-')))
  const calls = [
    ['delegate_worker', { workItems: [item], name: 'invalid' }], ['delegate_worker', single],
    ['delegate_worker', { workItems: [item] }], ['delegate_worker', { workers: [legacy] }], null,
    ['write', { path: '.git/config', content: 'x' }], ['write', { path: 'OpenSpec/changes/new', content: 'x' }],
    ['write', { path: 'new/title.txt', content: 'ok' }], null,
  ]
  let turn = 0
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (turn === 0) {
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as { tools: { function: { name: string; parameters: { properties: object; required: string[] } } }[] }
      const tool = payload.tools.find(entry => entry.function.name === 'delegate_worker')
      assert.ok(tool)
      assert.deepEqual(Object.keys(tool.function.parameters.properties), ['workItems'])
      assert.deepEqual(tool.function.parameters.required, ['workItems'])
      assert.equal(delegationParameters.additionalProperties, false)
    }
    const call = calls[turn++]
    const delta = call ? { tool_calls: [{ index: 0, id: 'call' + turn, type: 'function',
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { content: 'done' }
    const packet = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n'
    response.setHeader('Content-Type', 'text/event-stream')
    response.end(packet({ role: 'assistant', ...delta }, null) + packet({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(cwd, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const dispatched: unknown[] = []
  const common = {
    cwd, instructions: 'fixture', prompt: 'go', extensionPaths: [], skillPaths: [],
    model: { protocol: 'openai-completions' as const, baseUrl: 'http://127.0.0.1:' + address.port + '/v1', modelId: 'fixture', apiKey: '' },
  }
  const signal = AbortSignal.timeout(12000)
  await runAgent({
    ...common, sessionDir: join(cwd, 'lead'), role: 'taskLead', tools: [],
    delegateWorkers: async (payload, background) => { dispatched.push([payload, background]); return {} },
  }, signal, () => {})
  assert.deepEqual(dispatched, [[{ workItems: [item] }, true]])
  const [worker] = await validateAssignments(cwd, { workItems: [{ ...item, ownedPaths: [] }] })
  await runAgent({ ...common, sessionDir: join(cwd, 'worker'), role: 'worker', tools: ['write'], writePaths: worker.writePaths }, signal, () => {})
  await assert.rejects(realpath(join(cwd, '.git')), { code: 'ENOENT' })
  await assert.rejects(realpath(join(cwd, 'OpenSpec')), { code: 'ENOENT' })
  assert.equal(await readFile(join(cwd, 'new/title.txt'), 'utf8'), 'ok')
})
