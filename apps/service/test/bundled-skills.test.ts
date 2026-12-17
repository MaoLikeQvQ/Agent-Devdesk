import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Skill } from '@agent-devdesk/contracts'
import { createApi } from '../src/http/api.js'
import { Store } from '../src/storage/store.js'
import { Workflow } from '../src/workflow/workflow.js'

test('bundled skill imports are opt-in, allowlisted and preserve existing copies and roles', async t => {
  const data = mkdtempSync(join(tmpdir(), 'devdesk-bundled-'))
  const store = new Store(':memory:')
  const workflow = new Workflow(store, data)
  const app = createApi(workflow)
  t.after(async () => {
    await app.close()
    await workflow.close()
    store.db.close()
    rmSync(data, { recursive: true, force: true })
  })
  const url = '/api/resources/skills/bundled'
  const post = (payload: object) => app.inject({ method: 'POST', url, payload })
  const roles = store.roles()
  const catalog = (await app.inject(url)).json<{ name: string; description: string }[]>()
  assert.equal(catalog.length, 13)
  assert.ok(catalog.every(item => item.description))
  assert.equal(catalog.filter(item => item.name.startsWith('openspec-')).length, 7)
  assert.deepEqual(store.skills(), [])
  assert.equal((await post({ name: '../devdesk-worker' })).statusCode, 400)
  assert.equal((await post({ all: true, path: data })).statusCode, 400)
  const name = 'ai-workspace-ui'
  const [single] = (await post({ name })).json<Skill[]>()
  assert.equal(single.name, name)
  assert.ok(single.path.includes('/skill-library/'))
  assert.deepEqual(readFileSync(join(single.path, 'SKILL.md')), readFileSync(join(import.meta.dirname, '../../../skills', name, 'SKILL.md')))
  assert.deepEqual((await post({ name })).json(), [])
  const custom = (await app.inject({ method: 'POST', url: '/api/resources/skills', payload: { name: 'openspec-explore' } })).json<Skill>()
  assert.equal((await post({ all: true })).json<Skill[]>().length, 11)
  assert.deepEqual((await post({ all: true })).json(), [])
  assert.equal(store.skills().length, 13)
  assert.deepEqual(store.skills().find(item => item.name === custom.name), custom)
  assert.deepEqual(store.roles(), roles)
})
