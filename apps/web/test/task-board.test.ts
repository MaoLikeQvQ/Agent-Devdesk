import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BoardTask, TaskStatus } from '../src/shared/api/types'
import { boardColumn, boardColumns } from '../src/engine/board'
import { boardStatus, runningAgents, taskGroup } from '../src/features/task-board/task-sections'

function task(status: TaskStatus, patch: Partial<BoardTask> = {}): BoardTask {
  return { id: 't', projectId: 'p', title: '交付', goal: '验收', revision: 1, createdAt: '', updatedAt: '', status, ...patch }
}

test('stopped work stays out of active and completed even with a candidate or a full checklist', () => {
  const failed = task('failed', { resumeAt: 'implement', progress: { total: 12, complete: 0, remaining: 12 } })
  const interrupted = task('interrupted', {
    resumeAt: 'verify', candidateSha: 'abc', progress: { total: 9, complete: 9, remaining: 0 },
    activity: { passed: 1, failed: true, agents: [{ name: 'w', role: 'worker', running: true, startedAt: '' }] },
  })
  assert.equal(taskGroup(failed), 'failed')
  assert.equal(taskGroup(interrupted), 'interrupted')
  assert.deepEqual(runningAgents(interrupted, taskGroup(interrupted)), [])
  assert.equal(taskGroup(task('ready', { candidateSha: 'abc' })), 'blocked')
  assert.equal(taskGroup(task('delivered')), 'done')
  assert.equal(taskGroup(task('draft')), 'queued')
})

test('a pending answer blocks the task while a single blocked worker does not stop an active lead', () => {
  const working = task('implementing', {
    activity: { agents: [], failed: false, passed: 0, workers: {
      total: 3, completed: 1, failed: 0, blocked: 1, running: 1, cancelled: 0,
    } },
  })
  assert.equal(taskGroup(working), 'progress')
  assert.equal(taskGroup(working, true), 'blocked')
  assert.equal(boardStatus(working, true), 'awaitingAnswer')
  assert.equal(taskGroup(task('failed'), true), 'failed')
})

test('review and integration use the actual position in the plan', () => {
  const plan = { id: 'p', title: '方案', key: 'ui', dependsOn: ['api'], integration: false, waiting: true }
  const waiting = task('review', { plan })
  assert.equal(taskGroup(waiting), 'blocked')
  assert.equal(boardStatus(waiting), 'awaitingDependency')
  const blocked = { ...waiting, planBlockers: [{ id: 'a', title: '接口', key: 'api', reason: 'failed' as const }] }
  assert.equal(boardStatus(blocked), 'dependencyBlocked')
  assert.equal(taskGroup(blocked), 'blocked')
  assert.equal(boardStatus({ ...blocked, status: 'interrupted' }), 'interrupted')
  assert.equal(boardStatus(task('review')), 'review')
  assert.equal(boardStatus(task('ready', { plan: { ...plan, waiting: false } })), 'awaitingIntegration')
  assert.equal(boardStatus(task('ready', { plan: { ...plan, waiting: false, integration: true } })), 'ready')
})

test('runtime terminal, paused and queued columns take priority over implementation history', () => {
  for (const status of ['failed', 'pausing', 'paused', 'pending_review', 'queued', 'completed'] as const) {
    assert.ok(boardColumns.includes(status))
    for (const implementationStarted of [true, false, null]) {
      assert.equal(boardColumn({ status, implementationStarted }), status)
    }
  }
  assert.equal(boardColumn({ status: 'running', implementationStarted: false }), 'queued')
  assert.equal(boardColumn({ status: 'running', implementationStarted: null }), 'active')
})
