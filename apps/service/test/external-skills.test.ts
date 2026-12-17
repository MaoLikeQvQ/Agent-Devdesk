import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AgentHarness, SkillDiscovery } from '@agent-devdesk/contracts'
import { createApi } from '../src/http/api.js'
import { prepareResources } from '../src/resources/resources.js'
import { Store } from '../src/storage/store.js'
import { Workflow } from '../src/workflow/workflow.js'
import { workerSkills } from '../src/workflow/lead-turn.js'
import { resolveRoleRun } from '../src/workflow/role-run.js'

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'devdesk-discovery-')))
  const home = join(root, 'home')
  for (const [key, value] of Object.entries({
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'claude'),
    CODEX_HOME: join(home, 'codex'), XDG_CONFIG_HOME: join(home, 'config'),
  })) {
    const prior = process.env[key]
    process.env[key] = value
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior })
  }
  const file = join(root, 'data.sqlite')
  const store = new Store(file)
  const workflow = new Workflow(store, root)
  const app = createApi(workflow)
  t.after(async () => {
    await app.close()
    await workflow.close()
    store.db.close()
    rmSync(root, { force: true, recursive: true })
  })
  const project = (name: string) => {
    const path = join(root, name)
    mkdirSync(path)
    return store.saveProject({ name, path, branch: 'main', id: randomUUID() })
  }
  const url = '/api/resources/skills/discovered'
  const get = async (id?: string) => (await app.inject(url + (id ? '?projectId=' + id : ''))).json<SkillDiscovery>()
  const save = (version: string, ids: string[]) => app.inject({ method: 'POST', url, payload: { version, ids } })
  return { home, file, store, app, a: project('a'), b: project('b'), get, save }
}

function skill(dir: string, name: string, body: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: |\n  sample\n---\n' + body)
  return dir
}

test('discovery merges allowed aliases, rejects crossing roots, and never loads or returns bodies by default', async t => {
  const { home, get, save, store, a, b, app } = fixture(t)
  const shared = skill(join(home, '.agents/skills/shared'), 'example', 'private-body')
  const local = skill(join(a.path, '.codex/skills/nested/local'), 'example', 'local-body')
  skill(join(home, 'codex/skills/example'), 'example', 'private-body')
  skill(join(home, 'config/agents/skills/third'), 'third', 'private-body')
  skill(join(home, '.codex/skills/overridden'), 'wrong', 'body')
  skill(join(home, '.agents/skills/.system/internal'), 'wrong', 'body')
  skill(join(a.path, '.agents/skills/node_modules/unwanted'), 'wrong', 'body')
  skill(join(a.path, '.claude/skills/bad'), 'broken', 'body')
  writeFileSync(join(a.path, '.claude/skills/bad/SKILL.md'), '---\nname: broken\n---\n')
  mkdirSync(join(home, 'claude/skills'), { recursive: true })
  symlinkSync(shared, join(home, 'claude/skills/alias'), 'dir')
  symlinkSync(local, join(home, 'claude/skills/escape'), 'dir')
  symlinkSync(shared, join(a.path, '.codex/skills/escape'), 'dir')
  symlinkSync('.', join(a.path, '.codex/skills/loop'), 'dir')
  const global = await get()
  assert.equal(global.skills.length, 3)
  assert.equal(global.partial, false)
  assert.ok(global.skills.every(item => !item.loaded))
  assert.doesNotMatch(JSON.stringify(global), /private-body/)
  const match = global.skills.find(item => item.path === shared)!
  assert.deepEqual(match.sources.sort(), ['claude', 'shared'])
  const discovery = await get(a.id)
  assert.equal(discovery.skills.length, 1)
  const item = discovery.skills.find(item => item.path === local)!
  assert.ok(item.loaded)
  assert.equal((await get(b.id)).skills.length, 0)
  const assign = (projectId: string, skillIds: string[]) => app.inject({
    method: 'PUT', url: '/api/projects/' + projectId + '/roles',
    payload: { version: store.projectRoles(projectId).version, overrides: [{ id: 'main', skillIds }] },
  })
  assert.equal((await assign(b.id, [item.id])).statusCode, 400)
  assert.equal((await assign(a.id, [match.id])).statusCode, 400)
  assert.equal((await save(global.version, [item.id])).statusCode, 409)
  const accepted = await save(global.version, [match.id])
  assert.equal(accepted.statusCode, 200)
  assert.equal((await save(global.version, [])).statusCode, 409)
  assert.equal(store.skills().length, 0)
  assert.deepEqual(store.roles(a.id)[0].skillIds, [])
  assert.equal((await assign(a.id, [match.id, item.id])).statusCode, 400)
  assert.equal((await assign(a.id, [match.id])).statusCode, 200)
  assert.equal((await app.inject({ method: 'POST', url: '/api/resources/skills/' + match.id, payload: { action: 'forget' } })).statusCode, 404)
  rmSync(join(home, 'claude/skills/alias'))
  assert.equal((await get()).skills.find(s => s.id === match.id)?.loaded, true)
  assert.equal((await save(accepted.json().version, [])).statusCode, 200)
  assert.deepEqual(store.roles(a.id)[0].skillIds, [match.id])
  assert.deepEqual(store.resolveSkills([match.id], a.id), [])
  assert.match(readFileSync(join(shared, 'SKILL.md'), 'utf8'), /private-body/)
})

