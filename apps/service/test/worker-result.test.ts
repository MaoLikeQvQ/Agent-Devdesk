import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runAgent } from '../src/agent/agent.js'
import { validateAssignments, WorkerPool } from '../src/workflow/orchestration.js'
import { workerResult } from '../src/workflow/worker-tools.js'

const submit = 'submit_work_item_result'
const call = (params: object, index = 0) => ({ index, type: 'function', id: 'report' + index,
  function: { name: submit, arguments: JSON.stringify(params) } })

async function fixture(t: TestContext, turns: object[][]) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'devdesk-submission-')))
  const requests: { tools: { function: { name: string } }[]; messages: unknown[] }[] = []
  const server = createServer(async (request, response) => {
    let input = ''
    for await (const chunk of request) input += chunk
    const calls = turns[requests.length]
    requests.push(JSON.parse(input))
    const packet = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'worker', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n'
    response.setHeader('Content-Type', 'text/event-stream')
    const data = calls ? { tool_calls: calls } : { content: 'plain fallback' }
    response.end(packet({ role: 'assistant', ...data }, null) + packet({}, calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(cwd, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const execute = () => runAgent({
    role: 'worker', cwd, sessionDir: join(cwd, 'session'), instructions: 'test', prompt: 'run',
    model: { modelId: 'fixture', protocol: 'openai-completions', apiKey: '', baseUrl: 'http://127.0.0.1:' + address.port + '/v1' },
    tools: ['read'], writePaths: [], skillPaths: [], extensionPaths: [],
  }, AbortSignal.timeout(10000), () => {})
  return { execute, requests }
}

test('Pi settles a standalone Worker report without another model call', async t => {
  const report = { status: 'blocked', summary: 'missing input' }
  const { execute, requests } = await fixture(t, [[call(report)]])
  assert.deepEqual(workerResult(await execute()), report)
  assert.ok(requests[0].tools.some(tool => tool.function.name === submit))
  assert.equal(requests.length, 1)
})

test('mixed submissions require a fresh standalone result', async t => {
  const report = { status: 'completed', summary: 'fixed' }
  const { execute, requests } = await fixture(t, [[call(report), call(report, 1)], [call(report)]])
  assert.deepEqual(workerResult(await execute()), report)
  assert.equal(requests.length, 2)
  assert.match(JSON.stringify(requests[1].messages), /单独调用/)
})

test('invalid Worker tool calls cannot be superseded by plain text', async t => {
  const { execute } = await fixture(t, [[call({ status: 'completed', summary: 'ok', assignmentId: 'other' })]])
  await assert.rejects(execute(), /未取得有效/)
})

test('only completed prerequisites unlock dependencies; evidence retains the report summary', async () => {
  const job = (id: string, dependsOn: string[] = []) => ({ id, dependsOn, title: id, goal: id, writePaths: [] })
  const workers = await validateAssignments(process.cwd(), [
    job('blocked'), job('failed'), job('completed'), job('a', ['blocked']), job('b', ['failed']), job('c', ['completed']),
  ])
  const pool = new WorkerPool({ round: 1, workers }, () => {}, value => value.replace('private', 'redacted'))
  const ran: string[] = []
  await pool.run(AbortSignal.timeout(3000), async worker => {
    ran.push(worker.id)
    if (worker.id === 'c') return 'legacy output'
    return JSON.stringify({ status: worker.id, summary: 'private ' + worker.id })
  })
  assert.deepEqual(ran, ['blocked', 'failed', 'completed', 'c'])
  assert.deepEqual(workers.map(worker => worker.status), ['blocked', 'failed', 'completed', 'cancelled', 'cancelled', 'completed'])
  assert.equal(workers[0].evidence, 'redacted blocked')
  assert.equal(workers[5].evidence, 'legacy output')
  await assert.rejects(validateAssignments(process.cwd(), [job('later', ['blocked'])], [], workers), { code: 'WORKER_DEPENDENCY' })
  assert.throws(() => workerResult('{"status":"failed","summary":" "}'))
  assert.equal(workerResult('```json\n{"status":"failed","summary":"x"}\n```').status, 'failed')
})
