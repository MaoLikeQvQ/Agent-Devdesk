import type { MainDetail, MainLive } from '@agent-devdesk/contracts'
import { updateMainTrace } from '@agent-devdesk/contracts/engine/trace.js'

// 等待合并期间轮询可能已写入新快照。按最新正文的偏移逐条校验，重试截断也按原顺序处理。
export function applyMainDeltas(current: MainDetail | undefined, events: MainLive[]) {
  const activity = current?.activity
  if (!current || !activity) return current
  let stream = activity.stream ?? ''
  let trace = activity.trace
  for (const event of events) {
    if (event.sessionId !== current.session.id || event.startedAt !== activity.startedAt || event.offset !== stream.length) continue
    if (event.truncateTo !== undefined) stream = stream.slice(0, event.truncateTo)
    if (event.trace) trace = updateMainTrace(trace, event.trace)
    stream += event.delta ?? ''
  }
  if (stream === (activity.stream ?? '') && trace === activity.trace) return current
  return { ...current, activity: { ...activity, stream, trace } }
}
