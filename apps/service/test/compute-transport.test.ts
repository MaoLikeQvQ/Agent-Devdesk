import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type mdns from 'multicast-dns'
import { ComputeTransport, type ComputeTransportOptions } from '../src/compute/transport.js'
import { identity, send, readSaved } from '../src/compute/transport-wire.js'
import { parseAddress, readAdvertisement } from '../src/compute/transport-discovery.js'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'devdesk-peer-'))
  const clients: ComputeTransport[] = []
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()))
    rmSync(root, { recursive: true, force: true })
  })
  return {
    root,
    create(name: string, options: Partial<ComputeTransportOptions> = {}) {
      const node = new ComputeTransport({
        name, dataDir: join(root, name), handle: async () => Response.json([]),
        ...options, loopbackOnly: true,
      })
      clients.push(node)
      return node
    },
  }
}

async function waitUntil(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await delay(50)
  }
  assert.fail('未在预期时间内收到设备状态')
}

async function pair(a: ComputeTransport, b: ComputeTransport) {
  await a.enable(false)
  await b.enable()
  await a.pair(b.snapshot().addresses[0])
  assert.match(a.snapshot().pending[0].code, /^\d{6}$/)
  assert.equal(a.snapshot().pending[0].code, b.snapshot().pending[0].code)
  assert.equal(a.snapshot().pending[0].incoming, false)
  assert.equal(b.snapshot().pending[0].incoming, true)
  await a.confirm(b.snapshot().id)
  assert.equal(a.snapshot().peers.length + b.snapshot().peers.length, 0)
  await assert.rejects(a.request(b.snapshot().id, '/resources'))
  await b.confirm(a.snapshot().id)
  await waitUntil(() => a.snapshot().peers[0]?.online && b.snapshot().peers[0]?.online)
}

test('只允许专用 IPv4 字面量，发现包只能提供源地址上的配对候选', () => {
  for (const address of ['localhost:443','127.0.0.1:1000','8.8.8.8:80','172.32.0.1:80',
    '169.254.169.254:80','10.1.1.1:5000:5','https://10.1.1.1:9000','192.168.1.10:65536']) {
    assert.throws(() => parseAddress(address))
  }
  assert.throws(() => parseAddress('192.168.1.10:4500', true))
  assert.equal(parseAddress('172.31.0.1:443').port, 443)
  const name = 'test._devdesk._tcp.local'
  const id = 'a'.repeat(64)
  const packet = {
    answers: [{ name: '_devdesk._tcp.local', type: 'PTR', data: name }],
    additionals: [
      { name, type: 'SRV', data: { port: 4321, target: 'untrusted.test' } },
      { name, type: 'TXT', data: [Buffer.from(id), Buffer.from('测试设备')] },
    ],
  } as mdns.ResponsePacket
  assert.deepEqual(readAdvertisement(packet, '192.168.1.7'), { name: '测试设备', id, address: '192.168.1.7:4321' })
  assert.equal(readAdvertisement(packet, '8.8.8.8'), undefined)
})

test('默认关闭、双端确认、拒绝后重配、撤销后拒绝访问，未配对的客户端证书无权调用', async t => {
  const { create, root } = fixture(t)
  let calls = 0
  const a = create('甲')
  const b = create('乙', { handle: async () => { calls++; return Response.json([]) } })
  assert.deepEqual(a.snapshot().addresses, [])
  await a.enable()
  await b.enable()
  const target = b.snapshot().addresses[0]
  const guest = await identity()
  const { reply } = await send(guest, true, target, '/resources', {}, AbortSignal.timeout(2000),
    { id: b.snapshot().id, cert: readSaved(join(root,'乙','compute-transport.json'))!.identity.cert })
  assert.equal(reply.status, 403)
  assert.equal(calls, 0)
  await a.pair(target)
  await b.reject(a.snapshot().id)
  assert.equal(a.snapshot().pending.length, 0)
  await pair(a, b)
  assert.ok(!JSON.stringify(a.snapshot()).includes('CERTIFICATE'))
  assert.ok(!JSON.stringify(a.snapshot()).includes('PRIVATE KEY'))
  assert.equal(statSync(join(root,'甲','compute-transport.json')).mode & 0o777, 0o600)
  await assert.rejects(a.request(b.snapshot().id, '/api/settings'))
  assert.equal((await b.request(a.snapshot().id, '/resources')).status, 403)
  assert.equal((await a.request(b.snapshot().id, '/resources')).status, 200)
  await b.revoke(a.snapshot().id)
  assert.equal(a.snapshot().peers.length, 0)
  assert.equal(b.snapshot().peers.length, 0)
  await assert.rejects(a.request(b.snapshot().id, '/resources'))
  assert.equal(calls, 1)
})

