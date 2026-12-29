import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BoardTask } from '@agent-devdesk/contracts'
import type { Snapshot, Task } from '@agent-devdesk/contracts/engine/contracts.js'
import { engineSignals, localSignals } from '../src/features/session/work-signals'

function local(id: string, patch: Partial<BoardTask> = {}): BoardTask {
  return { id, title: id, projectId: 'p', originMainSessionId: 'm', status: 'implementing', goal: '',
    createdAt: '', updatedAt: '', revision: 1, ...patch }
}

test('local work follows project and origin, not retained errors or stale questions', () => {
  const tasks = [local('old', { status: 'interrupted' }), local('other', { projectId: 'x' }),
    local('foreign', { originMainSessionId: 'x' }), local('done', { status: 'delivered' }),
    local('live', { error: 'old', progress: { complete: 2, total: 5, remaining: 3 } }),
    local('review', { status: 'ready' }), local('question', { workspaceMode: 'shared', status: 'failed' })]
  const result = localSignals(tasks, ['question', 'done'], 'p', 'm')
  assert.deepEqual(result.map(s => [s.id, s.kind]), [
    ['question', 'attention'], ['review', 'attention'], ['live', 'running'], ['old', 'failed'],
  ])
  assert.equal(result[0].answerSession, 'question')
  assert.equal(result[1].tab, 'acceptance')
  assert.match(result[2].detail ?? '', /2\/5/)
  assert.deepEqual(localSignals(tasks, [], '', 'm'), [])
})

test('engine uses current review version and lead; queued, deleted and finished work is not live', () => {
  const task = (id: string, status: Task['status']) => ({ id, title: id, originMainSessionId: 'm', status } as Task)
  const snapshot = { sessions: [{ id: 'm', target: 'main' },
    { id: 'lead', target: 'task', taskId: 'ask', pendingQuestionId: 'q' }], tasks: [
    task('old', 'failed'), task('ask', 'paused'), task('done', 'completed'),
    { ...task('waiting', 'running'), implementationStarted: false },
    { ...task('gone', 'running'), deletedAt: 'yesterday' },
    { ...task('other', 'running'), originMainSessionId: 'elsewhere' },
    task('live', 'running'), { ...task('review', 'pending_review'), deliverySummary: { revision: 7 } },
  ] } as unknown as Snapshot
  const result = engineSignals(snapshot, 'm')
  assert.deepEqual(result.map(s => s.id), ['ask', 'review', 'live', 'old'])
  assert.equal(result[0].answerSession, 'lead')
  assert.equal(result[1].revision, 7)
  snapshot.tasks.at(-1)!.status = 'running'
  assert.equal(engineSignals(snapshot, 'm').find(s => s.id === 'review')?.revision, undefined)
  assert.deepEqual(engineSignals(snapshot, 'lead'), [])
})
