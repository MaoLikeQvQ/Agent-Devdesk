import assert from 'node:assert/strict'
import { test } from 'node:test'
import { replyBuffer, type LiveReplyState } from '../src/features/runtime/chat/reply-buffer'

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
  assert.equal(renders[0].text, '你好')

  buffer.receive({ type: 'delta', data })
  buffer.cancel()
  assert.equal(frames.size, 0)
})
