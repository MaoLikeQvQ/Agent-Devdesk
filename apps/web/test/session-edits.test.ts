import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EditRun } from '@agent-devdesk/contracts/engine/session-edits.js'
import { createEngineApi } from '../src/engine/index'
import { editTimeline } from '../src/features/session/edit-timeline'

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
    await edits.act({ action: 'decide', id: 'approval1', allow: false })
    await edits.act({ action: 'undo', runId: 'r#1', path: file })
    await edits.act({ action: 'undo', runId: 'r#1' })
    assert.deepEqual(calls.map(c => c.path), [
      base, base + '/diff?' + new URLSearchParams({ path: file, runId: 'r#1' }),
      base + '/diff?' + new URLSearchParams({ path: file }), base, base, base, base,
    ])
    assert.ok(calls.slice(0, 3).every(c => c.init.signal === signal))
    assert.ok(calls.slice(3).every(c => c.init.method === 'POST'))
    assert.deepEqual(calls.slice(3).map(c => JSON.parse(String(c.init.body))), [
      { action: 'mode', mode: 'smart' }, { action: 'decide', id: 'approval1', allow: false },
      { action: 'undo', runId: 'r#1', path: file }, { action: 'undo', runId: 'r#1' },
    ])
    calls.length = 0
  }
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
