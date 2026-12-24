import assert from 'node:assert/strict'
import { test } from 'node:test'
import { api } from '../src/shared/api/client'
import { canMigrateProposal, type Task } from '../src/shared/api/types'

const task: Task = {
  id: 't/1', projectId: 'p', title: '提案', goal: '验证', status: 'failed', revision: 3,
  createdAt: '', updatedAt: '', worktree: '/worktree', originMainSessionId: 'session',
  changeId: 'task-one', progress: { total: 2, complete: 0, remaining: 2 },
}

test('migration is offered for failed legacy and interrupted isolated proposals with no implementation', () => {
  assert.ok(canMigrateProposal(task))
  assert.ok(canMigrateProposal({ ...task, workspaceMode: 'isolated', status: 'interrupted' }))
  const blocked: Partial<Task>[] = [
    { workspaceMode: 'shared' }, { originMainSessionId: undefined }, { worktree: undefined },
    { status: 'implementing' }, { progress: undefined }, { progress: { total: 2, complete: 1, remaining: 1 } },
    { candidateSha: 'candidate' }, { archivePath: 'archive' }, { mergeIntent: 'pending' }, { mergeSha: 'merged' },
    { plan: { id: 'group', title: '组', key: 'a', dependsOn: [], integration: false, waiting: false } },
  ]
  for (const patch of blocked) assert.equal(canMigrateProposal({ ...task, ...patch }), false)
})

test('migration, implementation and file undo send separate version-bound requests', async t => {
  const calls: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push([path, init.method, JSON.parse(String(init.body))])
    return new Response('{}')
  })
  await api.action(task.id, { name: 'migrateShared', goalVersion: 1, revision: 3 })
  await api.action(task.id, { name: 'approve', goalVersion: 1, revision: 4 })
  await api.undoShared({ ...task, revision: 4, workspaceMode: 'shared' }, 'src/a #.ts', 'before')
  assert.deepEqual(calls, [
    ['/api/tasks/t%2F1/migrate-shared', 'POST', { revision: 3, goalVersion: 1 }],
    ['/api/tasks/t%2F1/actions', 'POST', { action: 'approve', revision: 4, goalVersion: 1 }],
    ['/api/tasks/t%2F1/undo-shared', 'POST', { revision: 4, goalVersion: 1, path: 'src/a #.ts', undoVersion: 'before' }],
  ])
})
