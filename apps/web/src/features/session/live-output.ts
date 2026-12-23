import type { SessionTrace } from '@agent-devdesk/contracts/engine/trace.js'
import type { Event, Run } from '../../shared/api/types'

const deltas = new Set(['agent.output_delta', 'agent.output', 'output', 'output_delta', 'agent.delta', 'role.output'])
const starts = new Set(['run.started', 'run_started', 'agent.started'])
type Data = { runId?: string; detail?: { discardDraft?: boolean }; trace?: SessionTrace }
type Stream = { stream: string; completed: number; retry?: string }

function append(state: Stream, event: Event, data?: Data) {
  if (event.kind === 'agent.retry_scheduled') {
    state.retry = event.text
    if (data?.detail?.discardDraft) state.stream = state.stream.slice(0, state.completed)
  } else if (deltas.has(event.kind)) {
    state.retry = undefined
    state.stream += event.text
  } else if (event.kind === 'agent.message_completed' || event.kind === 'agent.tool_started') {
    state.retry = undefined
    state.completed = state.stream.length
  }
}

// The task event log records text and tools separately. Only text preceding
// a tool belongs in the saved progress. The final answer comes from messages.
export function taskProgress(events: Event[]) {
  const positions = new Map<string, number>()
  const streams = new Map<string, Stream>()
  const prefixes = new Map<string, string>()
  for (const event of events) {
    const data = event.data as Data | undefined
    if (!data?.runId) continue
    const state = streams.get(data.runId) ?? { stream: '', completed: 0 }
    append(state, event, data)
    streams.set(data.runId, state)
    if (data.trace && !positions.has(data.trace.id)) {
      positions.set(data.trace.id, state.stream.length)
      prefixes.set(data.runId, state.stream)
    }
  }
  return { positions, prefixes }
}

// A retry replaces only its unfinished draft. A role can also have
// simultaneous read-only consultations, each with its own run ID.
export function liveOutput(events: Event[], run: Pick<Run, 'id' | 'role' | 'startedAt'>) {
  const start = events.findLastIndex(event => event.role === run.role && starts.has(event.kind))
  const state: Stream = { stream: '', completed: 0 }
  for (const [index, event] of events.entries()) {
    if (event.role !== run.role) continue
    const data = event.data as Data | undefined
    if (data?.runId ? data.runId !== run.id : start >= 0 ? index <= start : Date.parse(event.createdAt) < Date.parse(run.startedAt)) continue
    append(state, event, data)
  }
  return { stream: state.stream, retry: state.retry }
}
