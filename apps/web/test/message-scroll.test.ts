import assert from 'node:assert/strict'
import { test } from 'node:test'
import { messageScrollTop, traceScrollLimit } from '../src/features/session/message-scroll'

test('opening a long trace keeps visible titles in place and reveals a few rows near the bottom', () => {
  const view = { scrollTop: 43, clientHeight: 832 }
  assert.equal(traceScrollLimit(view, 604), 43)
  assert.equal(traceScrollLimit(view, 40), 153)
  assert.equal(traceScrollLimit({ scrollTop: 0, clientHeight: 250 }, 40), 60)
})

test('small upward scrolls pause following even if the next reply arrives before the scroll event', () => {
  const last = { scrollTop: 400, clientHeight: 600 }
  const view = { scrollTop: 388, scrollHeight: 1000, clientHeight: 600 }
  assert.equal(messageScrollTop(view, last, 'scroll'), null)
  view.scrollHeight += 80
  assert.equal(messageScrollTop(view, last, 'update'), null)
  assert.equal(messageScrollTop(view, null, 'update'), null)
})

test('scrolled-up readers resume at the bottom or by jumping to the latest message', () => {
  const view = { scrollTop: 399, scrollHeight: 1000, clientHeight: 600 }
  assert.equal(messageScrollTop(view, null, 'scroll'), null)
  assert.equal(messageScrollTop(view, null, 'jump'), 400)
  view.scrollTop = 399.75
  const bottom = messageScrollTop(view, null, 'scroll')
  assert.equal(bottom, view.scrollTop)
  view.scrollHeight += 60
  assert.equal(messageScrollTop(view, { scrollTop: bottom, clientHeight: 600 }, 'update'), 460)
})

test('resizing the viewport or shrinking content at the bottom keeps following', () => {
  const view = { scrollTop: 400, scrollHeight: 1000, clientHeight: 500 }
  assert.equal(messageScrollTop(view, { scrollTop: 400, clientHeight: 600 }, 'update'), 500)
  view.scrollHeight = 800
  view.scrollTop = 300
  assert.equal(messageScrollTop(view, { scrollTop: 500, clientHeight: 500 }, 'update'), 300)
})

test('a queued scroll from the previous resize keeps following when the next wrap arrives first', () => {
  const last = { scrollTop: 8899, clientHeight: 600 }
  const view = { ...last, scrollHeight: 9740 }
  assert.equal(messageScrollTop(view, last, 'scroll'), 9140)
  assert.equal(messageScrollTop({ ...view, scrollTop: 8898 }, last, 'scroll'), null)
  assert.equal(messageScrollTop(view, null, 'scroll'), null)
})

test('WebKit can keep the old bottom in view before the resized table finishes wrapping', () => {
  const last = { scrollTop: 416, clientHeight: 517 }
  const view = { scrollTop: 329, clientHeight: 604, scrollHeight: 947 }
  assert.equal(messageScrollTop(view, last, 'scroll'), 343)
  assert.equal(messageScrollTop(view, last, 'update'), 343)
  assert.equal(messageScrollTop(view, null, 'update'), null)
  view.scrollTop -= 12
  assert.equal(messageScrollTop(view, last, 'scroll'), null)
})
