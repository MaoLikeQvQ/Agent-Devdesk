import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runAgent } from '../src/agent/agent.js'
import { builtinRoleSkills, resolveHarness } from '../src/agent/harness.js'

test('默认角色主包自动提供全部内置技能，自定义主包不注入', () => {
  const mainSkills = builtinRoleSkills(resolveHarness({ id: 'main', extensions: [] })[0], 'main')
  const leadSkills = builtinRoleSkills(resolveHarness({ id: 'taskLead', extensions: [] })[0], 'taskLead')
  const workerSkills = builtinRoleSkills(resolveHarness({ id: 'worker', extensions: [] })[0], 'worker')

  assert.equal(mainSkills.length, 5)
  assert.equal(leadSkills.length, 11)
  assert.equal(workerSkills.length, 13)
  assert.ok(mainSkills.some(item => item.name === 'codebase-design'))
  assert.ok(leadSkills.some(item => item.name === 'rust-code-review'))
  assert.ok(workerSkills.some(item => item.name === 'surgical-patch'))
  assert.ok(workerSkills.some(item => item.name === 'animate-ui'))

  assert.deepEqual(builtinRoleSkills(undefined, 'worker'), [])
  assert.deepEqual(builtinRoleSkills('/tmp/custom-harness', 'worker'), [])
})

test('Worker 运行时在系统提示中自动获得内置技能并可直接 read 读取正文', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'agent-devdesk-builtin-skills-')))
  const extensionPaths = resolveHarness({ id: 'worker', extensions: [] })
  const surgical = builtinRoleSkills(extensionPaths[0], 'worker').find(item => item.name === 'surgical-patch')!
  const requests: string[] = []
  let readIssued = false
  const provider = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push(body)
    const packet = (delta: unknown, finish_reason: string | null) =>
      'data: ' + JSON.stringify({
        id: 'builtin-skill-test',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'fixture',
        choices: [{ index: 0, delta, finish_reason }],
      }) + '\n\n'
    response.setHeader('Content-Type', 'text/event-stream')
    if (!readIssued) {
      readIssued = true
      response.write(packet({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_read', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: surgical.file }) } }],
      }, null))
      response.write(packet({}, 'tool_calls'))
    } else {
      response.write(packet({ role: 'assistant', content: '已读取内置技能。' }, null))
      response.write(packet({}, 'stop'))
    }
    response.end('data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    provider.closeAllConnections()
    provider.close()
    await rm(cwd, { recursive: true, force: true })
  })
  await once(provider, 'listening')
  const address = provider.address()
  assert.ok(address && typeof address === 'object')

  let selected: string[] | undefined
  await runAgent({
    role: 'worker',
    instructions: 'test',
    prompt: 'start',
    cwd,
    sessionDir: join(cwd, 'sessions'),
    model: { protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: 'fixture', apiKey: '' },
    tools: ['read'],
    writePaths: [],
    skillPaths: [],
    extensionPaths,
  }, AbortSignal.timeout(12000), (kind, _, data) => {
    if (kind === 'agent.session_started') selected = (data as { skills: string[] }).skills
  })

  // 不污染界面显式分配的 skills 列表
  assert.deepEqual(selected, [])
  // 系统提示中自动列出内置技能路径
  assert.ok(requests[0].includes(surgical.file))
  // Worker 可直接通过 read 读取内置技能正文
  assert.match(requests[1], /Surgical patch/)
})
