import assert from 'node:assert/strict'
import { test } from 'node:test'
import { api } from '../src/shared/api/client'

test('日志开关、摘要列表与按需加载的正文分离，查询可取消且不缓存', async t => {
  const requests: [string, RequestInit][] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push([url, init])
    return Response.json({ enabled: true, entries: [] })
  })
  const { signal } = new AbortController()
  await api.requestLogs(true, signal)
  await api.setRequestLogs(true)
  await api.requestLogs(false, signal)
  await api.requestLogDetail('log/a', signal)
  await api.setRequestLogs(false)
  assert.deepEqual(requests.map(([path]) => path), [
    '/api/request-logs?summary=true', '/api/request-logs', '/api/request-logs',
    '/api/request-logs/log%2Fa', '/api/request-logs',
  ])
  for (const i of [0, 2, 3]) {
    const init = requests[i][1]
    assert.equal(init.signal, signal)
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
  }
  for (const i of [1, 4]) {
    assert.equal(requests[i][1].method, 'PUT')
    assert.deepEqual(JSON.parse(String(requests[i][1].body)), { enabled: i === 1 })
  }
})
