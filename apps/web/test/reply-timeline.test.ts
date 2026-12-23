import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Message, ReplyActivity } from '@agent-devdesk/contracts/engine/contracts.js'
import type { ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { replyPositions } from '../src/features/runtime/chat/reply-timeline'
import { replyTimeline } from '../src/features/session/reply-timeline'
import { taskProgress } from '../src/features/session/live-output'
import type { Event } from '../src/shared/api/types'

function command(id: string, status: ToolTrace['status'] = 'running'): ToolTrace {
  return { kind: 'tool', name: 'run_check', id, status, hasLocalCommand: true }
}

test('project tools follow the text that requested them, including out-of-order completions and reload', () => {
  const rows = ['first', 'second', 'last'].map(id => ({ id, role: 'assistant' } as Message))
  const active: ReplyActivity = {
    id: 'reply', firstMessageId: 'first', status: 'running', sessionId: 's', thinkingLevel: null,
    events: [
      { kind: 'tool_start', trace: command('pre') },
      { kind: 'text' },
      { kind: 'tool_start', afterMessageId: 'first', trace: command('a') },
      { kind: 'tool_start', afterMessageId: 'second', trace: command('b') },
      { kind: 'tool_end', afterMessageId: 'second', trace: command('b', 'completed') },
      { kind: 'tool_error', afterMessageId: 'second', trace: command('a', 'failed') },
    ],
  }
  const running = replyPositions(rows, active)
  assert.deepEqual(running.after.get('first')?.entries.map(row => row.status), ['running', 'failed'])
  assert.equal(running.after.get('first')?.live, true)
  rows[2].replyActivity = { ...active, status: 'completed' }
  for (const state of [replyPositions(rows), replyPositions(rows, active)]) {
    assert.deepEqual(state.before.get('first')?.events.map(event => event.trace?.id), ['pre', undefined])
    assert.equal(state.before.has('last'), false)
    assert.equal(state.before.get('first')?.owner, 'last')
    assert.equal(state.after.get('first')?.live, false)
    assert.deepEqual(state.after.get('first')?.entries.map(row => row.id), ['a', 'a'])
    assert.deepEqual(state.after.get('second')?.entries.map(row => row.id), ['b', 'b'])
  }
  const fallback = replyPositions([rows[2]])
  assert.equal(fallback.before.get('last')?.events.length, active.events.length)
})

test('task tool positions survive a discarded retry and do not include the final answer in progress', () => {
  const row = (kind: string, text: string, trace?: ToolTrace, runId = 'run') =>
    ({ kind, text, data: { runId, trace, detail: { discardDraft: true } } }) as Event
  const { positions, prefixes } = taskProgress([
    row('agent.tool_started', '', command('pre')),
    row('agent.output_delta', '检查一'),
    row('agent.message_completed', '检查一'),
    row('agent.output_delta', '另一任务', undefined, 'other'),
    row('agent.output_delta', '残稿'),
    row('agent.retry_scheduled', '重试'),
    row('agent.tool_started', '', command('a')),
    row('agent.tool_started', '', command('b')),
    row('agent.output_delta', '检查二'),
    row('agent.tool_completed', '', command('b', 'completed')),
    row('agent.tool_started', '', command('c')),
    row('agent.output_delta', '结果'),
  ])
  assert.equal(prefixes.get('run'), '检查一检查二')
  const calls = Array.from(positions, ([id, textOffset]) => ({ trace: { ...command(id), textOffset } }))
  const groups = replyTimeline(calls, '检查一检查二结果')
  assert.deepEqual(groups.map(item => [item.offset, item.calls.map(call => call.trace.id)]), [
    [0, ['pre']], [3, ['a', 'b']], [6, ['c']],
  ])
})
