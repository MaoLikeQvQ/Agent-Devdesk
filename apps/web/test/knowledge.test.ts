import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KnowledgeHit, KnowledgeMutation, KnowledgeQuery } from '@agent-devdesk/contracts/engine/knowledge.js'
import { createEngineApi } from '../src/engine/index'
import { canPublishExperience, localTime, parseSchedule } from '../src/features/runtime/knowledge/lifecycle'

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

test('local review and expiry times round trip as UTC, rejecting expired or reversed ranges', () => {
  const review = '2030-09-01T09:45'
  const expiry = '2030-09-02T12:20'
  const now = Date.parse('2030-08-01T00:00')
  const result = parseSchedule(review, expiry, now)
  assert.ok(result?.reviewAt && result.expiresAt)
  assert.equal(localTime(result.reviewAt), review)
  assert.equal(localTime(result.expiresAt), expiry)
  assert.deepEqual(parseSchedule('', '', now), { reviewAt: null, expiresAt: null })
  assert.equal(parseSchedule(review, review, now), undefined)
  assert.equal(parseSchedule(expiry, review, now), undefined)
  assert.equal(parseSchedule(review, '', Date.parse(review)), undefined)
  assert.equal(parseSchedule('', 'invalid', now), undefined)
})

test('only an active, recorded task check can offer reusable project experience', () => {
  const item: KnowledgeHit = {
    id: 'K-3', version: 2, status: 'active', kind: 'case', outcome: 'failure', title: '回归',
    content: '检查失败', tags: [], roles: ['taskLead'], topic: '回归', updatedAt: '',
    source: { id: 'event:1', kind: 'task', taskId: 'T-1', label: '检查', version: '1', attemptId: 'check:123' },
  }
  assert.equal(canPublishExperience(item), true)
  assert.equal(canPublishExperience({ ...item, outcome: 'success' }), true)
  assert.equal(canPublishExperience({ ...item, status: 'pending' }), false)
  assert.equal(canPublishExperience({ ...item, outcome: 'unknown' }), false)
  assert.equal(canPublishExperience({ ...item, source: { ...item.source, attemptId: 'merge:1' } }), false)
  assert.equal(canPublishExperience({ ...item, source: { ...item.source, taskId: undefined } }), false)
})
