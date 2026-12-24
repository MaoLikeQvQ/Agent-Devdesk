import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EditRun } from '@agent-devdesk/contracts/engine/session-edits.js'
import { createEngineApi } from '../src/engine/index'
import { discussionFeedback, editTimeline } from '../src/features/session/edit-timeline'

test('workspace and runtime edits preserve session scope, exact paths and approval ids', async () => {
  const calls: { path: string; init: RequestInit }[] = []
  const engine = createEngineApi(async (path, init = {}) => {
    calls.push({ path, init })
    return new Response('{}')
  })
  const project = engine.project({ id: 'p/a', status: 'running', runtimeId: 'runtime' })
  const { signal } = new AbortController()
  const file = 'src/a + b/#标题?.ts'
  for (const [i, edits] of [engine.workspaceEdits('s/a'), project.session('s/a').edits].entries()) {
    const base = (i ? '/api/v2/projects/p%2Fa' : '/api') + '/sessions/s%2Fa/edits'
    await edits.get(signal)
    await edits.diff(file, 'r#1', signal)
    await edits.diff(file, undefined, signal)
    await edits.act({ action: 'mode', mode: 'smart' })
    await edits.act({ action: 'workspace', workspaceMode: 'isolated' })
    await edits.act({ action: 'workspace', workspaceMode: 'shared' })
    await edits.act({ action: 'decide', id: 'approval1', allow: false })
    await edits.act({ action: 'undo', runId: 'r#1', path: file })
    await edits.act({ action: 'undo', runId: 'r#1' })
    assert.deepEqual(calls.map(c => c.path), [
      base, base + '/diff?' + new URLSearchParams({ path: file, runId: 'r#1' }),
      base + '/diff?' + new URLSearchParams({ path: file }), base, base, base, base, base, base,
    ])
    assert.ok(calls.slice(0, 3).every(c => c.init.signal === signal))
    assert.ok(calls.slice(3).every(c => c.init.method === 'POST'))
    assert.deepEqual(calls.slice(3).map(c => JSON.parse(String(c.init.body))), [
      { action: 'mode', mode: 'smart' },
      { action: 'workspace', workspaceMode: 'isolated' }, { action: 'workspace', workspaceMode: 'shared' },
      { action: 'decide', id: 'approval1', allow: false },
      { action: 'undo', runId: 'r#1', path: file }, { action: 'undo', runId: 'r#1' },
    ])
    calls.length = 0
  }
})

test('workspace verification and workers remain visible after command receipts are deduplicated', () => {
  const trace = { id: 'cmd', kind: 'tool' as const, name: 'run_check', status: 'completed' as const }
  const messages = [{ id: 'u', role: 'user' }, { id: 'a', role: 'assistant', activity: { trace: [trace] } }]
  const run: EditRun = {
    id: 'r', messageId: 'u', startedAt: '1', status: 'completed', files: [],
    checks: [{ command: 'pnpm test', exitCode: 0, success: true, traceId: trace.id }],
  }
  const verified: EditRun = { ...run, branch: 'master', verification: 'stale' }
  const team: EditRun = { ...run, checks: [], workers: [{ name: 'A', paths: ['app.ts'], status: 'interrupted' }] }
  assert.deepEqual(editTimeline(messages, [verified]).groups.get('a'), [{ ...verified, checks: [] }])
  const work = editTimeline(messages, [team])
  assert.deepEqual(work.groups.get('a'), [team])
  assert.equal(work.checkOnly, false)
})

test('each edit follows its final reply, interruptions survive missing replies, and plain chat stays clear', () => {
  const messages = [
    { id: 'u1', role: 'user' }, { id: 'a1', role: 'assistant' }, { id: 'a2', role: 'assistant' },
    { id: 'notice', role: 'system' }, { id: 'u2', role: 'user' },
    { id: 'late', role: 'assistant', anchorUserMessageId: 'u1' },
  ]
  const done: EditRun = { id: 'r1', messageId: 'u1', status: 'completed', files: [{ path: 'a.ts' }], checks: [], startedAt: '1' }
  const interrupted: EditRun = { ...done, id: 'r2', messageId: 'u2', status: 'interrupted', files: [], startedAt: '2' }
  const chat: EditRun = { ...done, id: 'r3', messageId: 'u3', files: [], startedAt: '3' }
  const runs = [chat, interrupted, done]
  const { groups, latest } = editTimeline(messages, runs)
  assert.deepEqual(groups.get('late'), [done])
  assert.deepEqual(groups.get('u2'), [interrupted])
  assert.equal(groups.size, 2)
  assert.equal(latest, interrupted)
  const next = editTimeline([...messages, { id: 'u3', role: 'user' }], runs)
  assert.equal(next.latest, chat)
  assert.equal(next.groups.size, 2)
  assert.equal(editTimeline([...messages, { id: 'u4', role: 'user' }], runs).latest, undefined)
})

