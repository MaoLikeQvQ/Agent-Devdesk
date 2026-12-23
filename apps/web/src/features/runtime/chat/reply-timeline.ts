import type { Message, ReplyActivity } from '@agent-devdesk/contracts/engine/contracts.js'
import type { SessionTrace } from '@agent-devdesk/contracts/engine/trace.js'

type Activity = Omit<ReplyActivity, 'message'>

// The complete event list belongs to the last message in storage. Project
// tools back to their starting positions in the rendered conversation.
export function replyPositions(messages: Message[], active?: ReplyActivity) {
  const saved = new Set(messages.map(message => message.id))
  const before = new Map<string, Activity & { owner: string }>()
  const after = new Map<string, { entries: SessionTrace[]; live: boolean; owner: string }>()
  function place(activity: Activity, owner: string) {
    const first = activity.firstMessageId
    const anchors = new Map<string, string | undefined>()
    const events = activity.events.filter(event => {
      const trace = event.trace
      if (!trace) return true
      if (!anchors.has(trace.id)) anchors.set(trace.id, event.afterMessageId)
      const anchor = anchors.get(trace.id)
      if (!anchor || !saved.has(anchor)) return true
      const group = after.get(anchor) ?? { entries: [], live: activity.status === 'running', owner }
      group.entries.push(trace)
      after.set(anchor, group)
      return false
    })
    before.set(first && saved.has(first) ? first : owner, { ...activity, events, owner })
  }
  for (const message of messages) {
    if (message.replyActivity) place(message.replyActivity, message.id)
  }
  const first = active?.firstMessageId
  if (active?.status === 'running' && first && saved.has(first) &&
    !messages.some(row => row.replyActivity?.id === active.id)) place(active, first)
  return { before, after }
}
