import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExternalReview, Task, TaskDetail } from '@agent-devdesk/contracts'
import { canInspectReview, reviewInput, sameReview } from '../src/features/task-detail/external-review'

const task: Task = {
  id: 'task', projectId: 'project', title: '本地验收', workspaceMode: 'shared', worktree: '/project',
  status: 'failed', goal: '检查', revision: 2, createdAt: '', updatedAt: 'updated', changeId: 'change',
  testCommand: 'pnpm test', previewCommand: 'pnpm dev', browserSteps: [{ kind: 'text', value: '通过' }],
  progress: { complete: 17, total: 20, remaining: 3 },
}
const detail: TaskDetail = {
  task, proposal: { approvedAt: 'approved', revision: 2, files: [] },
  proposalHistory: [], runs: [], checks: [], events: [], messages: [],
}
const review: ExternalReview = {
  eligible: true, revision: 2, goalVersion: 1, updatedAt: task.updatedAt, snapshot: 'a'.repeat(64),
  progress: { complete: 20, total: 20, remaining: 0 },
}

test('inspect only stopped, approved, independent shared tasks, including completed teams', () => {
  assert.ok(canInspectReview(detail))
  assert.ok(canInspectReview({ ...detail, task: { ...task, status: 'interrupted', team: { round: 1, workers: [] } } }))
  for (const patch of [
    { workspaceMode: 'isolated' }, { status: 'implementing' }, { status: 'delivered' }, { resumeAt: 'plan' },
    { plan: {} }, { revision: 3 }, { mergeIntent: 'merging' }, { team: { workers: [{ status: 'queued' }] } },
  ]) assert.equal(canInspectReview({ ...detail, task: { ...task, ...patch } as Task }), false)
  assert.equal(canInspectReview({ ...detail, proposal: undefined }), false)
  assert.equal(canInspectReview({ ...detail, proposal: { revision: 2, files: [] } }), false)
  assert.equal(canInspectReview({ ...detail, question: {} as TaskDetail['question'] }), false)
  assert.equal(canInspectReview({ ...detail, rechecking: true }), false)
})

test('a completed disk checklist preserves the recorded progress and requires an eligible snapshot', () => {
  assert.deepEqual(reviewInput(task, review), {
    revision: 2, goalVersion: 1, updatedAt: task.updatedAt, snapshot: review.snapshot, confirmed: true,
  })
  assert.equal(task.progress?.complete, 17)
  for (const patch of [
    { eligible: false }, { snapshot: undefined }, { revision: 1 }, { goalVersion: 2 }, { updatedAt: 'other' },
  ]) assert.equal(reviewInput(task, { ...review, ...patch }), undefined)
})

test('confirmation becomes invalid when scope, commands, browser steps or snapshot change', () => {
  const input = reviewInput(task, review)!
  assert.ok(sameReview({ ...task }, task, input, input))
  assert.equal(sameReview(task, task, input, undefined), false)
  assert.equal(sameReview(task, task, input, { ...input, snapshot: 'b'.repeat(64) }), false)
  for (const patch of [
    { id: 'other' }, { projectId: 'other' }, { worktree: '/new' }, { testCommand: 'other' },
    { previewCommand: 'other' }, { browserSteps: [] }, { targetBranch: 'new' },
  ]) assert.equal(sameReview({ ...task, ...patch }, task, input, input), false)
})
