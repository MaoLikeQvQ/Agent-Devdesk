import type { Execution, TaskEvent } from '@agent-devdesk/contracts/engine/contracts.js'

export function memberId(run: Pick<Execution, 'role' | 'name'>) {
  return JSON.stringify([run.role, run.name])
}

export function filterEvents(events: TaskEvent[], runs: Execution[], member: string, execution: string) {
  const members = new Set(runs.filter(run => memberId(run) === member).map(run => run.id))
  return events.filter(event => {
    if (event.data.hideFromLog) return false
    if (execution && event.actorId !== execution) return false
    if (!member) return true
    if (member === 'runtime') return !event.actorId
    return !!event.actorId && members.has(event.actorId)
  })
}

type RecordRow = { first: TaskEvent; last: TaskEvent; output: string; incomplete: boolean }

// A tool call ID can be reused on a different execution. Only append stream
// deltas within one actor's call, skipping the duplicate end snapshot.
export function publicRecords(events: TaskEvent[]) {
  const records: RecordRow[] = []
  const active = new Map<string, RecordRow>()
  for (const event of events.slice().sort((a, b) => a.seq - b.seq)) {
    const { data } = event
    if (data.hideFromLog) continue
    const key = data.activityId && JSON.stringify([event.taskId, event.sessionId, event.actorId, data.activityId])
    let row = key && data.phase !== 'start' ? active.get(key) : undefined
    if (!row) {
      row = { first: event, last: event, output: '', incomplete: !!key && !!data.toolName && data.phase !== 'start' }
      records.push(row)
      if (key) active.set(key, row)
    }
    const message = data.message as { content?: unknown } | undefined
    const text = typeof data.output === 'string' ? data.output :
      typeof message?.content === 'string' ? message.content : ''
    if (data.phase === 'end') {
      if (text && (!data.streamed || !row.output)) row.output = text
      if (key) active.delete(key)
    } else if (text) row.output += text
    row.last = event
  }
  return records.sort((a, b) => b.last.seq - a.last.seq)
}
