import type { Detail, Event } from '../../shared/api/types'

type EventData = {
  runId?: string
  detail?: { tool?: string; success?: boolean }
  trace?: { elapsedMs?: number; status?: string }
  success?: boolean
  exitCode?: number
  output?: string
}

export function failedEvent(event: Event) {
  const data = event.data as EventData | undefined
  return event.kind === 'delivery.blocked' || event.kind.endsWith('.failed') || data?.success === false ||
    data?.detail?.success === false || data?.trace?.status === 'failed' || !!data?.exitCode
}

export function keyEvent(event: Event) {
  return failedEvent(event) || !['agent.output_delta', 'agent.tool_updated', 'agent.tool_started',
    'agent.tool_completed', 'check.test_output', 'check.preview_output'].includes(event.kind)
}

// The service already redacts known model keys. Also suppress common credentials in tool diagnostics.
export function diagnosticText(text: string) {
  return text.replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 ***')
    .replace(/((?:[\w-]*(?:api[_-]?key|token|password|secret)|authorization|cookie)["']?\s*[:=]\s*)[^\r\n]*/gi, '$1***')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1***@')
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}/g, '***')
}

export function checkOutput(event: Event) {
  if (event.kind !== 'delivery.source_check' && event.kind !== 'delivery.browser_check') return event.text
  const output = (event.data as EventData | undefined)?.output
  return diagnosticText(typeof output === 'string' && output.trim() ? output : event.text)
}

export function latestLead({ runs, task }: Pick<Detail, 'runs' | 'task'>) {
  return runs.findLast(run => run.role === 'taskLead' && !run.workerId && !run.questionOnly &&
    (run.revision === undefined || run.revision === task.revision))
}

type Failure = { name: 'run_check' | 'browser_check'; attempts: number; event: Event; seconds?: number }

export function latestFailures(detail: Pick<Detail, 'runs' | 'events' | 'task'>) {
  const lead = latestLead(detail)
  if (!lead || detail.task.status === 'delivered' || detail.task.status === 'review') return []
  const checks = new Map<string, Failure>()
  const legacy = new Map<string, Failure>()
  const recorded = new Set<string>()
  let inRun = false
  for (const event of detail.events) {
    const data = event.data as EventData | undefined
    if (event.kind === 'agent.started' && event.role === 'taskLead') inRun = data?.runId === lead.id
    const source = event.kind === 'delivery.source_check' || event.kind === 'delivery.browser_check'
    if (source ? (data?.runId ? data.runId !== lead.id : !inRun) :
      (event.kind !== 'agent.tool_completed' || data?.runId !== lead.id)) continue
    const name = source ? (event.kind === 'delivery.source_check' ? 'run_check' : 'browser_check') : data?.detail?.tool
    if (name !== 'run_check' && name !== 'browser_check') continue
    // Older sessions only recorded tool completion. Prefer actual checks so a blocked retry is not another attempt.
    if (source) recorded.add(name)
    const results = source ? checks : legacy
    if (failedEvent(event)) {
      const elapsed = data?.trace?.elapsedMs
      results.set(name, { name, attempts: (results.get(name)?.attempts ?? 0) + 1, event,
        seconds: elapsed === undefined ? undefined : Math.round(elapsed / 1000) })
    } else if (data?.detail?.success || data?.success) results.delete(name)
  }
  return [...checks.values(), ...[...legacy.values()].filter(item => !recorded.has(item.name))]
}
