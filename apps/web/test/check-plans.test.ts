import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CheckAttempt, CheckControl, CheckPlan, CheckStep } from '@agent-devdesk/contracts/engine/check-plans.js'
import type { EditRun } from '@agent-devdesk/contracts/engine/session-edits.js'
import { createEngineApi } from '../src/engine/index'
import { checkPlanKey, checkSummary, checkTimeline, currentPlans, foregroundPlan, planNotice, retryReason, stepReason } from '../src/features/session/check-plan-model'
import { attemptTime, checkCopy as t } from '../src/features/session/check-plans-zh-CN'
import { editTimeline } from '../src/features/session/edit-timeline'

const attempt: CheckAttempt = {
  id: 't1', state: 'failed', sequence: 1, validity: 'valid', startedAt: 1000, lastProgressAt: 4000,
  endedAt: 6000, timeoutMs: 30_000, exitCode: 1,
}
const failed: CheckStep = { key: 'B', kind: 'test', dependsOn: [], state: 'failed', retryable: true, attempts: [attempt] }
const blocked: CheckStep = { key: 'C', kind: 'build', dependsOn: ['B'], state: 'notRun', retryable: false, reason: 'dependency', attempts: [] }
const plan: CheckPlan = {
  id: 'p1', messageId: 'u', version: 3, intent: 'active', steps: [failed, blocked], createdAt: 500,
  report: { completed: 1, total: 2, passed: false, counts: { failed: 1, notRun: 1 } },
}

test('both Main clients read private snapshots and post only explicit versioned controls to the same owner', async () => {
  const calls: { path: string; init: RequestInit }[] = []
  const api = createEngineApi(async (path, init = {}) => {
    calls.push({ path, init })
    return Response.json([plan])
  })
  const runtime = api.project({ id: 'p/a', status: 'running', runtimeId: 'r/a' })
  const { signal } = new AbortController()
  for (const [i, client] of [api.workspaceEdits('s/a'), runtime.session('s/a').edits].entries()) {
    const path = (i ? '/api/v2/projects/p%2Fa' : '/api') + '/sessions/s%2Fa/edits/plans' + (i ? '?runtimeId=r%2Fa' : '')
    assert.deepEqual(await client.plans(signal), [plan])
    assert.deepEqual(calls.shift(), { path, init: { signal, cache: 'no-store', redirect: 'error' } })
    for (const action of ['pause', 'resume', 'stop', 'approve', 'deny', 'retry'] as const) {
      const body: CheckControl = { action, planId: plan.id, version: plan.version, operationId: `op-${action}` }
      if (['approve', 'deny', 'retry'].includes(action)) body.step = 'B'
      assert.deepEqual(await client.control(body), [plan])
      const call = calls.shift()!
      assert.equal(call.path, path)
      assert.equal(call.init.method, 'POST')
      assert.equal(call.init.cache, 'no-store')
      assert.equal(call.init.redirect, 'error')
      assert.deepEqual(JSON.parse(String(call.init.body)), body)
    }
    assert.equal(calls.length, 0)
  }
})

test('a late control or poll cannot replace newer results, other plans, or another runtime', () => {
  const keys = [checkPlanKey('s', 'p'), checkPlanKey('s', 'p', 'r'), checkPlanKey('s', 'p', 'r2'),
    checkPlanKey('s2', 'p', 'r'), checkPlanKey('s', 'p2', 'r')]
  assert.equal(new Set(keys.map(key => JSON.stringify(key))).size, keys.length)
  const other = { ...plan, id: 'other' }
  const current = [plan, other]
  const late = { ...plan, version: 2, steps: [] }
  assert.equal(currentPlans(current, [late], 'control'), current)
  assert.deepEqual(currentPlans(current, [late], 'poll'), [plan])
  assert.deepEqual(currentPlans(current, [], 'poll'), [])
  const advanced = { ...other, version: 4, intent: 'paused' as const }
  assert.deepEqual(currentPlans(current, [late, advanced], 'control'), [plan, advanced])
})

test('plan stays with its request; the edit footer loses only linked attempts, preserving old checks and history', () => {
  const retried: CheckStep = { ...failed, state: 'success', retryable: false,
    attempts: [attempt, { ...attempt, id: 't2', sequence: 2, state: 'success', exitCode: 0 }] }
  const updated: CheckPlan = { ...plan, steps: [retried, { ...blocked, state: 'waiting', reason: undefined }],
    report: { ...plan.report, counts: { success: 1, waiting: 1 } } }
  const { groups, attempts } = checkTimeline([updated])
  assert.deepEqual(groups.get('u'), [updated])
  assert.deepEqual([...attempts], ['t1', 't2'])
  assert.equal(checkSummary(updated).counts, '成功 1 · 等待执行 1')
  assert.equal(t.tests(updated.report.tests), '测试数：未知')
  assert.equal(t.tests(0), '测试数：0')
  const messages = [{ id: 'u', role: 'user' }, { id: 'reply', role: 'assistant' }]
  const run: EditRun = { id: 'edit', messageId: 'u', status: 'completed', files: [], startedAt: '1',
    checks: ['t1', 'old', 't2'].map(traceId => ({ traceId, command: 'pnpm test', success: true, exitCode: 0 })) }
  assert.deepEqual(editTimeline(messages, [run], attempts).groups.get('reply')?.[0].checks, [run.checks[1]])
  assert.deepEqual(editTimeline(messages, [run], checkTimeline([]).attempts).groups.get('reply')?.[0].checks, run.checks)
})