test('checks already shown beside the reply are not repeated in the edit footer', () => {
  const trace = { id: 'cmd', kind: 'tool' as const, name: 'run_check', status: 'completed' as const }
  const user = { id: 'user', role: 'user' }
  const run: EditRun = { id: 'run', messageId: user.id, status: 'completed', files: [], startedAt: '1',
    checks: [{ command: '自定义命令', traceId: trace.id, success: true, exitCode: 0 }] }
  for (const metadata of [{ activity: { trace: [trace] } }, { replyActivity: { events: [{ trace }] } }]) {
    const messages = [user, { id: 'reply', role: 'assistant', ...metadata }]
    assert.equal(editTimeline(messages, [run]).groups.size, 0)
    const changed = { ...run, files: [{ path: 'a.ts' }] }
    assert.deepEqual(editTimeline(messages, [changed]).groups.get('reply')?.[0].checks, [])
  }
  assert.deepEqual(editTimeline([user], [run]).groups.get(user.id)?.[0].checks, run.checks)
})

test('an interrupted check without an exit receipt offers to continue checking and keeps file failures distinct', () => {
  const user = { id: 'question', role: 'user' }
  const run: EditRun = { id: 'run', messageId: user.id, status: 'stopped', files: [], startedAt: '1', checks: [] }
  const trace = { id: 'cmd', kind: 'tool' as const, name: 'run_check', status: 'cancelled' as const }
  const reply = { id: 'reply', role: 'assistant', activity: { trace: [trace] } }
  const stopped = editTimeline([user, reply], [run])
  assert.equal(stopped.checkOnly, true)
  assert.equal(stopped.groups.size, 0)
  const edit = { ...reply, activity: { trace: [trace, { ...trace, id: 'edit', name: 'edit' }] } }
  assert.equal(editTimeline([user, edit], [run]).checkOnly, false)
  assert.equal(editTimeline([user, edit], [run]).groups.size, 1)
})

test('only a plain stop is neutral, timeouts and other failures keep the reason', () => {
  assert.deepEqual(discussionFeedback('已停止'), { stopped: true, error: undefined })
  for (const error of ['会话连续 10 分钟没有进展，已停止', '连接失败', undefined])
    assert.deepEqual(discussionFeedback(error), { stopped: false, error })
})

test('only a visible stop on the current turn replaces its stop notice', () => {
  const user = { id: 'u', role: 'user' }
  const reply = { id: 'a', role: 'assistant' }
  const trace = { id: 'cmd', kind: 'tool', name: 'run_check', status: 'cancelled' } as const
  const inline = { ...reply, activity: { trace: [{ ...trace, textOffset: 3 }] } }
  const hidden = { ...reply, activity: { trace: [trace] } }
  const runtime = { ...reply, replyActivity: { events: [{ trace, afterMessageId: reply.id }] } }
  const run: EditRun = { id: 'r', messageId: 'u', status: 'stopped', files: [], startedAt: '1', checks: [] }
  assert.equal(editTimeline([user, hidden], [run]).stopShown, false)
  assert.equal(editTimeline([user, hidden], [{ ...run, files: [{ path: 'a.ts' }] }]).stopShown, true)
  const paused = { ...reply, replyActivity: { status: 'paused', events: [{ trace }] } }
  for (const row of [inline, runtime, paused]) {
    assert.equal(editTimeline([user, row], [run]).stopShown, true)
    assert.equal(editTimeline([user, row, { ...user, id: 'u2' }], [run]).stopShown, false)
  }
})