test('只传业务头和流数据，资源变更事件可达，请求取消传导至提供端', async t => {
  const { create } = fixture(t)
  let notifications = 0
  let cancelled = false
  const a = create('consumer', { onPeerChange: () => notifications++ })
  const b = create('provider', {
    handle: async (id, path, req) => {
      assert.equal(path, '/infer')
      assert.equal(id, a.snapshot().id)
      assert.equal(req.headers.get('authorization'), null)
      assert.deepEqual(await req.json(), { resource: 'example' })
      req.signal.addEventListener('abort', () => { cancelled = true })
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('data: 1\n\n')) },
      }), { headers: { 'content-type': 'text/event-stream', 'x-secret': 'private' } })
    },
  })
  await pair(a, b)
  const prior = notifications
  b.notify()
  await waitUntil(() => notifications > prior)
  const controller = new AbortController()
  const reply = await a.request(b.snapshot().id, '/infer', {
    method: 'POST', headers: { authorization: 'private' }, signal: controller.signal,
    body: JSON.stringify({ resource: 'example' }),
  })
  assert.equal(reply.status, 200)
  assert.equal(reply.headers.get('x-secret'), null)
  const reader = reply.body!.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: 1\n\n')
  controller.abort()
  await waitUntil(() => cancelled)
  await b.enable(false)
  assert.equal((await a.request(b.snapshot().id, '/resources')).status, 403)
  await b.disable()
  assert.deepEqual(b.snapshot().addresses, [])
  await waitUntil(() => !a.snapshot().peers[0].online)
})

test('重启恢复证书和配对记录，旧地址被替换时禁止向错误设备发送推理正文', async t => {
  const { create } = fixture(t)
  const a = create('first')
  const b = create('second')
  await pair(a, b)
  const saved = b.snapshot()
  await b.close()
  const { host, port } = parseAddress(saved.addresses[0], true)
  const imposter = await identity()
  let received = false
  const rogue = createServer({ cert: imposter.cert, key: imposter.key }, (_, res) => {
    received = true
    res.end()
  })
  await new Promise<void>(resolve => rogue.listen(port, host, resolve))
  try {
    await assert.rejects(a.request(saved.id, '/infer', { method: 'POST', body: 'sensitive' }))
    assert.equal(received, false)
  } finally { await new Promise<void>(resolve => rogue.close(() => resolve())) }
  const recovered = create('second')
  await recovered.enable()
  assert.equal(saved.id, recovered.snapshot().id)
  assert.equal(recovered.snapshot().peers[0].id, a.snapshot().id)
  assert.equal((await a.request(saved.id, '/resources')).status, 200)
})

test('切换到仅使用模式或撤销信任会立即中止在途推理', async t => {
  const { create } = fixture(t)
  let aborted = 0
  const a = create('client')
  const b = create('host', {
    handle: async (_, _path, req) => {
      req.signal.addEventListener('abort', () => aborted++)
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('data: 1\n\n')) },
      }))
    },
  })
  await pair(a, b)
  const start = async () => {
    const res = await a.request(b.snapshot().id, '/infer', { method: 'POST', body: '{}' })
    assert.equal(res.status, 200)
    return { interrupted: res.text().then(() => false, () => true) }
  }
  const first = await start()
  await b.enable(false)
  assert.ok(await first.interrupted)
  await waitUntil(() => aborted === 1)
  await b.enable(true)
  const second = await start()
  await a.revoke(b.snapshot().id)
  assert.ok(await second.interrupted)
  await waitUntil(() => aborted === 2)
})
