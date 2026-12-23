import type { EditRun } from '@agent-devdesk/contracts/engine/session-edits.js'
import type { SessionTrace } from '@agent-devdesk/contracts/engine/trace.js'

export type TimelineMessage = {
  id: string
  role: string
  anchorUserMessageId?: string | null
  activity?: { trace?: SessionTrace[] }
  replyActivity?: { events: { trace?: SessionTrace }[] } | null
}

// 保存的是用户消息 ID。多段回复只在最后一段后展示一次，系统通知不会抢占关联。
export function editTimeline(messages: readonly TimelineMessage[], runs: readonly EditRun[]) {
  let userId: string | undefined
  const anchors = new Map<string, string>()
  const displayed = new Set<string>()
  const lastOperation = new Map<string, string>()
  for (const message of messages) {
    if (message.role === 'user') {
      userId = message.id
      anchors.set(userId, userId)
    } else if (message.role === 'assistant') {
      const target = message.anchorUserMessageId ?? userId
      if (target && anchors.has(target)) anchors.set(target, message.id)
      const record = (trace: SessionTrace) => {
        displayed.add(trace.id)
        if (target && trace.kind === 'tool' && ['run_check', 'edit', 'write'].includes(trace.name))
          lastOperation.set(target, trace.name)
      }
      for (const trace of message.activity?.trace ?? []) record(trace)
      for (const event of message.replyActivity?.events ?? []) if (event.trace) record(event.trace)
    }
  }
  const groups = new Map<string, EditRun[]>()
  let latest: EditRun | undefined
  for (const run of runs) {
    const id = anchors.get(run.messageId)
    if (!id) continue
    if (run.messageId === userId && (!latest || run.startedAt >= latest.startedAt)) latest = run
    const hasDetails = !!run.files.length || !!run.reason || !!run.workers?.length || !!run.verification
    if (!hasDetails && !run.checks.length &&
      (run.status === 'running' || run.status === 'completed' || run.status === 'proposed')) continue
    // Older receipts may outlive the recent trace window. Keep them as a
    // fallback, without repeating commands already shown alongside the text.
    const checks = run.checks.filter(check => !check.traceId || (run.status !== 'running' && !displayed.has(check.traceId)))
    // A stopped or timed-out command may have a visible trace but no exit receipt.
    if ((run.checks.length || lastOperation.get(run.messageId) === 'run_check') &&
        !checks.length && !hasDetails) continue
    const group = groups.get(id) ?? []
    group.push(checks.length === run.checks.length ? run : { ...run, checks })
    groups.set(id, group)
  }
  const checkOnly = !!latest && !latest.files.length && !latest.workers?.length &&
    (lastOperation.get(latest.messageId) === 'run_check' || (!lastOperation.has(latest.messageId) && latest.checks.length > 0))
  return { groups, latest, checkOnly }
}
