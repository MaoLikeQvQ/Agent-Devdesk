import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Execution, Task, TaskEvent } from '@agent-devdesk/contracts/engine/contracts.js'
import { completedHistory } from '../src/features/runtime/board/history'
import { filterEvents, memberId, publicRecords } from '../src/features/runtime/task/records'

test('completed history uses delivery time only; filtering reveals older results without modifying the source', () => {
  const tasks = Array.from({ length: 7 }, (_, i) => ({
    id: 't' + i, result: { deliveredAt: !i ? 'bad' : '2026-01-0' + i }, updatedAt: '2026-01-0' + (7 - i),
  } as Task))
  const group = completedHistory(tasks, false, false)
  assert.equal(group.older, 2)
  assert.deepEqual(group.visible.map(task => task.id), ['t6', 't5', 't4', 't3', 't2'])
  assert.equal(completedHistory(tasks, true, false).visible.at(-1)?.id, 't0')
  assert.equal(completedHistory(tasks, false, true).visible.length, 7)
  assert.equal(tasks[0].id, 't0')
})

test('public log isolates repeated tool calls by execution, folds streamed output and excludes hidden events', () => {
  const runs = ['a', 'b'].map(id => ({ id, role: 'worker', name: '同名成员' } as Execution))
  const row = (seq: number, actorId: string | null, data: TaskEvent['data']) =>
    ({ seq, actorId, taskId: 't', data: { activityId: 'call', toolName: 'bash', ...data } } as TaskEvent)
  const events = [
    row(1, 'a', { phase: 'start' }), row(2, 'a', { phase: 'update', output: 'a' }),
    row(3, 'b', { phase: 'start' }), row(4, 'b', { phase: 'end', output: 'other' }),
    row(5, 'a', { phase: 'update', output: 'b' }), row(6, 'a', { phase: 'end', output: 'ab', streamed: true }),
    row(7, 'a', { phase: 'update', hideFromLog: true, output: 'hidden' }), row(8, null, {}),
  ]
  const member = memberId(runs[0])
  const records = publicRecords(filterEvents(events, runs, member, ''))
  assert.deepEqual(records.map(record => record.output), ['ab', 'other'])
  assert.equal(filterEvents(events, runs, member, 'b').length, 2)
  assert.deepEqual(filterEvents(events, runs, 'runtime', '').map(event => event.seq), [8])
  assert.ok(publicRecords([events[3]])[0].incomplete)
})
