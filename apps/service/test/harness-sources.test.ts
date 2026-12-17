import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent'
import { expandUserPrompt, loadHarness, resolveHarness, selectedSkills } from '../src/agent/harness.js'

function setup(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'devdesk-package-source-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const pkg = join(cwd, 'package')
  mkdirSync(pkg)
  const manifest = {
    name: 'devdesk-package-fixture', version: '1.0.0',
    pi: { extensions: ['./index.js'], prompts: ['./draft.md'], skills: ['./unselected'] },
  }
  writeFileSync(join(pkg, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(pkg, 'index.js'), 'export default function extension() {}')
  writeFileSync(join(pkg, 'draft.md'), 'Draft $1 and $2')
  for (const name of ['selected', 'unselected']) {
    const directory = join(pkg, name)
    mkdirSync(directory)
    writeFileSync(join(directory, 'SKILL.md'), '---\nname: ' + name + '\ndescription: test\n---\nHello')
  }
  const signal = new AbortController().signal
  return { cwd, pkg, manifest, signal, cache: join(cwd, 'cache') }
}

function environment(t: TestContext, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  }
}

test('Pi supplementary templates expand only current user input, without enabling package skills', async t => {
  const { cwd, pkg, cache, signal } = setup(t)
  const sources = resolveHarness({ id: 'main', extensions: [pkg] })
  const resources = await loadHarness(sources, cache, signal)
  assert.equal(resources.extensionPaths.length, 2)
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cache, settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noSkills: true, noExtensions: true, noThemes: true, noPromptTemplates: true,
    skillsOverride: () => selectedSkills(cwd, cache, [join(pkg, 'selected')]),
    additionalPromptTemplatePaths: resources.promptPaths,
    additionalExtensionPaths: resources.extensionPaths,
  })
  await loader.reload()
  assert.deepEqual(loader.getExtensions().errors, [])
  assert.deepEqual(loader.getSkills().skills.map(skill => skill.name), ['selected'])
  const userPrompt = '/draft "one word" two'
  const prompt = [userPrompt, userPrompt, userPrompt].join('\n')
  const expanded = await expandUserPrompt({ prompt, userPrompt, userPromptOffset: userPrompt.length + 1 }, loader.getPrompts().prompts)
  assert.equal(expanded, [userPrompt, 'Draft one word and two', userPrompt].join('\n'))
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ pi: { prompts: ['./draft.md'] } }))
  await assert.rejects(loadHarness([pkg], cache, signal), /缺少可加载的扩展/)
})

test('npm source installs from a local test registry once for concurrent calls and survives registry shutdown', async t => {
  const { cwd, manifest, signal, cache } = setup(t)
  const archive = execFileSync('tar', ['-czf', '-', 'package'], { cwd })
  let downloads = 0
  const server = createServer((request, response) => {
    if (request.url === '/fixture.tgz') {
      downloads++
      response.end(archive)
    } else {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ name: manifest.name, 'dist-tags': { latest: manifest.version },
        versions: { [manifest.version]: { ...manifest, dist: { tarball: registry + 'fixture.tgz' } } } }))
    }
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const registry = 'http://127.0.0.1:' + address.port + '/'
  environment(t, { npm_config_registry: registry, npm_config_cache: join(cwd, 'npm-cache'),
    npm_config_userconfig: join(cwd, 'npmrc'), npm_config_fetch_retries: '0', npm_config_ignore_scripts: 'true' })
  const sources = resolveHarness({ id: 'main', harness: 'npm:' + manifest.name + '@1.0.0', extensions: [] })
  const load = () => loadHarness(sources, cache, signal)
  const [first, second] = await Promise.all([load(), load()])
  assert.equal(downloads, 1)
  assert.deepEqual(first, second)
  assert.equal(first.promptPaths.length, 1)
  server.close()
  assert.deepEqual(await load(), first)
})

test('Git source installs a pinned ref from a temporary local repository', async t => {
  const { cwd, pkg, signal, cache } = setup(t)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: pkg })
  environment(t, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'gitconfig'), GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.file://' + pkg + '.insteadOf', GIT_CONFIG_VALUE_0: 'https://fixture.example/team/test.git',
    GIT_ALLOW_PROTOCOL: 'file', npm_config_offline: 'true', npm_config_ignore_scripts: 'true', npm_config_cache: join(cwd, 'npm-cache') })
  git('init', '--quiet', '--initial-branch=main')
  git('add', 'package.json', 'index.js', 'draft.md')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@fixture.example', 'commit', '--quiet', '-m', 'fixture')
  git('tag', 'v1')
  const sources = resolveHarness({ id: 'main', harness: 'git:https://fixture.example/team/test.git@v1', extensions: [] })
  const result = await loadHarness(sources, cache, signal)
  assert.ok(result.extensionPaths[0].startsWith(cache))
  assert.equal(readFileSync(result.promptPaths[0], 'utf8'), 'Draft $1 and $2')
})

test('the active Pi session receives the replacement prompt and expands only the selected user template', async t => {
  const { runAgent } = await import('../src/agent/agent.js')
  const { cwd, pkg, cache } = setup(t)
  writeFileSync(join(pkg, 'index.js'), `export default function extension(pi) {
    pi.on('before_agent_start', event => { event.systemPromptOptions.sections.test_harness = 'CUSTOM_ROLE_MARKER' })
  }`)
  let requestBody = ''
  const server = createServer(async (request, response) => {
    for await (const chunk of request) requestBody += chunk
    const packet = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n'
    response.setHeader('Content-Type', 'text/event-stream')
    response.end(packet({ role: 'assistant', content: 'done' }, null) + packet({}, 'stop') + 'data: [DONE]\n\n')
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const userPrompt = '/draft test one'
  const prefix = 'history: ' + userPrompt + '\n'
  const result = await runAgent({
    role: 'main', instructions: 'Extra', cwd, sessionDir: join(cwd, 'session'), packageDir: cache,
    extensionPaths: resolveHarness({ id: 'main', harness: pkg, extensions: [] }),
    skillPaths: [join(pkg, 'selected')], tools: ['read'],
    userPrompt, userPromptOffset: prefix.length, prompt: prefix + userPrompt + '\nattachment: ' + userPrompt,
    model: { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:' + address.port + '/v1', modelId: 'fixture', apiKey: '' },
  }, AbortSignal.timeout(12000), () => {})
  assert.equal(result, 'done')
  assert.match(requestBody, /CUSTOM_ROLE_MARKER/)
  assert.doesNotMatch(requestBody, /你是 Main|unselected/)
  assert.match(requestBody, /selected\/SKILL.md/)
  assert.match(requestBody, /history: \/draft test one.*Draft test and one.*attachment: \/draft test one/)
})
