import type { Event, Run } from '../../shared/api/types'

const deltas = new Set(['agent.output_delta', 'agent.output', 'output', 'output_delta', 'agent.delta', 'role.output'])
const starts = new Set(['run.started', 'run_started', 'agent.started'])

// A retry replaces only the unfinished model message in this run. A role can
// also have simultaneous read-only consultations, each with its own run ID.
export function liveOutput(events: Event[], run: Pick<Run, 'id' | 'role' | 'startedAt'>) {
  const start = events.findLastIndex(event => event.role === run.role && starts.has(event.kind))
  let stream = ''
  let completed = 0
  let retry: string | undefined
  for (const [index, event] of events.entries()) {
    if (event.role !== run.role) continue
    const data = event.data as { runId?: string; detail?: { discardDraft?: boolean } } | undefined
    if (data?.runId ? data.runId !== run.id : start >= 0 ? index <= start : Date.parse(event.createdAt) < Date.parse(run.startedAt)) continue
    if (event.kind === 'agent.retry_scheduled') {
      retry = event.text
      if (data?.detail?.discardDraft) stream = stream.slice(0, completed)
    } else if (deltas.has(event.kind)) {
      retry = undefined
      stream += event.text
    } else if (event.kind === 'agent.message_completed' || event.kind === 'agent.tool_started') {
      retry = undefined
      completed = stream.length
    }
  }
  return { stream, retry }
}
