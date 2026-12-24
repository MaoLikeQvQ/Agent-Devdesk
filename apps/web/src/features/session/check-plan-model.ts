import type { CheckPlan, CheckState, CheckStep } from '@agent-devdesk/contracts/engine/check-plans.js'
import { checkCopy as t } from './check-plans-zh-CN'

export function checkPlanKey(sessionId: string, projectId?: string, runtimeId?: string) {
  return ['check-plans', runtimeId ? 'engine' : 'workspace', projectId, runtimeId, sessionId] as const
}

// A control returns the entire session. A newer poll may already have advanced
// another plan, so even a successful POST must compare versions per plan.
export function currentPlans(previous: CheckPlan[] | undefined, incoming: CheckPlan[], source: 'poll' | 'control') {
  if (!previous) return incoming
  const existing = new Map(previous.map(plan => [plan.id, plan]))
  // Only a fresh read can remove records. A late control may predate a newly
  // accepted plan. Progress checkpoints can advance between control versions.
  const latest = source === 'control' ? new Map(existing) : new Map<string, CheckPlan>()
  for (const plan of incoming) {
    const old = existing.get(plan.id)
    if (old && (old.version > plan.version || (old.version === plan.version && source === 'control'))) latest.set(plan.id, old)
    else latest.set(plan.id, plan)
  }
  const next = Array.from(latest.values())
  return next.length === previous.length && next.every((plan, i) => plan === previous[i]) ? previous : next
}

export function checkTimeline(plans: readonly CheckPlan[]) {
  const groups = new Map<string, CheckPlan[]>()
  const attempts = new Set<string>()
  for (const plan of plans) {
    const group = groups.get(plan.messageId) ?? []
    group.push(plan)
    groups.set(plan.messageId, group)
    for (const step of plan.steps) for (const attempt of step.attempts) attempts.add(attempt.id)
  }
  return { groups, attempts }
}

export function checkSummary(plan: CheckPlan) {
  const { intent, steps, report } = plan
  const running = steps.find(step => step.state === 'running' || step.state === 'starting')
  const unknown = steps.find(step => step.state === 'unconfirmed')
  const approval = steps.find(step => step.state === 'approval')
  const active = running ?? unknown ?? (intent === 'active' ? approval ?? steps.find(step => step.state === 'waiting') : undefined)
  const counts = (Object.keys(report.counts) as CheckState[]).filter(key => report.counts[key])
    .map(key => t.state[key] + ' ' + report.counts[key]).join(' · ')
  const closed = intent === 'stopped' || intent === 'denied' || report.passed
  return {
    active, counts,
    pause: !closed && intent === 'active' && !!active && !unknown,
    resume: !closed && (intent === 'paused' || !!unknown || (!running && !approval && !!plan.reason)),
    stop: !closed,
  }
}

export function retryReason(plan: CheckPlan, step: CheckStep) {
  if (plan.intent === 'paused') return t.reason.paused
  if (plan.reason === 'workspace' || plan.reason === 'permission') return t.reason[plan.reason]
  if (plan.steps.some(item => item.state === 'unconfirmed')) return t.reason.identity
  if (plan.steps.some(item => item.state === 'running' || item.state === 'starting')) return t.reason.busy
  if (step.dependsOn.some(key => {
    const parent = plan.steps.find(item => item.key === key)
    return parent?.state !== 'success' || parent.attempts.at(-1)?.validity !== 'valid'
  })) return t.reason.dependency
  if (!step.retryable) return (step.reason && t.reason[step.reason]) || t.retryBlocked
}

export function stepReason(plan: CheckPlan, step: CheckStep) {
  if (step.reason) return t.reason[step.reason]
  if (step.state !== 'waiting' && step.state !== 'notRun' && step.state !== 'skipped') return
  if (plan.reason) return t.reason[plan.reason]
  if (plan.intent !== 'active') return t.reason[plan.intent]
  if (step.dependsOn.some(key => plan.steps.find(item => item.key === key)?.state !== 'success')) return t.reason.dependency
  if (step.state !== 'waiting') return t.noReason
}
