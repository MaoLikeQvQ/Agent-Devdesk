import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Task, Check } from '@agent-devdesk/contracts'
import type { Task as EngineTask, TaskMonitorView, DeliveryDetail, DeliveryVersion } from '@agent-devdesk/contracts/engine/contracts.js'
import { approvalCheck, goalCriteria, reviewRows } from '../src/features/task-detail/review-model'
import { currentVersion, versionChecks } from '../src/features/runtime/task/review-model'

const task = { id: 'a', candidateSha: 'sha', verificationId: 'batch', revision: 3, goalVersion: 2,
  deliveryPolicy: { approval: 'human', evidenceRequired: true }, verification: 'web' } as Task
const receipt: Check = { taskId: 'a', id: '1', sha: 'sha', verificationId: 'batch', revision: 3,
  kind: 'test', name: '', output: '', success: true }

test('only the appended checklist is displayed, including multiline entries', () => {
  assert.deepEqual(goalCriteria('目标\n\n验收条件\n- 旧\r\n\r\n验收条件\r\n- 新\r\n补充\r\n- 可见'), ['新\n补充', '可见'])
  assert.deepEqual(goalCriteria('目标\n\n验收条件\n待讨论'), [])
})

test('the latest matching check wins, regardless of unrelated successes or completed todos', () => {
  const checks = [receipt, { ...receipt, success: false }, ...[{ taskId: 'other' }, { sha: 'old' },
    { verificationId: 'old' }, { revision: 1 }].map(patch => ({ ...receipt, ...patch }))]
  const rows = reviewRows({ ...task, progress: { complete: 2, remaining: 0, total: 2 } }, checks)
  assert.deepEqual(rows.map(row => row.check?.success), [false, undefined, undefined])
  assert.deepEqual(reviewRows({ ...task, verification: 'non_application' }, []).map(row => row.kind), ['test', 'review'])
  assert.equal(reviewRows({ ...task, verificationId: undefined }, [receipt])[0].check, undefined)
})

test('a mismatched report never falls back to an earlier passing report', () => {
  const report = { ...receipt, kind: 'review', delivery: { taskId: 'a', candidateSha: 'sha', verificationId: 'batch',
    revision: 3, goalVersion: 2, summary: 'ok' } } as Check
  for (const patch of [{ goalVersion: 3 }, { revision: 1 }, { candidateSha: 'old' }, { verificationId: 'old' }, { taskId: 'b' }]) {
    assert.equal(reviewRows(task, [report, { ...report, delivery: { ...report.delivery!, ...patch } }])[2].check, undefined)
  }
  assert.equal(reviewRows(task, [report])[2].check?.delivery?.summary, 'ok')
})

test('approved checks are not independent post-merge checks, even on the same SHA', () => {
  const merged: Task = { ...task, mergeSha: 'sha', mergeApproval: { source: 'workbench', at: '',
    candidateSha: 'sha', verificationId: 'batch', goalVersion: 2, revision: 3 } }
  assert.equal(approvalCheck(merged, receipt), true)
  assert.equal(approvalCheck({ ...merged, goalVersion: 3 }, receipt), false)
  assert.equal(reviewRows(merged, [receipt])[0].check, undefined)
  const recheck = { ...receipt, verificationId: 'new' }
  assert.equal(reviewRows({ ...merged, verificationId: 'new' }, [receipt, recheck])[0].check, recheck)
})

const version = { taskId: 'a', revision: 4, goalRevision: 2, phase: 'pending_review', application: null,
  verification: 'web', candidateSha: 'sha' } as DeliveryVersion
const detail = { current: true, version, review: null }
const engineTask = { id: 'a', deliverySummary: version, goalRevision: 2 } as EngineTask

test('Git review is current only while task, version list and detail agree', () => {
  assert.ok(currentVersion(engineTask, 4, 4, detail))
  for (const patch of [{ id: 'b' }, { goalRevision: 1 }, { deliverySummary: null },
    { deliverySummary: { ...version, revision: 5 } }, { deliverySummary: { ...version, phase: 'invalidated' as const } }]) {
    assert.equal(currentVersion({ ...engineTask, ...patch }, 4, 4, detail), false)
  }
  assert.equal(currentVersion(engineTask, 4, null, detail), false)
  assert.equal(currentVersion(engineTask, 3, 4, detail), false)
  assert.equal(currentVersion(engineTask, 4, 4, { ...detail, current: false }), false)
  const invalid: DeliveryDetail = { ...detail, version: { ...version, invalidation: { reason: 'changed', at: '' } } }
  assert.equal(currentVersion(engineTask, 4, 4, invalid), false)
})

function monitor(v = version) {
  const check = { taskId: 'a', kind: 'test', goalRevision: 2, deliveryRevision: 4, phase: 'candidate', codeSha: 'sha' }
  return { taskId: 'a', delivery: { goalRevision: 2, candidate: { revision: 4, sha: 'sha', phase: v.phase,
    application: v.application, synchronization: v.synchronization,
    latestChecks: { candidate: { test: 'failure' }, integrated: { test: 'merged' } } }, checks: [
      { ...check, id: 'failure', exitCode: 1 }, { ...check, id: 'other', exitCode: 0 },
      { ...check, id: 'merged', phase: 'integrated', codeSha: 'merged-sha', exitCode: 0 },
    ] } } as unknown as TaskMonitorView
}

test('Git checks use only server-selected IDs and never treat missing data as success', () => {
  assert.deepEqual(versionChecks(version, monitor())?.map(row => row.check?.exitCode), [1, undefined])
  for (const patch of [{ taskId: 'b' }, { phase: 'source' }, { codeSha: 'other' }, { deliveryRevision: 3 }, { goalRevision: 1 }]) {
    const view = monitor()
    Object.assign(view.delivery.checks[0], patch)
    assert.equal(versionChecks(version, view)?.[0].check, undefined)
  }
  const view = monitor()
  view.delivery.candidate = null
  assert.equal(versionChecks(version, view), undefined)
  assert.equal(versionChecks(version), undefined)
})

test('Git post-merge verification requires synchronization and the applied SHA', () => {
  const v: DeliveryVersion = { ...version, phase: 'verifying', application: { status: 'applied', mergeSha: 'merged-sha', appliedAt: null }, synchronization: null }
  assert.equal(versionChecks(v, monitor(v)), undefined)
  v.synchronization = { syncedAt: 'now' }
  assert.equal(versionChecks(v, monitor(v))?.[0].check?.id, 'merged')
  assert.equal(versionChecks(v, monitor()), undefined)
})
