import type { ReplyActivity } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineEvent } from '../../../engine'

export type LiveReplyState = { id: string; text: string; activity?: ReplyActivity }

// 每个增量都按到达顺序处理。重连快照覆盖旧正文，同一帧只提交最后的显示状态。
export function replyBuffer(sessionId: string, render: (reply: LiveReplyState) => void,
  frames: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'> = window) {
  let reply: LiveReplyState = { id: '', text: '' }
  let frame: number | undefined
  return {
    receive(event: EngineEvent) {
      if (event.type !== 'delta' && event.type !== 'reply_activity') return
      if (event.data.sessionId !== sessionId) return
      if (event.type === 'reply_activity') {
        reply = { ...reply, activity: event.data }
      } else {
        const delta = event.data
        const id = delta.segment?.id ?? delta.actorId
        const text = delta.snapshot || reply.id !== id ? delta.text : reply.text + delta.text
        reply = { ...reply, id, text }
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
