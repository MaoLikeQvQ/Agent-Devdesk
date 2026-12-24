import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Event, Run, Task } from '../src/shared/api/types'
import { boardStatus, taskGroup, taskIssue } from '../src/features/task-board/task-sections'
import { checkOutput, failedEvent, keyEvent, latestFailures } from '../src/features/task-detail/execution-model'

const task: Task = { id: 'task', projectId: 'project', title: '预览', workspaceMode: 'shared',
  status: 'failed', goal: '检查', revision: 2, createdAt: '', updatedAt: '' }
const runs = [{ id: 'current', role: 'taskLead', revision: 2 }] as Run[]
function event(kind: string, data: unknown): Event {
  return { kind, data, role: 'taskLead', seq: 1, taskId: task.id, text: '退出', createdAt: '' }
}

test('shared verification blocks and retries keep the pending answer and terminal status authoritative', () => {
  const failed: Task = { ...task, recoveryState: 'blocked' }
  assert.equal(boardStatus(failed), 'verificationBlocked')
  assert.equal(taskGroup(failed), 'blocked')
  assert.equal(boardStatus(failed, true), 'awaitingAnswer')
  assert.equal(boardStatus({ ...failed, status: 'delivered' }), 'delivered')
  const retrying: Task = { ...task, recoveryState: 'retrying', status: 'verifying' }
  assert.equal(boardStatus(retrying), 'retrying')
  assert.equal(boardStatus(retrying, true), 'awaitingAnswer')
  assert.equal(boardStatus({ ...retrying, status: 'interrupted' }), 'interrupted')
  assert.equal(boardStatus({ ...failed, workspaceMode: 'isolated' }), 'failed')
  assert.equal(boardStatus(task), 'failed')
  const legacy = { ...task, error: '仍有 3 个 OpenSpec 待办。用 read_scope 查看 checklist' }
  assert.equal(boardStatus(legacy), 'verificationBlocked')
  assert.equal(taskIssue(legacy), '还有 3 项清单未核实')
  assert.equal(taskIssue(legacy, true), undefined)
})

test('check history isolates each run, supersedes resolved errors and avoids counting tool duplicates', () => {
  const old = event('delivery.source_check', { success: false })
  const tool = event('agent.tool_completed', { runId: 'current', detail: { tool: 'run_check', success: false }, trace: { elapsedMs: 300000 } })
  const events = [old, event('agent.started', { runId: 'current' }), tool, tool]
  const detail = { task, runs, events }
  const [failure] = latestFailures(detail)
  assert.equal(failure.seconds, 300)
  assert.equal(failure.attempts, 2)
  events.push(event('delivery.source_check', { success: false, output: 'Error\nauthorization: Bearer key\npassword=abcd' }))
  const [actual] = latestFailures(detail)
  assert.equal(actual.attempts, 1)
  assert.equal(checkOutput(actual.event), 'Error\nauthorization: ***\npassword=***')
  events.push(event('delivery.source_check', { success: true }))
  assert.deepEqual(latestFailures(detail), [])
  assert.equal(keyEvent(event('agent.output_delta', {})), false)
  assert.ok(keyEvent(tool))
  assert.ok(failedEvent(old))
  assert.deepEqual(latestFailures({ ...detail, task: { ...task, revision: 3 } }), [])
})
