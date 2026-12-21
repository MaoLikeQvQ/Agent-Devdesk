import { test } from 'node:test'
import assert from 'node:assert/strict'
import { liveOutput } from '../src/features/session/live-output'
import type { Event } from '../src/shared/api/types'

test('a retry discards only its unfinished draft and keeps concurrent consultations separate', () => {
  const run = { id: 'lead', role: 'taskLead' as const, startedAt: '2026-01-01T00:00:00Z' }
  const events: Event[] = []
  function add(kind: string, text: string, runId = 'lead') {
    events.push({ kind, text, data: { runId, detail: { discardDraft: true } }, taskId: 't', seq: events.length, role: run.role, createdAt: run.startedAt })
  }
  add('agent.output_delta', '已查证。')
  add('agent.message_completed', '已查证。')
  add('agent.output_delta', '残稿')
  add('agent.output_delta', '只读答复', 'question')
  add('agent.retry_scheduled', '模型重试')
  assert.deepEqual(liveOutput(events, run), { stream: '已查证。', retry: '模型重试' })
  assert.equal(liveOutput(events, { ...run, id: 'question' }).stream, '只读答复')
  add('agent.output_delta', '完整结果')
  assert.deepEqual(liveOutput(events, run), { stream: '已查证。完整结果', retry: undefined })
})
