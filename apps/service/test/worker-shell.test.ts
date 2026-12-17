import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { workerShellTool } from '../src/agent/worker-shell.js'
import { Store } from '../src/storage/store.js'
import { resolveRoleRun } from '../src/workflow/role-run.js'

test('worker shell defaults to enabled and respects assignment and role opt-outs', t => {
  const store = new Store(':memory:')
  t.after(() => store.db.close())
  const project = store.saveProject({ id: randomUUID(), name: 'test', path: process.cwd(), branch: 'main' })
  store.setModel({ modelId: 'test', protocol: 'openai-responses', baseUrl: 'https://models.example', apiKey: '' })
  const task = { id: randomUUID(), projectId: project.id, revision: 1 }
  const allowed = (shell?: boolean) => resolveRoleRun(store, task, 'worker', undefined, shell).record.config.tools.includes('bash')
  assert.equal(allowed(), true)
  assert.equal(allowed(false), false)
  store.setRoles(store.roles().map(role => role.id === 'worker' ? { ...role, tools: role.tools.filter(tool => tool !== 'bash') } : role))
  assert.equal(allowed(), false)
  assert.equal(allowed(true), false)
})

const skip = !['darwin', 'linux'].includes(process.platform)
function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'worker-command-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const controller = new AbortController()
  const tool = workerShellTool(cwd, controller.signal)
  const execute = async (command: string, timeout = 5) => tool.execute('test', { command, timeout }, undefined, undefined, {} as never)
  return { cwd, controller, execute }
}

test('worker shell sees the task checkout, persists writes and limits inherited environment', { skip }, async t => {
  const { cwd, execute } = setup(t)
  writeFileSync(join(cwd, 'file'), 'original')
  const previous = process.env.DEVDESK_WORKER_TEST_MARKER
  process.env.DEVDESK_WORKER_TEST_MARKER = 'parent'
  t.after(() => {
    if (previous === undefined) delete process.env.DEVDESK_WORKER_TEST_MARKER
    else process.env.DEVDESK_WORKER_TEST_MARKER = previous
  })
  const result = await execute('test "$CI" = 1 && test -z "$DEVDESK_WORKER_TEST_MARKER" && cat file && printf changed >file')
  assert.deepEqual(result.details, { code: 0, output: 'original' })
  assert.equal(readFileSync(join(cwd, 'file'), 'utf8'), 'changed')
  assert.deepEqual((await execute('cat file')).details, { code: 0, output: 'changed' })
})

test('worker commands time out and cancel running process groups', { skip, timeout: 8000 }, async t => {
  const { cwd, controller, execute } = setup(t)
  await assert.rejects(execute('sleep 30 & wait', 1), /timeout|超时/i)
  const pending = execute('(sleep 0.4 && echo orphan >late) & echo ready >started; wait')
  const signal = AbortSignal.timeout(2000)
  while (!existsSync(join(cwd, 'started'))) await delay(10, undefined, { signal })
  controller.abort(new Error('cancelled'))
  await assert.rejects(pending, /cancelled/)
  await delay(500)
  assert.equal(existsSync(join(cwd, 'late')), false)
})
