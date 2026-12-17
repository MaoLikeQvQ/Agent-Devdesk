import type { ActiveWorkersEvent, TextDelta, ReplyActivity, TaskEvent } from '@agent-devdesk/contracts/engine/contracts.js'
import { query, type CheckedRequest } from './transport'

type EventData = {
  change: TaskEvent
  delta: TextDelta
  reply_activity: ReplyActivity
  'active-workers': ActiveWorkersEvent
  'worker-output': { taskId: string; workerId: string; seq: number; text: string }
}
export type EngineEvent = {
  [K in keyof EventData]: { type: K; data: EventData[K] }
}[keyof EventData]

function decode(frame: string): EngineEvent | undefined {
  const lines = frame.split('\n')
  const type = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
  if (type !== 'change' && type !== 'delta' && type !== 'reply_activity' &&
    type !== 'active-workers' && type !== 'worker-output') return
  const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
  return { type, data: JSON.parse(data) }
}

// A stream belongs to one project runtime. Only persisted changes advance the
// replay cursor. Reconnecting after a restart requires a fresh project summary.
export async function streamEvents(request: CheckedRequest, runtimeId: string, signal: AbortSignal,
  after: number, onEvent: (event: EngineEvent) => void) {
  const path = '/events' + query({ runtimeId, after: String(after) })
  const response = await request(path, { signal, headers: { Accept: 'text/event-stream' } })
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  if (!reader) throw new Error('Missing project stream')
  let buffer = ''
  let cursor = after
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return cursor
      buffer = (buffer + value).replace(/\r\n/g, '\n')
      let end = buffer.indexOf('\n\n')
      while (end !== -1) {
        const event = decode(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
        end = buffer.indexOf('\n\n')
        if (!event || signal.aborted) continue
        if (event.type === 'change') {
          if (event.data.seq <= cursor) continue
          cursor = event.data.seq
        }
        onEvent(event)
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
