import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ComputeSettings, ComputeState } from '@agent-devdesk/contracts'
import { savedSettings, toggleItem, updateAccess, validate } from '../src/features/compute/model'

const settings: ComputeSettings = {
  name: 'Device', share: false, consume: false, sharedIds: [], maxConcurrency: 2, reservePercent: 20,
  dailyRequests: 0, pauseWhenBusy: true, strategy: 'local', manualResource: null,
  fallbackOnLimit: true, fallbackOnFailure: true, allowModelChange: false, fallbackModels: [], projects: [],
}

test('only the selected project changes access and an empty selection never grants all', () => {
  const a = updateAccess([], 'a', ['desktop'])
  const b = updateAccess(a, 'b', 'all')
  const restricted = updateAccess(b, 'b', [])
  assert.deepEqual(restricted, [...a, { projectId: 'b', peers: [] }])
  assert.deepEqual(updateAccess(restricted, 'b', null), a)
  assert.deepEqual(toggleItem(['desktop'], 'desktop'), [])
  assert.equal(b[1].peers, 'all')
})

test('a changed model connection must be selected again before sharing', () => {
  const draft = { ...settings, share: true, sharedIds: ['old', 'stable'] }
  const local = [{ id: 'new' }, { id: 'stable' }] as ComputeState['local']
  assert.deepEqual(savedSettings(draft, local).sharedIds, ['stable'])
  assert.deepEqual(draft.sharedIds, ['old', 'stable'])
})

test('manual routes need a destination only if enabled, limits cannot be cleared or negative', () => {
  const draft = { ...settings, strategy: 'manual' as const }
  assert.equal(validate(draft), undefined)
  assert.ok(validate({ ...draft, consume: true }))
  assert.ok(validate({ ...settings, dailyRequests: Number.NaN }))
  assert.ok(validate({ ...settings, reservePercent: -1 }))
  assert.ok(validate({ ...settings, maxConcurrency: 33 }))
})
