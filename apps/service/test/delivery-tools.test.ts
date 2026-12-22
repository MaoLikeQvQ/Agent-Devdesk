import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { runAgent } from '../src/agent/agent.js'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import Fastify from 'fastify'
import type { Workflow } from '../src/workflow/workflow.js'
import { registerPreviewRoutes } from '../src/previews/routes.js'
import { deliveryReport, reportParameters } from '../src/domain/delivery-report.js'
import { Store } from '../src/storage/store.js'
import { mainPreviewTools } from '../src/previews/tools.js'
import { previewRuntime } from '../src/previews/runtime.js'
import { LeadTurn, finishTools } from '../src/workflow/lead-turn.js'
import { readMaterial } from '../src/workflow/delivery-materials.js'
import { evidenceReferences } from '../src/workflow/review-evidence.js'
import { proposalHash } from '../src/workflow/proposals.js'
import { git } from '../src/workspace/commands.js'
import { proposalFiles } from '../src/workspace/files.js'
import { browserAvailability } from '../src/verification/browser-runtime.js'

async function fixture(t: TestContext) {
  const data = await realpath(await mkdtemp(join(tmpdir(), 'devdesk-tool-')))
  const path = join(data, 'project')
  const store = new Store(join(data, 'db.sqlite'))
  const runtime = previewRuntime(store, data)
  t.after(async () => {
    await runtime.close()
    store.prices.close()
    store.db.close()
    await rm(data, { recursive: true, force: true })
  })
  await mkdir(path)
  const project = { id: randomUUID(), name: 'demo', path, branch: 'main' }
  store.saveProject(project)
  await writeFile(join(path, 'serve.mjs'), `import { createServer } from 'node:http'
createServer((req,res) => res.end('<button>Example</button>')).listen(Number(process.env.PORT),process.env.HOST)`)
  return { store, runtime, project, path, data, signal: new AbortController().signal }
}

async function call(tools: ToolDefinition[], name: string, params = {}) {
  const tool = tools.find(item => item.name === name)!
  const result = await tool.execute('test', params, undefined, undefined, {} as never)
  return result.details as Record<string, unknown>
}

test('Main operates only the authorized project command, reuses the live instance and honors revocation', async t => {
  const { store, project, data, signal } = await fixture(t)
  const app = Fastify()
  registerPreviewRoutes(app, { store, data } as Workflow)
  t.after(() => app.close())
  const authorize = async (command: string | null) => {
    const url = '/api/projects/' + project.id + '/preview/authorization'
    const result = await app.inject({ method: 'PUT', url, payload: { command } })
    assert.equal(result.statusCode, 200)
    assert.equal(result.json().mainCommand, command ?? undefined)
  }
  const tools = mainPreviewTools(store, data, project.id, signal)
  await assert.rejects(call(tools, 'start_project'), /授权/)
  await authorize('node serve.mjs')
  const { url } = await call(tools, 'start_project')
  assert.equal((await call(tools, 'inspect_project')).httpStatus, 200)
  assert.equal((await call(tools, 'start_project')).url, url)
  await call(tools, 'start_project', { restart: true })
  await authorize(null)
  await assert.rejects(call(tools, 'stop_project'), /授权/)
  await authorize('node serve.mjs')
  assert.equal((await call(tools, 'stop_project')).state, 'stopped')
  assert.equal(store.tasks().length, 0)
})

test('full session can start, inspect and restart without a shared project grant', async t => {
  const { store, project, data, signal } = await fixture(t)
  const turn = new AbortController()
  const full = mainPreviewTools(store, data, project.id, signal, () => turn.signal)
  const other = mainPreviewTools(store, data, project.id, signal)
  await assert.rejects(call(other, 'start_project', { command: 'node serve.mjs' }), /授权/)
  assert.equal((await call(full, 'start_project', { command: 'node serve.mjs' })).state, 'running')
  assert.equal((await call(full, 'inspect_project')).httpStatus, 200)
  await assert.rejects(call(other, 'stop_project'), /授权/)
  assert.equal((await call(full, 'start_project', { restart: true })).state, 'running')
  assert.equal((await call(full, 'stop_project')).state, 'stopped')
  turn.abort()
  await assert.rejects(call(full, 'start_project', { command: 'node serve.mjs' }), { name: 'AbortError' })
})

