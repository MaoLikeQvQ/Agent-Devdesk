import { strict as assert } from 'node:assert'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent'
import { loadHarness, resolveHarness } from '../src/agent/harness.js'
import { defaultRoles } from '../src/domain/domain.js'
import { resolveRoles, roleDifferences } from '../src/domain/roles.js'

test('Pi loads one role-specific prompt extension for each built-in harness', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'devdesk-packages-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const role of defaultRoles) {
    const loader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      noSkills: true, noExtensions: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      additionalExtensionPaths: (await loadHarness(resolveHarness(role), cwd, new AbortController().signal)).extensionPaths,
    })
    await loader.reload()
    const { extensions, errors } = loader.getExtensions()
    assert.deepEqual(errors, [])
    const sections: Record<string, string> = {}
    const handlers = extensions.flatMap(ext => ext.handlers.get('before_agent_start') ?? [])
    assert.equal(handlers.length, 1)
    await handlers[0]({ systemPromptOptions: { sections } })
    assert.ok(sections.devdesk_harness.startsWith('你是 ' + role.name))
    if (role.id === 'main') {
      for (const tool of ['session_edit', 'session_create', 'session_check', 'review_task_scope', 'independentOutcome']) {
        assert.ok(sections.devdesk_harness.includes(tool))
      }
      assert.match(sections.devdesk_harness, /轻量修改.*共享会话.*session_edit/)
      assert.match(sections.devdesk_harness, /标准开发.*独立/)
      assert.match(sections.devdesk_harness, /完整交付.*正式任务/)
    } else if (role.id === 'taskLead') {
      assert.match(sections.devdesk_harness, /workspaceMode.*shared.*排队.*执行中.*互不重叠/)
      assert.match(sections.devdesk_harness, /执行命令、检查或交付前.*wait_workers/)
    }
  }
})

test('a local harness replaces the built-in package and supplements are deduplicated', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'devdesk-custom-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const primary = join(dir, 'primary.ts')
  const extra = join(dir, 'extra.js')
  writeFileSync(primary, '')
  writeFileSync(extra, '')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ pi: { extensions: ['./primary.ts'], skills: ['./skills'] } }))
  const role = { ...defaultRoles[0], harness: dir, extensions: [extra, dir] }
  assert.deepEqual((await loadHarness(resolveHarness(role), dir, new AbortController().signal)).extensionPaths, [primary, extra])
  assert.throws(() => resolveHarness({ ...role, harness: './local' }), /绝对路径/)
  rmSync(primary)
  symlinkSync(import.meta.filename, primary)
  assert.throws(() => resolveHarness(role), /包外/)
})

test('a project may pin the built-in harness and override concurrency', () => {
  const global = defaultRoles.map(role => ({ ...role, harness: '/custom' }))
  const worker = defaultRoles.find(role => role.id === 'worker')!
  const overrides = roleDifferences(global, [{ ...worker, workerSlots: 8 }])
  assert.deepEqual(overrides, [{ id: 'worker', harness: null, workerSlots: 8 }])
  const project = resolveRoles(global, overrides, '1')
  assert.equal(project.roles.find(role => role.id === 'worker')?.harness, undefined)
  assert.equal(project.fieldSources.worker.workerSlots, 'project')
  assert.equal(project.fieldSources.worker.harness, 'project')
})
