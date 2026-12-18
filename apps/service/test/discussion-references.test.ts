import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentInput } from '../src/agent/agent.js'
import { createApi } from '../src/http/api.js'
import { Store } from '../src/storage/store.js'
import { runBrowser } from '../src/verification/browser.js'
import { Workflow } from '../src/workflow/workflow.js'
import { git } from '../src/workspace/commands.js'

function fixture(t: TestContext) {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'devdesk-references-')))
  // Keep discovery independent of the developer's installed skills.
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
    const prior = process.env[key]
    process.env[key] = data
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior })
  }
  const workspace = join(data, 'project')
  mkdirSync(workspace)
  const path = '你好 world.ts'
  writeFileSync(join(workspace, path), 'private file content')
  writeFileSync(join(workspace, '.hidden'), 'private')
  symlinkSync(join(workspace, path), join(workspace, 'linked'))
  const store = new Store(':memory:')
  const calls: AgentInput[] = []
  const waiting = Promise.withResolvers<void>()
  const workflow = new Workflow(store, data, {
    browser: runBrowser,
    agent: async input => {
      calls.push(input)
      if (input.userPrompt === 'wait') await waiting.promise
      return 'ok'
    },
  })
  const app = createApi(workflow)
  t.after(async () => {
    waiting.resolve()
    await app.close()
    await workflow.close()
    store.db.close()
    rmSync(data, { recursive: true, force: true })
  })
  const project = store.saveProject({ id: randomUUID(), path: workspace, branch: '', name: 'test' })
  const id = store.createSession(project.id).id
  const session = '/api/sessions/' + id + '/'
  const skill = store.saveSkill({ id: randomUUID(), name: 'review', path: join(data, 'skill') })
  mkdirSync(skill.path)
  writeFileSync(join(skill.path, 'SKILL.md'), '---\nname: review\ndescription: 检查代码\n---\nReview guidelines')
  const assign = (skillIds: string[]) => store.setRoles(store.roles().map(role => role.id === 'main' ? { ...role, skillIds } : role))
  assign([skill.id])
  const post = (action: string, payload: object, base = session) => app.inject({ method: 'POST', url: base + action, payload })
  const file = { kind: 'file', path, workspace, start: 1, end: 2 + path.length }
  const ref = { kind: 'skill', id: skill.id, name: skill.name, start: file.end + 1, end: file.end + 8 }
  const text = '看@' + path + '用$review'
  const idle = async () => {
    for (let count = 0; count < 100 && workflow.discussions.detail(id).busy; count++) await delay(10)
    assert.equal(workflow.discussions.detail(id).busy, undefined)
  }
  const configure = () => store.setModel({ protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', modelId: 'fixture', apiKey: 'test-only' })
  return { workspace, store, app, id, session, post, calls, file, ref, text, idle, assign, configure, waiting }
}

test('Main candidates are session scoped and search only assigned skills and normal project files', async t => {
  const { workspace, store, app, session, post, file, ref, text, assign } = fixture(t)
  const candidates = session + 'candidates?kind='
  const expected = [{ name: file.path, path: file.path, workspace }]
  assert.deepEqual((await app.inject(candidates + 'file')).json(), expected)
  assert.deepEqual((await app.inject(candidates + 'skill&q=' + encodeURIComponent('检查'))).json(),
    [{ id: ref.id, name: ref.name, description: '检查代码' }])
  assign([])
  assert.deepEqual((await app.inject(candidates + 'skill')).json(), [])
  const other = '/api/sessions/' + store.createSession(null).id + '/'
  assert.equal((await app.inject(other + 'candidates?kind=skill')).statusCode, 400)
  assert.equal((await post('messages', { text, references: [file, ref] }, other)).statusCode, 400)
  await git(workspace, ['init', '-b', 'main'])
  writeFileSync(join(workspace, '.gitignore'), '.hidden\n')
  assert.deepEqual((await app.inject(candidates + 'file&q=world')).json(), expected)
  assert.deepEqual((await app.inject(candidates + 'file&q=hidden')).json(), [])
})

test('Main validates exact spans, workspace and skill identity before invoking the agent', async t => {
  const { store, id, file, ref, text, post, calls, configure, idle } = fixture(t)
  configure()
  for (const bad of [{ ...file, start: 0 }, { ...file, workspace: tmpdir() }, { ...ref, id: randomUUID() }]) {
    assert.equal((await post('messages', { text, references: [bad] })).statusCode, 400)
  }
  for (const path of ['linked', '../skill/SKILL.md']) {
    const references = [{ ...file, path, start: 0, end: path.length + 1 }]
    assert.equal((await post('messages', { text: '@' + path, references })).statusCode, 400)
  }
  assert.equal(store.mainDetail(id).messages.length, 0)
  assert.equal((await post('messages', { text, references: [file, ref] })).statusCode, 200)
  await idle()
  assert.equal(calls[0].userPrompt, text)
  assert.match(calls[0].prompt, /文件：.*你好 world.ts/)
  assert.doesNotMatch(calls[0].prompt, /private file content/)
  assert.match(calls[0].instructions, /Review guidelines/)
  assert.equal((await post('messages', { text: '$review', references: [] })).statusCode, 200)
  await idle()
  assert.doesNotMatch(calls[1].instructions, /Review guidelines/)
  assert.equal((await post('messages', { text: '$review' })).statusCode, 200)
  await idle()
  assert.match(calls[2].instructions, /Review guidelines/)
})

test('queue retains selected identities and rechecks access before consuming an item', async t => {
  const { store, id, file, ref, text, post, calls, configure, waiting, assign, idle } = fixture(t)
  configure()
  assert.equal((await post('messages', { text: 'wait' })).statusCode, 200)
  assert.equal((await post('queue', { text, references: [file, ref] })).statusCode, 200)
  assign([])
  waiting.resolve()
  await idle()
  const pending = store.queued(id)[0]
  assert.deepEqual(pending.references, [file, ref])
  assert.equal(calls.length, 1)
  assert.equal((await post('queued', { action: 'resume', queueId: pending.id })).statusCode, 400)
  assign([ref.id])
  assert.equal((await post('queued', { action: 'resume', queueId: pending.id })).statusCode, 200)
  await idle()
  assert.match(calls[1].instructions, /Review guidelines/)
  assert.equal(store.queued(id).length, 0)
})
