import type { EditRun } from '@agent-devdesk/contracts/engine/session-edits.js'

// 保存的是用户消息 ID。多段回复只在最后一段后展示一次，系统通知不会抢占关联。
export function editTimeline(messages: readonly { id: string; role: string; anchorUserMessageId?: string | null }[], runs: readonly EditRun[]) {
  let userId: string | undefined
  const anchors = new Map<string, string>()
  for (const message of messages) {
    if (message.role === 'user') {
      userId = message.id
      anchors.set(userId, userId)
    } else if (message.role === 'assistant') {
      const target = message.anchorUserMessageId ?? userId
      if (target && anchors.has(target)) anchors.set(target, message.id)
    }
  }
  const groups = new Map<string, EditRun[]>()
  let latest: EditRun | undefined
  for (const run of runs) {
    const id = anchors.get(run.messageId)
    if (!id) continue
    if (run.messageId === userId && (!latest || run.startedAt >= latest.startedAt)) latest = run
    if (!run.files.length && !run.checks.length && !run.reason &&
      (run.status === 'running' || run.status === 'completed' || run.status === 'proposed')) continue
    const group = groups.get(id)
    if (group) group.push(run)
    else groups.set(id, [run])
  }
  return { groups, latest }
}