test('lead tools pin tracked materials, preview and receipts to the approved candidate and reject stale finalization', async t => {
  const { store, project, data, path, signal } = await fixture(t)
  await mkdir(join(path, 'archive'))
  await writeFile(join(path, 'archive/tasks.md'), '- [x] example')
  await git(path, ['init', '-b', 'main'])
  await writeFile(join(path, 'notes.md'), 'before')
  await git(path, ['add', '.'])
  await git(path, ['-c', 'user.email=test@example.test', '-c', 'user.name=test', 'commit', '-m', 'base'])
  const baseSha = await git(path, ['rev-parse', 'HEAD'])
  await writeFile(join(path, 'notes.md'), 'after')
  // Only the container signature is needed to test binary-safe Git reads.
  const video = Buffer.from('000000186674797069736f6d00ff', 'hex')
  await writeFile(join(path, 'demo.mp4'), video)
  await git(path, ['add', '.'])
  await git(path, ['-c', 'user.email=test@example.test', '-c', 'user.name=test', 'commit', '-m', 'example'])
  const candidateSha = await git(path, ['rev-parse', 'HEAD'])
  const proposal = proposalFiles(join(path, 'archive'), 1)
  const task = store.saveTask({
    id: randomUUID(), projectId: project.id, title: 'demo', goal: 'demo', revision: 1, targetBranch: 'main',
    baseSha, browserSteps: [{ kind: 'exactText', selector: 'button', value: 'Example' }],
    worktree: path, worktreeBranch: 'main', status: 'implementing', createdAt: '', updatedAt: '',
    testCommand: 'node --version', previewCommand: 'node serve.mjs', archivePath: 'archive', planHash: proposalHash(proposal),
  })
  store.saveProposal(task.id, { ...proposal, approvedAt: new Date().toISOString() })
  const screenshots = join(data, 'evidence', task.id)
  await mkdir(screenshots, { recursive: true })
  const screenshot = '/api/tasks/' + task.id + '/evidence/result.png'
  const verify = async () => {
    const verificationId = randomUUID()
    for (const kind of ['test', 'browser'] as const) store.saveCheck({ id: randomUUID(), taskId: task.id, kind,
      screenshot: kind === 'browser' ? screenshot : undefined, name: kind, output: '', revision: 1, success: true, sha: candidateSha, verificationId })
    return store.update(task.id, { verificationId })
  }
  let working = true
  const lead = new LeadTurn(store, task, signal, verify, text => text, {
    data, assertIdle: () => { if (working) throw new Error('busy') }, prepare: async () => store.update(task.id, { candidateSha }), verify,
  })
  const tools = lead.tools()
  await assert.rejects(call(tools, 'prepare_delivery'), /busy/)
  await assert.rejects(lead.runDelivery('test'), /busy/)
  working = false
  assert.deepEqual(lead.tools(true).map(t => t.name), ['run_check'])
  await assert.rejects(call(lead.tools(true), 'run_check', { phase: 'source' }))
  assert.equal((await call(tools, 'run_check', { phase: 'source' })).exitCode, 0)
  await assert.rejects(call(tools, 'start_preview'), /准备/)
  await assert.rejects(call(tools, 'browser_check', { steps: [{ kind: 'goto' }] }), /断言/)
  if (browserAvailability().browserRuntime) {
    const result = await call(tools, 'browser_check', { steps: [{ kind: 'exactText', selector: 'button', value: 'Example' }] })
    assert.equal(result.success, true)
    assert.deepEqual(store.checks(task.id), [])
    await assert.rejects(lead.submitDelivery({ candidateSha, verificationId: 'invalid', summary: 'skip', limitations: [] }))
  }
  await call(tools, 'prepare_delivery')
  await assert.rejects(call(tools, 'register_delivery_material', { path: '../unknown' }))
  await assert.rejects(call(tools, 'register_delivery_material', { path: 'archive' }))
  const file = await call(tools, 'register_delivery_material', { path: 'serve.mjs' })
  assert.equal(file.candidateSha, candidateSha)
  const base = await call(tools, 'register_delivery_material', { path: 'notes.md', baseline: true })
  const document = await call(tools, 'register_delivery_material', { path: 'notes.md' })
  const movie = await call(tools, 'register_delivery_material', { path: 'demo.mp4' })
  assert.equal(base.codeSha, baseSha)
  assert.equal(document.mimeType, 'text/plain; charset=utf-8')
  assert.equal(movie.mimeType, 'video/mp4')
  const live = await call(tools, 'start_preview')
  assert.match(await (await fetch(String(live.url))).text(), /Example/)
  if (browserAvailability().browserRuntime) assert.match(String((await call(tools, 'inspect_preview')).output), /Example/)
  await call(tools, 'run_check', { phase: 'candidate' })
  const oldRef = store.checks(task.id).find(check => check.kind === 'test')!.id
  const receipt = await call(tools, 'run_check', { phase: 'candidate' })
  assert.equal(receipt.ok, true)
  const refs = (await lead.readScope()).evidenceRefs
  assert.deepEqual(refs, receipt.evidenceRefs)
  assert.equal(refs.some(ref => ref.kind === 'screenshot'), false)
  const testRef = refs.find(ref => ref.kind === 'test')!
  const browserRef = refs.find(ref => ref.kind === 'browser')!
  assert.ok('checkRef' in testRef && 'checkRef' in browserRef)
  const legacy = { candidateSha, verificationId: String(receipt.verificationId), summary: 'done', limitations: ['local only'] }
  assert.equal(deliveryReport.safeParse(legacy).success, false)
  assert.ok(reportParameters.required?.includes('evidence'))
  const report = { ...legacy, usage: 'Open the page', unverified: ['Mobile'] }
  const copy = { title: 'Example', description: 'Homepage' }
  await assert.rejects(lead.submitDelivery({ ...report, evidence: [] }))
  await assert.rejects(lead.submitDelivery({ ...report, evidence: [{ ...copy, kind: 'file', materialRef: 'fake' }] }), /证据/)
  for (const checkRef of [oldRef, 'fake', browserRef.checkRef]) {
    await assert.rejects(lead.submitDelivery({ ...report, evidence: [{ ...copy, kind: 'test', checkRef }] }), /证据/)
  }
  await assert.rejects(lead.submitDelivery({ ...report, evidence: [{ ...copy, kind: 'screenshot', checkRef: browserRef.checkRef }] }), /证据/)
  const before = { kind: 'document' as const, materialRef: String(base.materialRef), title: 'Previous' }
  const after = { kind: 'document' as const, materialRef: String(document.materialRef), title: 'New' }
  const runRef = { kind: 'run' as const, checkRef: browserRef.checkRef, instanceId: String(live.instanceId), ...copy }
  assert.equal(deliveryReport.safeParse({ ...report, evidence: [{ ...runRef, url: live.url }] }).success, false)
  await assert.rejects(lead.submitDelivery({ ...report, evidence: [{ ...runRef, instanceId: 'wrong' }] }), /证据/)
  await assert.rejects(lead.submitDelivery({ ...report, evidence: [{ ...copy, ...before }] }), /证据/)
  await assert.rejects(lead.submitDelivery({ ...report, evidence: [{ ...copy, kind: 'video', materialRef: String(document.materialRef) }] }), /证据/)
  await assert.rejects(lead.submitDelivery({ ...report, evidence: [{ ...copy, kind: 'comparison', before: after, after: before }] }), /证据/)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const screenshotPath = join(screenshots, 'result.png')
  await writeFile(screenshotPath, png)
  assert.equal((await lead.readScope()).evidenceRefs.some(ref => ref.kind === 'screenshot'), true)
  await lead.submitDelivery({ ...report, evidence: [
    { ...copy, kind: 'screenshot', checkRef: browserRef.checkRef },
    { ...copy, kind: 'test', checkRef: testRef.checkRef },
    { ...copy, kind: 'comparison', before, after },
    { ...copy, ...after },
    { ...copy, kind: 'video', materialRef: String(movie.materialRef) },
    ...(browserAvailability().browserRuntime ? [runRef] : []),
    { ...copy, kind: 'file', materialRef: String(file.materialRef) },
  ] })
  await rm(screenshotPath)
  await assert.rejects(lead.finish(), /证据/)
  await writeFile(screenshotPath, png)
  await writeFile(screenshotPath, Buffer.concat([png, Buffer.from('changed')]))
  await assert.rejects(lead.finish(), /证据/)
  await writeFile(screenshotPath, png)
  const { report: output, delivery } = await lead.finish()
  assert.ok(delivery)
  const comparison = delivery.evidence.find(item => item.kind === 'comparison')!
  assert.equal((await readMaterial(task, data, comparison.before)).toString(), 'before')
  assert.equal((await readMaterial(task, data, comparison.after)).toString(), 'after')
  const clip = delivery.evidence.find(item => item.kind === 'video')
  assert.ok(clip && clip.kind === 'video')
  assert.deepEqual(await readMaterial(task, data, clip), video)
  await assert.rejects(readMaterial(task, data, { ...clip, codeSha: baseSha }), /证据/)
  store.saveCheck({ id: randomUUID(), taskId: task.id, kind: 'review', name: 'review', output, revision: 1, success: true,
    sha: candidateSha, verificationId: delivery.verificationId, delivery })
  const subsequent = { ...task, candidateSha: 'f'.repeat(40), verificationId: randomUUID() }
  const historical = evidenceReferences(store, subsequent, [], data)
  assert.ok(historical.some(ref => ref.kind === 'video' && ref.baseline && ref.materialRef === clip.id))
  assert.equal(evidenceReferences(store, { ...subsequent, goalVersion: 2 }, [], data).length, 0)
  if (browserAvailability().browserRuntime) {
    await previewRuntime(store, data).stop('tasks' + task.id)
    await assert.rejects(lead.finish(), /证据/)
  }
  for (const value of ['serve.mjs', 'Open the page', 'Mobile', 'local only', testRef.checkRef]) assert.ok(output.includes(value))
  const pending = finishTools(store, store.task(task.id), signal)
  await assert.rejects(call(pending.tools, 'finish_task', { summary: 'done' }))
  store.update(task.id, { mergeSha: candidateSha, status: 'delivered' })
  const independent = await verify()
  store.update(task.id, { verificationId: String(receipt.verificationId) })
  const final = finishTools(store, independent, signal, String(receipt.verificationId))
  await call(final.tools, 'finish_task', { summary: 'done' })
  assert.equal(await final.result(), 'done')
  await verify()
  await assert.rejects(final.result(), /变化/)
  const verificationId = randomUUID()
  const integrated = store.saveTask({ ...task, id: randomUUID(), candidateSha, mergeSha: candidateSha,
    verificationId, status: 'verifying', verification: 'non_application',
    deliveryPolicy: { approval: 'auto', evidenceRequired: true } })
  store.saveCheck({ id: randomUUID(), taskId: integrated.id, kind: 'test', name: 'test', output: '', revision: 1,
    success: true, sha: candidateSha, verificationId })
  const commandOnly = finishTools(store, integrated, signal)
  await call(commandOnly.tools, 'finish_task', { summary: 'command verified' })
  assert.equal(await commandOnly.result(), 'command verified')
})

