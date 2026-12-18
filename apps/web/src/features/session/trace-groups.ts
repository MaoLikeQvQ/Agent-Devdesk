import type { CompactionTrace, SessionTrace, ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'

type Group = CompactionTrace | { kind: 'tools'; id: string; items: ToolTrace[] }

// Reply events carry both edges of a call. Keep the original start order
// when parallel calls settle out of order, and never infer success on stop.
export function traceGroups(entries: SessionTrace[], live: boolean) {
  const latest = new Map(entries.map(entry => [entry.id, entry]))
  const groups: Group[] = []
  for (const entry of latest.values()) {
    const item = entry.status === 'running' && !live ? { ...entry, status: 'cancelled' as const } : entry
    const last = groups.at(-1)
    if (item.kind === 'compaction') groups.push(item)
    else if (last?.kind === 'tools' && last.items[0]?.name === item.name && !item.skill && !last.items[0].skill)
      last.items.push(item)
    else groups.push({ kind: 'tools', id: item.id, items: [item] })
  }
  return groups
}
