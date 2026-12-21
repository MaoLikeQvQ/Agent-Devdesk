import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Task } from '@agent-devdesk/contracts'
import { taskTrashGroups, taskTrashRequest } from '../src/features/task-board/trash'

function task(id: string, patch: Partial<Task> = {}): Task {
  return { id, projectId: 'p', title: id, status: 'failed', revision: 1, goal: '', createdAt: '', updatedAt: '', ...patch }
}

test('trash keeps all plan members together without merging other projects or standalone tasks', () => {
  const plan = { id: 'same', key: 'ui', title: '方案', dependsOn: [], integration: false, waiting: false }
  const tasks = [
    task('member', { plan }),
    task('other', { plan, projectId: 'other' }),
    task('same'),
    task('integration', { plan: { ...plan, integration: true } }),
  ]
  assert.deepEqual(taskTrashGroups(tasks).map(group => group.map(item => item.id)), [
    ['member', 'integration'], ['other'], ['same'],
  ])
})

test('trash sends only the selected IDs and goal versions, with a legacy version of one', () => {
  const tasks = [task('first'), task('second', { goalVersion: 3 })]
  assert.deepEqual(taskTrashRequest({ action: 'trash', tasks }), {
    action: 'trash',
    targets: [{ id: 'first', goalVersion: 1 }, { id: 'second', goalVersion: 3 }],
  })
})

test('restore and purge keep each trash generation and only purge sends confirmation', () => {
  const tasks = [
    { ...task('first'), deletedAt: '2026-01-01T11:00:00.000Z' },
    { ...task('second', { goalVersion: 3 }), deletedAt: '2026-01-01T11:00:00.001Z' },
  ]
  const targets = [
    { id: 'first', goalVersion: 1, deletedAt: tasks[0].deletedAt },
    { id: 'second', goalVersion: 3, deletedAt: tasks[1].deletedAt },
  ]
  assert.deepEqual(taskTrashRequest({ action: 'restore', tasks }), { action: 'restore', targets })
  assert.deepEqual(taskTrashRequest({ action: 'purge', tasks }), { action: 'purge', targets, confirmed: true })
})
