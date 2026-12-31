import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Event, Run } from '../src/shared/api/types'
import { executionTiming } from '../src/features/task-detail/execution-timing'

const at = (ms: number) => new Date(ms).toISOString()
const lead = { id: 'lead', taskId: 'one', role: 'taskLead', status: 'completed', revision: 1, startedAt: at(1000), endedAt: at(11000) } as Run
function worker(id: string, from: number, to: number): Run {
  return { ...lead, id, role: 'worker', workerId: id, startedAt: at(from), endedAt: at(to) }
}
function event(kind: string, ms: number, tool?: string, id?: string, runId = lead.id): Event {
  return { kind, taskId: lead.taskId, text: '', seq: ms, createdAt: at(ms), data: { runId, detail: { tool, id } } }
}

test('task timing merges parallel intervals and isolates the latest lead and revision', () => {
  const runs = [lead, worker('old', 0, 500), worker('a', 2000, 6000), worker('b', 4000, 7000),
    { ...worker('stale', 1000, 11000), revision: 0 }]
  const events = [event('agent.started', 1000), event('agent.tool_started', 1500, 'wait_workers', 'x'),
    event('agent.tool_completed', 7000, 'wait_workers', 'x'), event('agent.tool_started', 7000, 'run_check', 'a'),
    event('agent.tool_started', 8000, 'browser_check', 'b'), event('agent.tool_completed', 9500, 'run_check', 'a'),
    event('agent.tool_completed', 10000, 'browser_check', 'b'), event('agent.tool_started', 3000, 'run_check', 'c', 'old')]
  const timing = executionTiming(lead, { runs, events }, 30000)!
  assert.equal(timing.elapsed, 10000)
  assert.equal(timing.wait, 5500)
  assert.equal(timing.worker, 5000)
  assert.equal(timing.workers.length, 2)
  assert.equal(timing.check, 3000)
  assert.equal(timing.partial, false)
})

test('only live runs extend open calls, incomplete logs and missing endpoints remain explicit', () => {
  const events = [event('agent.tool_started', 4000, 'run_targeted_check', 'c')]
  const live = { ...lead, status: 'running', endedAt: undefined } as Run
  assert.equal(executionTiming(live, { runs: [], events }, 5200)?.check, 1200)
  const timing = executionTiming(lead, { runs: [], events }, 12000)!
  assert.equal(timing.check, undefined)
  assert.equal(timing.wait, undefined)
  assert.equal(timing.partial, true)
  assert.equal(executionTiming({ ...lead, endedAt: undefined }, { runs: [], events }, 15000), undefined)
  events.push({ ...event('agent.tool_completed', 10000), data: { runId: lead.id, detail: { tool: 'run_delivery' }, trace: { elapsedMs: 2000 } } })
  assert.equal(executionTiming(lead, { runs: [], events }, 12000)?.check, 2000)
})