test('Pi rejects a legacy model submission and forwards only the structured correction', async t => {
  const { data, path } = await fixture(t)
  const legacy = { candidateSha: 'a'.repeat(40), verificationId: randomUUID(), summary: 'ready', limitations: [] }
  const full = { ...legacy, usage: 'Run the app', unverified: [], evidence: [
    { kind: 'test', checkRef: randomUUID(), title: 'Tests', description: 'Passed' },
  ] }
  const received: unknown[] = []
  let requests = 0
  const model = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    const index = requests++
    const delta = index > 1 ? { role: 'assistant', content: 'done' } : {
      role: 'assistant', tool_calls: [{ index: 0, id: 'call' + index, type: 'function',
        function: { name: 'submit_delivery', arguments: JSON.stringify(index ? full : legacy) } }],
    }
    const packet = (value: unknown, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'report', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, delta: value, finish_reason }],
    }) + '\n\n'
    response.setHeader('Content-Type', 'text/event-stream')
    response.end(packet(delta, null) + packet({}, index > 1 ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  t.after(() => { model.closeAllConnections(); model.close() })
  await once(model, 'listening')
  const address = model.address()
  assert.ok(address && typeof address !== 'string')
  await runAgent({
    role: 'taskLead', instructions: 'report', prompt: 'submit', cwd: path, sessionDir: join(data, 'sessions'),
    model: { protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:' + address.port + '/v1', modelId: 'fixture', apiKey: '' },
    skillPaths: [], extensionPaths: [], tools: ['read'],
    leadTools: { readScope: async () => ({}), runDelivery: async () => ({}),
      submitDelivery: async report => { received.push(report); return { accepted: true } } },
  }, AbortSignal.timeout(15000), () => {})
  assert.deepEqual(received, [full])
})
