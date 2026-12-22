import type { ReplyActivity } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineEvent } from '../../../engine'

export type LiveReplyState = { id: string; text: string; activity?: ReplyActivity; writing?: boolean }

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
        reply = { ...reply, activity: event.data, writing: event.data.events.at(-1)?.kind === 'text' }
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
