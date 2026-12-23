import type { ReplyActivity } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineEvent } from '../../../engine'

export type LiveReplyState = { id: string; text: string; activity?: ReplyActivity; writing?: boolean }

// 每个增量都按到达顺序处理。重连快照覆盖旧正文，同一帧只提交最后的显示状态。
export function replyBuffer(sessionId: string, render: (reply: LiveReplyState) => void,
  frames: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'> = window) {
  let reply: LiveReplyState = { id: '', text: '' }
  let frame: number | undefined
  const retired = new Set<string>()
  return {
    receive(event: EngineEvent) {
      if (event.type !== 'delta' && event.type !== 'reply_activity') return
      if (event.data.sessionId !== sessionId) return
      if (event.type === 'reply_activity') {
        // Reply activity snapshots append events. A delayed start must not
        // replace a later tool result or resurrect an already settled turn.
        const previous = reply.activity
        if (retired.has(event.data.id) && (previous?.id !== event.data.id || event.data.status === 'running')) return false
        if (event.data.status === 'running' && previous?.id === event.data.id &&
          previous.events.length > event.data.events.length) return false
        if (previous && previous.id !== event.data.id) retired.add(previous.id)
        if (event.data.status !== 'running') retired.add(event.data.id)
        while (retired.size > 100) retired.delete(retired.values().next().value!)
        // A settled message is now owned by history. A TaskLead can reuse
        // the same actor id across several messages with no segment id.
        const settled = event.data.message || (reply.activity && reply.activity.id !== event.data.id)
        reply = { ...(settled ? { id: '', text: '' } : reply), activity: event.data,
          writing: event.data.events.at(-1)?.kind === 'text' }
      } else {
        const delta = event.data
        const id = delta.segment?.id ?? delta.actorId
        const text = delta.snapshot || reply.id !== id ? delta.text : reply.text + delta.text
        // 一轮回复只上报首次 text 事件。工具结束后，以新的正文增量触发收拢。
        const writing = !delta.snapshot && delta.text ? true : reply.writing
        reply = { ...reply, id, text, writing }
      }
      if (frame === undefined) frame = frames.requestAnimationFrame(() => {
        frame = undefined
        render(reply)
      })
    },
    cancel() {
      if (frame !== undefined) frames.cancelAnimationFrame(frame)
    },
  }
}
