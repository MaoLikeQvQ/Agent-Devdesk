import assert from 'node:assert/strict'
import test from 'node:test'
import { checklistProgress, taskAction } from '../src/features/runtime/task/progress'

test('task questions take priority over resuming, but not during pause or after completion', () => {
  assert.equal(taskAction('paused', 'q'), 'answer')
  assert.equal(taskAction('running', 'q'), 'answer')
  assert.equal(taskAction('pausing', 'q'), null)
  assert.equal(taskAction('completed', 'q'), null)
  assert.equal(taskAction('paused', null), 'resume')
  assert.equal(taskAction('failed'), 'resume')
  assert.equal(taskAction('pending_review'), 'review')
  assert.equal(taskAction('running'), null)
  assert.equal(taskAction('queued'), null)
})

test('checklist counts are independent of approval and task status', () => {
  assert.equal(checklistProgress([]), null)
  assert.deepEqual(checklistProgress([{ done: false }, { done: true }]), { done: 1, total: 2 })
  assert.deepEqual(checklistProgress([{ done: true }]), { done: 1, total: 1 })
})
