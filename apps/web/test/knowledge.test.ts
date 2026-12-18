import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KnowledgeMutation, KnowledgeQuery } from '@agent-devdesk/contracts/engine/knowledge.js'
import { createEngineApi } from '../src/engine/index'

test('knowledge lookups are project-scoped, cancellable, and keep query text out of URLs', async () => {
  const calls: { path: string; init: RequestInit }[] = []
  const engine = createEngineApi(async (path, init = {}) => {
    calls.push({ path, init })
    return new Response('{}')
  })
  const project = engine.project({ id: 'P-a', status: 'running', runtimeId: 'run-a' })
  const { signal } = new AbortController()
  const query: KnowledgeQuery = {
    q: '如何复用检查？', taskId: 'T-1', tag: '恢复', history: true,
    source: 'task', module: '验收', applicableVersion: 'v3.1',
  }
  await project.knowledge.search(query, signal)
  await project.knowledge.ask(query, signal)
  await project.knowledge.detail({ id: 'K-1', version: 3 }, signal)
  assert.deepEqual(calls.map(call => call.path), ['search', 'ask', 'detail'].map(action =>
    '/api/v2/projects/P-a/knowledge/' + action))
  assert.deepEqual(calls.map(({ init }) => JSON.parse(String(init.body))), [query, query, { id: 'K-1', version: 3 }])
  assert.ok(calls.every(({ init }) => init.method === 'POST' && init.signal === signal))
})

test('a rejected knowledge correction does not resubmit against a newer source version', async () => {
  let calls = 0
  const edit: KnowledgeMutation = {
    action: 'edit', id: 'K-2', expectedVersion: 5, title: '约定',
    content: '使用 pnpm', topic: '依赖', tags: [], roles: ['main'],
    module: '构建', applicableVersion: '',
  }
  const project = createEngineApi(async (path, init) => {
    calls++
    assert.equal(path, '/api/v2/projects/P-b/knowledge/manage')
    assert.deepEqual(JSON.parse(String(init?.body)), edit)
    throw new Error('stale')
  }).project({ id: 'P-b', status: 'running', runtimeId: 'run-b' })
  await assert.rejects(project.knowledge.manage(edit), /stale/)
  assert.equal(calls, 1)
})
