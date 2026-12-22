import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KnowledgeHit, KnowledgeMutation, KnowledgeQuery } from '@agent-devdesk/contracts/engine/knowledge.js'
import { createEngineApi } from '../src/engine/index'
import { graphLayout, graphLinks, graphNode, summarizeMemories, type GraphEntry } from '../src/features/knowledge/graph'
import { canPublishExperience, localTime, parseSchedule } from '../src/features/runtime/knowledge/lifecycle'

test('workspace knowledge scopes never start an engine or send an ungrouped query to a project', async () => {
  const calls: { path: string; init: RequestInit }[] = []
  const api = createEngineApi(async (path, init = {}) => {
    calls.push({ path, init })
    return new Response('{}')
  })
  const { signal } = new AbortController()
  const q = { q: '回复偏好', view: 'user' as const }
  await api.workspaceKnowledge(null).status(signal)
  await api.workspaceKnowledge(null).search(q, signal)
  await api.workspaceKnowledge('project-a').search(q, signal)
  await api.workspaceKnowledge('project-b').ask(q, signal)
  assert.deepEqual(calls.map(call => call.path), [
    '/api/workspace-knowledge/ungrouped/knowledge/status',
    '/api/workspace-knowledge/ungrouped/knowledge/search',
    '/api/workspace-knowledge/project-a/knowledge/search',
    '/api/workspace-knowledge/project-b/knowledge/ask',
  ])
  assert.ok(calls.every(({ init }) => init.signal === signal))
  assert.ok(calls.slice(1).every(({ init }) => init.method === 'POST' && init.body === JSON.stringify(q)))
})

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

test('graph preserves the memory horizon and links related entries in both directions', () => {
  const fact: GraphEntry = { id: 'a', title: '发布', content: '桌面构建', category: 'fact', enabled: true }
  const a = graphNode(fact)
  const b = graphNode({ ...fact, id: 'b', category: 'procedure' })
  const c = graphNode({ ...fact, id: 'c', category: 'decision', content: '主题配色' })
  assert.equal(a.horizon, 'short')
  assert.equal(graphNode(fact, 2).horizon, 'long')
  assert.equal(b.horizon, 'long')
  const { edges, neighbors } = graphLinks([a, b, c])
  assert.deepEqual(edges, [{ from: 'a', to: 'b' }])
  assert.deepEqual(neighbors.get('a'), [{ node: b, sharedContext: true }])
  assert.deepEqual(neighbors.get('b'), [{ node: a, sharedContext: true }])
})

test('dense graphs keep labels and the overflow action apart and prioritize selected matches', () => {
  const nodes = Array.from({ length: 80 }, (_, i) => graphNode({
    id: String(i), title: '长标题'.repeat(30), content: '', enabled: true, category: i % 2 ? 'procedure' : 'fact',
  }))
  const matches = new Set(['72', '73'])
  for (const [width, height] of [[330, 340], [720, 480], [1440, 860]]) {
    const { positions, labelWidth, hiddenCount } = graphLayout(nodes, width, height, { showOverflow: true })
    assert.ok(hiddenCount > 0)
    assert.equal(positions.size + hiddenCount, nodes.length)
    const points = [...positions.values()]
    for (const [i, { x, y }] of points.entries()) {
      assert.ok(x >= labelWidth / 2 && x <= width - labelWidth / 2)
      assert.ok(y >= 16 && y <= height - 36 - 16)
      assert.ok(points.slice(i + 1).every(p => Math.abs(p.x - x) >= labelWidth || Math.abs(p.y - y) >= 31))
    }
    const filtered = graphLayout(nodes, width, height, { selectedId: '79', matches, showOverflow: true })
    assert.equal(filtered.hiddenCount, 0)
    assert.ok(['79', ...matches].every(id => filtered.positions.has(id)))
  }
  assert.equal(graphLayout(nodes, 0, 0).positions.size, 0)
})

test('local summaries keep relevant source sentences per project and exclude disabled advice', () => {
  const note: GraphEntry = {
    id: 'a', projectId: 'p1', category: 'procedure', enabled: true,
    title: '开发步骤', content: '安装依赖。发布前验证桌面应用能否启动。完成归档。',
  }
  const summary = summarizeMemories([
    note, { ...note, id: 'duplicate' }, { ...note, id: 'b', projectId: 'p2' },
    { ...note, id: 'c', enabled: false, content: '发布前跳过检查。' },
    { ...note, id: 'd', category: 'preference', content: '发布前优先说明结论。' },
  ], '发布前需要验证什么？')
  assert.deepEqual(summary.map(({ entry, text, actionable }) => [entry.id, text, actionable]), [
    ['a', '发布前验证桌面应用能否启动。', true],
    ['b', '发布前验证桌面应用能否启动。', true],
    ['d', '发布前优先说明结论。', false],
  ])
})
