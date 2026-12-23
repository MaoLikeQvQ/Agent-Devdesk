import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { MainDetail } from '../src/shared/api/types'
import { applyMainDeltas } from '../src/shared/api/main-stream'

const run = { sessionId: 'main', startedAt: '2026-01-01T00:00:00Z' }
const detail: MainDetail = {
  session: { id: run.sessionId, target: 'main', projectId: null, taskId: null, name: '测试', createdAt: run.startedAt, updatedAt: run.startedAt },
  messages: [],
  busy: 'chat',
  activity: { startedAt: run.startedAt, tools: [], stream: '已完成' },
}

test('main reply applies a batch against the latest snapshot, including retry truncation and UTF-16 offsets', () => {
  const next = applyMainDeltas(detail, [
    { ...run, offset: 0, delta: '已完成' },
    { ...run, offset: 3, delta: '旧稿' },
    { ...run, offset: 5, truncateTo: 3 },
    { ...run, offset: 3, delta: '🎯' },
    { ...run, offset: 5, delta: '新稿' },
  ])
  assert.equal(next?.activity?.stream, '已完成🎯新稿')
  assert.equal(next?.messages, detail.messages)
  assert.equal(detail.activity?.stream, '已完成')
})

test('queued deltas cannot overwrite another session, a different run or a finished reply', () => {
  const delta = { ...run, offset: 3, delta: '新稿' }
  assert.equal(applyMainDeltas(detail, [
    { ...delta, sessionId: 'other' },
    { ...delta, startedAt: 'earlier' },
    { ...delta, offset: 4 },
  ]), detail)
  const finished = { ...detail, activity: undefined, busy: undefined }
  assert.equal(applyMainDeltas(finished, [delta]), finished)
  assert.equal(applyMainDeltas(undefined, [delta]), undefined)
})

test('tool edges arrive in the same batch as text without regressing a newer poll', () => {
  const trace = { id: 'a', kind: 'tool' as const, name: 'run_check', textOffset: 3, status: 'running' as const }
  const start = { ...run, offset: 3, trace }
  const finish = { ...run, offset: 3, trace: { ...trace, status: 'failed' as const, exitCode: 127 } }
  const running = applyMainDeltas(detail, [start])
  assert.deepEqual(running?.activity?.trace, [trace])
  const completed = applyMainDeltas(running, [finish])
  assert.deepEqual(completed?.activity?.trace, [finish.trace])
  assert.equal(applyMainDeltas(completed, [start, finish]), completed)
  const next = applyMainDeltas(detail, [start, finish, { ...run, offset: 3, delta: '下一段' }])
  assert.equal(next?.activity?.stream, '已完成下一段')
  assert.deepEqual(next?.activity?.trace, [finish.trace])
  assert.equal(next?.messages, detail.messages)
  assert.equal(detail.activity?.trace, undefined)
})
