import type { Detail, Run } from '../../shared/api/types'

type Span = { start: number; end: number }
type ToolData = { runId?: string; detail?: { id?: string; tool?: string }; trace?: { elapsedMs?: number } }
const checks = new Set(['run_check', 'run_targeted_check', 'run_delivery', 'browser_check'])

function covered(spans: Span[]) {
  if (!spans.length) return undefined
  let until = -Infinity
  let total = 0
  for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
    total += Math.max(0, end - Math.max(start, until))
    until = Math.max(until, end)
  }
  return total
}

export function executionTiming(lead: Run, detail: Pick<Detail, 'runs' | 'events'>, now: number) {
  const start = Date.parse(lead.startedAt)
  const live = lead.status === 'running' && !lead.endedAt
  const end = live ? now : Date.parse(lead.endedAt ?? '')
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return

  const workers = []
  for (const run of detail.runs) {
    if (!run.workerId || run.taskId !== lead.taskId || run.revision !== lead.revision) continue
    const from = Date.parse(run.startedAt)
    if (!(from >= start && from <= end)) continue
    const to = live && run.status === 'running' ? end : Date.parse(run.endedAt ?? '')
    workers.push({ id: run.id, name: run.workerId, start: from, end: Math.min(to, end) })
  }
  const measured = workers.filter(worker => worker.end >= worker.start)
  const spans = { check: [] as Span[], wait: [] as Span[] }
  const pending = new Map<string, { start: number; category: keyof typeof spans }>()
  let hasStart = false
  for (const event of detail.events) {
    const data = event.data as ToolData | undefined
    if (event.taskId !== lead.taskId || data?.runId !== lead.id) continue
    if (event.kind === 'agent.started') hasStart = true
    const { tool, id } = data.detail ?? {}
    if (!tool || (!checks.has(tool) && tool !== 'wait_workers')) continue
    const time = Date.parse(event.createdAt)
    if (!(time >= start && time <= end)) continue
    const category = tool === 'wait_workers' ? 'wait' : 'check'
    if (event.kind === 'agent.tool_started' && id) pending.set(id, { start: time, category })
    if (event.kind !== 'agent.tool_completed') continue
    const opened = id ? pending.get(id) : undefined
    if (id) pending.delete(id)
    const elapsed = data.trace?.elapsedMs
    const from = opened?.start ?? (typeof elapsed === 'number' && Number.isFinite(elapsed) ? time - elapsed : NaN)
    if (from <= time) spans[category].push({ start: Math.max(start, from), end: time })
  }
  if (live) for (const item of pending.values()) spans[item.category].push({ start: item.start, end })
  return {
    elapsed: end - start, check: covered(spans.check), wait: covered(spans.wait), worker: covered(measured),
    workers, partial: !hasStart || (!live && pending.size > 0) || measured.length !== workers.length,
  }
}