test('project roles and Harness follow the selected identity on restart, removal, restoration and delegation', async t => {
  const { store, file, home, a, b, get, save, app } = fixture(t)
  const dir = skill(join(a.path, '.agents/skills/example'), 'example', 'project-body')
  skill(join(home, 'codex/skills/example'), 'example', 'global-body')
  const scan = await get(a.id)
  const local = scan.skills.find(item => item.scope === 'project')!
  const global = (await get()).skills.find(item => item.scope === 'global')!
  assert.equal((await save(scan.version, [global.id])).statusCode, 200)
  store.setRoles(store.roles().map(role => ({ ...role, skillIds: [global.id] })))
  store.setOverrides(a.id, [{ id: 'main', skillIds: [local.id] }], store.projectRoles(a.id).version)
  const input = { projectId: a.id, target: 'worker' as const, runId: randomUUID(), skills: [] }
  const harness = (await app.inject('/api/resources?target=worker&projectId=' + a.id)).json<{ harness: AgentHarness }>().harness
  const configure = (projectId: string | null) => app.inject({ method: 'POST', url: '/api/resources/harness',
    payload: { ...harness, projectId, skillIds: [local.id], delegatedSkillIds: [local.id] } })
  assert.equal((await configure(b.id)).statusCode, 400)
  assert.equal((await configure(null)).statusCode, 400)
  assert.equal((await configure(a.id)).statusCode, 200)
  store.saveConnection({ id: randomUUID(), name: 'test', protocol: 'openai-completions', baseUrl: 'https://model.example', apiKey: '', modelId: 'fixture' })
  store.setDefaultConnection(store.publicConnections()[0].id)
  const reopened = new Store(file)
  try {
    const run = (projectId: string, role: 'main' | 'worker') => resolveRoleRun(reopened, { projectId, id: randomUUID(), revision: 0 }, role)
    const main = run(a.id, 'main')
    assert.equal(main.skills[0].id, local.id)
    assert.equal(run(b.id, 'main').skills[0].id, global.id)
    const use = () => prepareResources(reopened, { ...input, skills: run(a.id, 'worker').skills })
    const direct = prepareResources(reopened, { ...input, target: 'main', skills: main.skills, text: '$example' })
    assert.match(direct.instructions, /project-body/)
    assert.doesNotMatch(direct.instructions, /global-body/)
    assert.match(use().instructions, /project-body/)
    assert.deepEqual(workerSkills(reopened, a.id), [{ id: local.id, name: local.name }])
    renameSync(dir, dir + '-moved')
    assert.deepEqual(run(a.id, 'main').skills, [])
    assert.doesNotMatch(use().instructions, /project-body/)
    assert.deepEqual(use().skills, [])
    assert.deepEqual(workerSkills(reopened, a.id), [])
    assert.throws(() => prepareResources(reopened, { ...input, delegatedSkillIds: [local.id] }))
    symlinkSync(global.path, dir, 'dir')
    assert.deepEqual(run(a.id, 'main').skills, [])
    rmSync(dir)
    renameSync(dir + '-moved', dir)
    skill(dir, 'example', 'updated')
    assert.match(use().instructions, /updated/)
    assert.deepEqual(reopened.skills(), [])
  } finally { reopened.db.close() }
})
