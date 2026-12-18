import assert from 'node:assert/strict'
import { test } from 'node:test'
import { traceGroups } from '../src/features/session/trace-groups'

test('group by start order, separate compactions and stop unfinished calls after a reply ends', () => {
  const first = { id: 'a', kind: 'tool', name: 'bash', status: 'running' } as const
  const second = { ...first, id: 'b' }
  const compress = { kind: 'compaction', id: 'c', reason: 'threshold', status: 'running' } as const
  const third = { ...first, id: 'd' }
  const entries = [first, second, { ...second, status: 'failed' as const }, { ...first, status: 'completed' as const }, compress, third]
  assert.deepEqual(traceGroups(entries, false), [
    { kind: 'tools', id: 'a', items: [{ ...first, status: 'completed' }, { ...second, status: 'failed' }] },
    { ...compress, status: 'cancelled' },
    { kind: 'tools', id: 'd', items: [{ ...third, status: 'cancelled' }] },
  ])
  assert.deepEqual(traceGroups(entries, true)[1], compress)
})
