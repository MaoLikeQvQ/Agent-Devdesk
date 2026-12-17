import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEngineApi, elapsedClock, readTaskElapsed } from '../src/engine/index'
import { projectInbox } from '../src/engine/inbox'
import { teamUpdates } from '../src/engine/team'
import { boardColumn, prioritizeTags, taskMatchesSearch } from '../src/engine/board'
import { mergeChatHistory } from '../src/engine/chat-history'

test('read state is local to the project and review attention keeps its version', t => {
  const values = new Map<string, string>()
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value),
  } })
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : Reflect.deleteProperty(globalThis, 'localStorage'))
  assert.ok(projectInbox('a').acknowledge(['m']).saved)
  assert.deepEqual(projectInbox('a').unread(['m', 'n']), ['n'])
  assert.deepEqual(projectInbox('b').unread(['m', 'n']), ['m', 'n'])
  assert.deepEqual(projectInbox('a').destination({ id: 'm', sessionId: 's', reviewAttention: { taskId: 't', revision: 3 } }),
    { kind: 'review', taskId: 't', revision: 3 })
})

test('subscribe replaces the previous stream, advances the durable cursor and deduplicates alerts', async () => {
  let first: AbortSignal | null | undefined
  const request = createEngineApi(async (path, init) => {
    assert.match(path, /^\/api\/v2\/projects\/P-1\/events\?runtimeId=run&after=2$/)
    if (!first) {
      first = init?.signal
      return new Promise((_, reject) => first?.addEventListener('abort', () => reject(first?.reason)))
    }
    const frame = (seq: number, id: string, role = 'main') => 'event: change\r\ndata: ' + JSON.stringify({
      seq, sessionId: 's', role, kind: 'message', data: { sessionName: '测试', message: {
        id, sessionId: 's', role: 'assistant', type: 'completion',
      } },
    }) + '\r\n\r\n'
    return new Response(frame(2, 'old') + frame(3, 'new') + frame(3, 'new') +
      frame(4, 'new') + frame(5, 'worker', 'worker') + 'event: delta\ndata: {"text":"x"}\n\n')
  })
  const project = request.project({ id: 'P-1', runtimeId: 'run', status: 'running' })
  const seen: string[] = []
  const signal = new AbortController().signal
  const cancelled = assert.rejects(project.subscribe(signal, 2, () => {}), { name: 'AbortError' })
  project.enableAlerts({ lastSeq: 2, sessions: [] }, target => seen.push(target.message.id))
  const events: string[] = []
  assert.equal(await project.subscribe(signal, 2, event => events.push(event.type)), 5)
  await cancelled
  assert.ok(first?.aborted)
  assert.deepEqual(events, ['change', 'change', 'change', 'delta'])
  assert.deepEqual(seen, ['new'])
})

test('late responses cannot undo terminal team state or drop persisted replies', () => {
  const team = teamUpdates()
  const member = { id: 'w', status: 'running' }
  const snapshot = { taskId: 't', seq: 2, members: [member] }
  const event = (seq: number, status: string) => ({ taskId: 't', seq, data: { teamMember: { ...member, status } } })
  team.receive(event(4, 'completed'))
  assert.equal(team.merge(snapshot).members[0].status, 'completed')
  team.receive(event(5, 'running'))
  assert.equal(team.merge({ ...snapshot, seq: 6 }).members[0].status, 'completed')
  const first = { id: 'a', createdAt: '1', replyActivity: { total: 1 } }
  const last = { id: 'b', createdAt: '2' }
  assert.deepEqual(mergeChatHistory([first, last], [{ id: 'a', createdAt: '1' }]), [first, last])
})

test('board and elapsed time distinguish queued, pending review and missing records', () => {
  assert.equal(boardColumn({ status: 'running', implementationStarted: false }), 'queued')
  assert.equal(boardColumn({ status: 'pending_review', implementationStarted: true }), 'pending_review')
  assert.ok(taskMatchesSearch({ title: 'test', tags: ['Dev'], id: 't' }, 'dev'))
  assert.deepEqual(prioritizeTags(['X', 'Dev', 'A'], 'dev', 'A'), ['A', 'Dev', 'X'])
  assert.equal(readTaskElapsed(undefined, 0).seconds, null)
  assert.equal(readTaskElapsed({ state: 'recorded', accumulatedMs: 500, runningSince: new Date(0).toISOString() }, 1500).seconds, 2)
  assert.equal(elapsedClock(90061000), '25:01:01')
})

test('live Worker output stays with its task, runtime and execution and ignores stale frames', () => {
  const team = teamUpdates()
  const publish = (seq: number, text: string) => team.activity({
    type: 'worker-output', data: { taskId: 'a', workerId: 'w1', seq, text },
  })
  team.activity({ type: 'active-workers', data: { workers: [{ id: 'w1', name: 'Worker A' }] } })
  publish(5, 'first\nlast\n')
  publish(4, 'late')
  publish(6, '  ')
  assert.equal(team.output('a', 'w1'), 'last')
  assert.equal(team.output('b', 'w1'), undefined)
  assert.equal(teamUpdates().output('a', 'w1'), undefined)
  team.activity({ type: 'active-workers', data: { workers: [{ id: 'w2', name: 'Worker A' }] } })
  assert.equal(team.output('a', 'w1'), undefined)
  assert.equal(team.output('a', 'w2'), undefined)
})

test('team invalidations coalesce, refresh active views and stop on unsubscribe', async () => {
  const team = teamUpdates()
  const updates: number[] = []
  let calls = 0
  const done = Promise.withResolvers<void>()
  const stop = team.watch('t', async () => ({ taskId: 't', seq: ++calls, members: [], unstarted: [] }),
    row => { updates.push(row.seq); if (row.seq === 2) done.resolve() }, done.reject)
  const changed = { taskId: 't', seq: 2, data: { execution: { status: 'completed' } } }
  team.receive(changed)
  team.receive(changed)
  await done.promise
  stop()
  team.receive(changed)
  assert.deepEqual(updates, [1, 2])
})