test('approval can pause without starting a clock; resume and retry respect persistent intent and evidence', () => {
  const approval: CheckStep = { ...failed, state: 'approval', retryable: false, attempts: [] }
  const waiting = { ...plan, steps: [approval, blocked] }
  assert.equal(checkSummary(waiting).active, approval)
  assert.equal(checkSummary(waiting).pause, true)
  assert.equal(checkSummary(waiting).resume, false)
  const paused = { ...waiting, intent: 'paused' as const }
  assert.equal(checkSummary(paused).pause, false)
  assert.equal(checkSummary(paused).resume, true)
  assert.equal(retryReason(paused, failed), t.reason.paused)
  for (const intent of ['denied', 'stopped'] as const) {
    const stopped = { ...waiting, intent }
    assert.equal(checkSummary(stopped).resume, false)
    assert.equal(checkSummary(stopped).pause, false)
    assert.equal(checkSummary(stopped).stop, false)
    assert.equal(stepReason(stopped, { ...blocked, reason: undefined }), t.reason[intent])
  }
  assert.equal(retryReason(plan, failed), undefined)
  assert.equal(retryReason(plan, { ...failed, retryable: false }), t.retryBlocked)
  assert.equal(retryReason(plan, blocked), t.reason.dependency)
  assert.equal(stepReason(plan, blocked), t.reason.dependency)
  const stale: CheckStep = { ...failed, state: 'success', attempts: [{ ...attempt, state: 'success', validity: 'stale' }] }
  assert.equal(retryReason({ ...plan, steps: [stale, blocked] }, { ...blocked, retryable: true }), t.reason.dependency)
  const unknown: CheckStep = { ...failed, state: 'unconfirmed' }
  assert.equal(retryReason({ ...plan, steps: [unknown] }, unknown), t.reason.identity)
})

test('silent command time advances only when running, then freezes at receipt or last provable progress', () => {
  const running: CheckAttempt = { ...attempt, state: 'running', endedAt: undefined, exitCode: undefined }
  assert.equal(attemptTime(running, 9000), '已用 8 秒 · 上限 30 秒')
  assert.equal(attemptTime(running, 10_000), '已用 9 秒 · 上限 30 秒')
  assert.equal(attemptTime(running), '截至最近进度已用 3 秒 · 上限 30 秒')
  assert.equal(attemptTime({ ...running, state: 'unconfirmed' }, 90_000), attemptTime(running))
  assert.equal(attemptTime(attempt, 90_000), '已用 5 秒 · 上限 30 秒')
  assert.match(attemptTime({ ...running, state: 'interrupted' }, 90_000), /已用 未知/)
  assert.match(attemptTime({ ...running, startedAt: undefined }, 90_000), /已用 未知/)
  assert.equal(t.exit(undefined), '退出码：未知')
  assert.equal(t.exit(0), '退出码：0')
})

test('foreground notices keep live work reachable without resurfacing obsolete failures', () => {
  const completed = { ...plan, id: 'later', createdAt: 600, report: { ...plan.report, passed: true } }
  assert.equal(foregroundPlan([]), undefined)
  assert.equal(foregroundPlan([plan]), plan)
  assert.equal(planNotice(plan), '测试需重试')
  assert.equal(foregroundPlan([completed, plan]), undefined)
  for (const intent of ['stopped', 'denied'] as const) {
    assert.equal(foregroundPlan([plan, { ...completed, intent, report: plan.report }]), undefined)
  }
  for (const state of ['running', 'starting', 'approval'] as const) {
    const live = { ...plan, steps: [{ ...failed, state, retryable: false }] }
    assert.equal(foregroundPlan([live, completed]), live)
    assert.equal(planNotice(live), `测试 · ${t.state[state]}`)
  }
  const paused = { ...plan, intent: 'paused' as const }
  assert.equal(foregroundPlan([paused]), paused)
  assert.equal(planNotice(paused), t.intent.paused)
  assert.equal(planNotice({ ...plan, reason: 'permission' }), t.reason.permission)
  assert.equal(planNotice({ ...plan, steps: [{ ...failed, state: 'unconfirmed' }] }), '测试 · 待核对')
})

test('pause waits for the current dispatch or approval version, stop stays available', () => {
  for (const state of ['waiting', 'starting', 'running', 'approval'] as const) {
    const summary = checkSummary({ ...plan, steps: [{ ...failed, state, attempts: [] }, blocked] })
    assert.equal(summary.pause, state === 'running' || state === 'approval')
    assert.equal(summary.stop, true)
  }
})
