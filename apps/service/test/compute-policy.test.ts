import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ComputeSettings } from '@agent-devdesk/contracts'
import type { LocalResource } from '../src/compute/catalog.js'
import { Circuit, RateWindows } from '../src/compute/health.js'
import { portable, watch } from '../src/compute/proxy.js'
import { ComputeService } from '../src/compute/service.js'
import { createApi } from '../src/http/api.js'
import { ModelSettingsStore } from '../src/engine/model-settings.js'
import { Store } from '../src/storage/store.js'
import { Workflow } from '../src/workflow/workflow.js'

test('compute management requires a local origin and desktop credentials and rejects stale edits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'compute-http-'))
  const store = new Store(join(dir, 'test.sqlite'))
  store.setModel({
    modelId: 'test',
    protocol: 'openai-completions',
    baseUrl: 'https://private.example/v1',
    apiKey: 'secret-value',
  })
  const workflow = new Workflow(store, dir)
  const api = createApi(workflow, 'token')
  t.after(async () => {
    await api.close()
    await workflow.close()
    store.db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const url = '/api/compute'
  const headers = { authorization: 'Bearer token' }
  assert.equal((await api.inject({ url })).statusCode, 401)
  assert.equal(
    (await api.inject({ url, headers: { ...headers, origin: 'https://foreign.example' } })).statusCode,
    403,
  )
  const models = new ModelSettingsStore(join(dir, 'engine', 'model-settings.sqlite'))
  try {
    models.save({
      expectedRevision: 0,
      protocol: 'anthropic',
      modelId: 'fixture',
      apiKey: 'engine-secret',
      baseUrl: 'https://private.example',
    })
  } finally {
    models.close()
  }
  const snapshot = await api.inject({ url, headers })
  assert.equal(snapshot.statusCode, 200)
  assert.doesNotMatch(snapshot.body, /private\.example|secret-value|engine-secret/)
  const { settings, revision, transport } = snapshot.json()
  assert.deepEqual(
    snapshot.json().local.map((r: { source: string; protocol: string }) => [r.source, r.protocol]),
    [
      ['workspace', 'openai-completions'],
      ['engine', 'anthropic-messages'],
    ],
  )
  assert.equal(transport.enabled, false)
  assert.equal(settings.share || settings.consume, false)
  const save = () =>
    api.inject({ url, headers, method: 'POST', payload: { action: 'save', settings, revision } })
  assert.equal((await save()).statusCode, 200)
  assert.equal((await save()).statusCode, 409)
})

test('rate windows use the lowest reported fraction until reset, omitting unknown data', () => {
  const quota = new RateWindows()
  quota.observe(new Headers({ 'x-ratelimit-remaining-requests': '10' }), 0)
  assert.equal(quota.remaining(0), null)
  quota.observe(
    new Headers({
      'x-ratelimit-remaining-requests': '12',
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-reset-requests': '1m30s',
      'anthropic-ratelimit-tokens-remaining': '100',
      'anthropic-ratelimit-tokens-limit': '200',
      'anthropic-ratelimit-tokens-reset': '1970-01-01T00:02:00Z',
    }),
    0,
  )
  assert.equal(quota.remaining(89999), 12)
  assert.equal(quota.remaining(90000), 50)
  assert.equal(quota.remaining(120000), null)
})

test('three consecutive failures cool down, allow one probe, back off and respect Retry-After', () => {
  let now = 100000
  const health = new Circuit(() => now)
  for (const status of [502, 503]) {
    assert.ok(health.enter())
    health.finish(status)
  }
  for (const seconds of [30, 60, 300, 900, 900]) {
    assert.ok(health.enter())
    health.finish(503)
    assert.equal(health.until, now + seconds * 1000)
    assert.equal(health.enter(), false)
    now = health.until
    assert.ok(health.enter())
    assert.equal(health.enter(), false)
    health.finish(499)
  }
  assert.ok(health.enter())
  health.finish(200)
  assert.equal(health.until, 0)
  health.finish(429, '10')
  assert.equal(health.until, now + 10000)
  health.finish(429, new Date(now + 20000).toUTCString())
  assert.equal(health.until, now + 20000)
  now = health.until
  assert.ok(health.enter())
  health.finish(401)
  assert.equal(health.status, 'unauthorized')
  assert.equal(health.enter(), false)
})

test('rejects hosted tools, cross-provider references and premature clean stream termination', async () => {
  for (const extra of [
    { previous_response_id: 'x' },
    { tools: [{ type: 'web_search' }] },
    { input: [{ type: 'item_reference', id: 'x' }] },
    { input: [{ type: 'input_image', image_url: 'https://private.example' }] },
    { base_url: 'https://other.example' },
  ])
    assert.equal(portable({ stream: true, input: [], ...extra }, 'openai-responses'), false)
  const codes: number[] = []
  const res = watch(
    new Response('data: partial\n\n'),
    new AbortController().signal,
    (status) => codes.push(status),
    'openai-completions',
  )
  await assert.rejects(res.text(), /中断/)
  assert.deepEqual(codes, [502])
})

test('paired resources enforce quota reserve, daily reservations, explicit fallback and revocation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'compute-budget-'))
  let hits = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    assert.equal(JSON.parse(raw).model, 'a')
    hits++
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '15',
    })
    res.end('data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('no port')
  const model = {
    id: 'a',
    source: 'workspace' as const,
    name: 'remote',
    protocol: 'openai-completions' as const,
    modelId: 'a',
    baseUrl: 'http://127.0.0.1:' + address.port,
    apiKey: 'provider-key',
  }
  const catalog = { models: () => [model], projects: () => [] }
  const provider = new ComputeService(join(dir, 'provider'), catalog, true)
  const caller = new ComputeService(
    join(dir, 'caller'),
    { models: () => [], projects: () => [{ id: 'project', name: 'example' }] },
    true,
  )
  t.after(async () => {
    await Promise.all([provider.close(), caller.close()])
    server.closeAllConnections()
    server.close()
    await rm(dir, { recursive: true, force: true })
  })
  const save = (service: ComputeService, patch: Partial<ComputeSettings>) => {
    const { revision, settings } = service.state()
    return service.action({ action: 'save', revision, settings: { ...settings, ...patch } })
  }
  const { transport: host } = await save(provider, { share: true, sharedIds: [model.id], dailyRequests: 2 })
  const { transport: guest } = await save(caller, {
    consume: true,
    projects: [{ projectId: 'project', peers: [host.id] }],
    fallbackOnLimit: false,
  })
  await caller.action({ action: 'pair', address: host.addresses[0] })
  await caller.action({ action: 'confirm', peerId: host.id })
  await provider.action({ action: 'confirm', peerId: guest.id })
  for (let i = 0; i < 100 && !caller.state().remote.length; i++) await delay(30)
  assert.equal(caller.state().remote.length, 1)
  const call = async (selected: LocalResource = model) => {
    const route = caller.fetchFor('project', selected, async () => new Response(null, { status: 429 }))
    assert.ok(route)
    const response = await route(model.baseUrl, {
      method: 'POST',
      body: JSON.stringify({ stream: true, model: selected.modelId, messages: [] }),
    })
    await response.text()
    return response.status
  }
  assert.equal(await call(), 429)
  assert.equal(await call(), 429)
  assert.equal(hits, 0)
  const alternate = { ...model, modelId: 'other' }
  await save(caller, { strategy: 'manual', manualResource: caller.state().remote[0].key })
  assert.equal(await call(alternate), 503)
  await save(caller, { allowModelChange: true, fallbackModels: ['a'] })
  assert.equal(await call({ ...alternate, protocol: 'anthropic-messages' }), 503)
  assert.equal(hits, 0)
  assert.equal(await call(alternate), 200)
  await save(caller, { strategy: 'local', fallbackOnLimit: true })
  assert.equal(provider.state().local[0].status, 'limited')
  assert.equal(provider.state().local[0].remainingPercent, 15)
  await caller.action({ action: 'refresh' })
  assert.equal(caller.state().remote[0].status, 'limited')
  assert.notEqual(await call(), 200)
  assert.equal(hits, 1)
  await save(provider, { reservePercent: 0 })
  await caller.action({ action: 'refresh' })
  assert.equal(await call(), 200)
  assert.equal(provider.state().local[0].status, 'exhausted')
  assert.notEqual(await call(), 200)
  assert.equal(hits, 2)
  await provider.action({ action: 'revoke', peerId: guest.id })
  assert.equal(caller.canUse('project'), false)
  assert.equal(caller.state().remote.length, 0)
  await provider.close()
  const restored = new ComputeService(join(dir, 'provider'), catalog, true)
  assert.equal(restored.state().usedToday, 2)
  assert.equal(restored.state().transport.peers.length, 0)
  await restored.close()
})
