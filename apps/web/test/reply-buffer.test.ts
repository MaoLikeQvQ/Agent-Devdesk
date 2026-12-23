import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replyBuffer, type LiveReplyState } from '../src/features/runtime/chat/reply-buffer'
import type { Message } from '@agent-devdesk/contracts/engine/contracts.js'
import { commandProgress } from '../src/features/session/trace-zh-CN'
import { traceGroups } from '../src/features/session/trace-groups'

test('command clock uses the original start and real output timestamps even after switching sessions', () => {
  const timing = { startedAt: 1000, timeoutMs: 1800000 }
  assert.equal(commandProgress({}, 2500), '等待命令启动')
  assert.equal(commandProgress(timing, 2500), '已用 1 秒 · 尚无输出 · 上限 30 分')
  assert.equal(commandProgress(timing, 1313000), '已用 21 分 52 秒 · 尚无输出 · 上限 30 分')
  assert.equal(commandProgress({ ...timing, lastOutputAt: 1308000 }, 1313000), '已用 21 分 52 秒 · 距上次输出 5 秒 · 上限 30 分')
  assert.equal(commandProgress({ startedAt: 1000 }, 0), '已用 0 秒 · 尚无输出')
})

test('a late command start cannot replace an already observed terminal event', () => {
  const start = { id: 'c', name: 'run_check', kind: 'tool', status: 'running' } as const
  for (const status of ['completed', 'cancelled', 'failed'] as const) {
    const end = { ...start, status }
    assert.deepEqual(traceGroups([start, end, start], true), [{ kind: 'tools', id: 'c', items: [end] }])
  }
})

test('runtime chat combines one frame of text and activity without replaying snapshots or crossing sessions', () => {
  const renders: LiveReplyState[] = []
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  const buffer = replyBuffer('main', reply => renders.push(reply), {
    requestAnimationFrame(callback) { frames.set(++id, callback); return id },
    cancelAnimationFrame(frame) { frames.delete(frame) },
  })
  const flush = () => {
    assert.equal(frames.size, 1)
    const [frame, callback] = frames.entries().next().value!
    frames.delete(frame)
    callback(0)
    return renders.at(-1)!
  }
  const data = { actorId: 'actor', sessionId: 'main', text: '你' }
  const activity = { id: 'activity', sessionId: 'main', thinkingLevel: null, events: [], status: 'running' as const }
  buffer.receive({ type: 'delta', data: { ...data, sessionId: 'other' } })
  assert.equal(frames.size, 0)
  buffer.receive({ type: 'delta', data })
  buffer.receive({ type: 'reply_activity', data: activity })
  buffer.receive({ type: 'delta', data: { ...data, text: '好' } })
  assert.equal(renders.length, 0)
  assert.deepEqual(flush(), { id: 'actor', text: '你好', activity, writing: true })
  buffer.receive({ type: 'reply_activity', data: { ...activity, events: [{ kind: 'tool_end' }] } })
  assert.equal(flush().writing, false)
  assert.equal(buffer.receive({ type: 'reply_activity', data: activity }), false)
  assert.equal(frames.size, 0)

  buffer.receive({ type: 'delta', data: { ...data, snapshot: true, text: '你好' } })
  buffer.receive({ type: 'delta', data: { ...data, text: '！' } })
  const resumed = flush()
  assert.equal(resumed.text, '你好！')
  assert.equal(resumed.writing, true)
  const segment = { id: 'next', anchorUserMessageId: 'question', createdAt: 'now' }
  buffer.receive({ type: 'delta', data: { ...data, segment, text: '下一段' } })
  buffer.receive({ type: 'reply_activity', data: { ...activity, segment, status: 'completed' } })
  const final = flush()
  assert.equal(final.text, '下一段')
  assert.equal(final.activity?.status, 'completed')
  assert.equal(buffer.receive({ type: 'reply_activity', data: { ...activity, events: [{ kind: 'tool_start' }] } }), false)
  assert.equal(frames.size, 0)
  assert.equal(renders[0].text, '你好')

  buffer.receive({ type: 'delta', data })
  buffer.cancel()
  assert.equal(frames.size, 0)
})

test('TaskLead can reuse the same actor for text after a command without replaying its first paragraph', () => {
  let shown: LiveReplyState | undefined
  let frame: FrameRequestCallback
  const buffer = replyBuffer('task', reply => { shown = reply }, {
    requestAnimationFrame(callback) { frame = callback; return 1 },
    cancelAnimationFrame() {},
  })
  const data = { actorId: 'lead', sessionId: 'task', text: '先检查。' }
  const activity = { id: 'reply', sessionId: 'task', thinkingLevel: null, status: 'running' as const, events: [] }
  buffer.receive({ type: 'reply_activity', data: activity })
  buffer.receive({ type: 'delta', data })
  frame!(0)
  assert.equal(shown?.text, '先检查。')
  buffer.receive({ type: 'reply_activity', data: { ...activity, message: { id: 'one', content: data.text } as Message } })
  buffer.receive({ type: 'reply_activity', data: { ...activity, events: [{ kind: 'tool_start' }] } })
  frame!(0)
  assert.equal(shown?.text, '')
  buffer.receive({ type: 'delta', data: { ...data, text: '检查通过。' } })
  frame!(0)
  assert.equal(shown?.text, '检查通过。')
})
