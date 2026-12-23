import assert from 'node:assert/strict'
import test from 'node:test'
import { firstSnapshotMs, serviceStartupMs, withinStartupBudget, WorkbenchStartupError } from '../src/shared/api/startup-connection'

for (const [phase, budget] of [['connection', serviceStartupMs], ['snapshot', firstSnapshotMs]] as const) {
  test(`${phase} stops at its budget even if the operation ignores cancellation`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const timeout = new WorkbenchStartupError(phase, 'timeout')
    const attempt = new AbortController()
    let signal!: AbortSignal
    const started = withinStartupBudget(attempt.signal, budget, timeout, current => {
      signal = current
      return new Promise(() => {})
    })
    const stopped = assert.rejects(started, error => error === timeout)
    await Promise.resolve()
    t.mock.timers.tick(budget - 1)
    assert.equal(signal.aborted, false)
    t.mock.timers.tick(1)
    await stopped
    assert.equal(signal.reason, timeout)
    assert.equal(attempt.signal.aborted, false)
  })
}

test('a timed-out response cannot replace the result of a new attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timeout = new WorkbenchStartupError('snapshot', 'body timeout')
  const attempt = new AbortController()
  let finishOld!: (value: string) => void
  const old = withinStartupBudget(attempt.signal, firstSnapshotMs, timeout,
    () => new Promise<string>(resolve => { finishOld = resolve }))
  const stopped = assert.rejects(old, error => error === timeout)
  await Promise.resolve()
  t.mock.timers.tick(firstSnapshotMs)
  await stopped
  const next = withinStartupBudget(new AbortController().signal, firstSnapshotMs, timeout, async () => 'current')
  finishOld('obsolete')
  assert.equal(await next, 'current')
  await assert.rejects(old, error => error === timeout)
})

test('query cancellation aborts the transport and keeps the cancellation reason', async () => {
  const attempt = new AbortController()
  let signal!: AbortSignal
  const result = withinStartupBudget(attempt.signal, firstSnapshotMs, new WorkbenchStartupError('snapshot', 'timeout'), current => {
    signal = current
    return new Promise(() => {})
  })
  const stopped = assert.rejects(result, { name: 'AbortError' })
  await Promise.resolve()
  attempt.abort()
  await stopped
  assert.equal(signal.reason, attempt.signal.reason)
})

test('an already cancelled attempt does not start a request', async () => {
  await assert.rejects(withinStartupBudget(AbortSignal.abort(), firstSnapshotMs,
    new WorkbenchStartupError('snapshot', 'timeout'), async () => assert.fail('request started')), { name: 'AbortError' })
})
