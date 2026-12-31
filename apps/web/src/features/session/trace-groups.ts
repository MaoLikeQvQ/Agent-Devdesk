import type { CompactionTrace, SessionTrace, ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { traceCopy as t } from './trace-zh-CN'

type Group = CompactionTrace | { kind: 'tools'; id: string; items: ToolTrace[] }

// Missing fields in old traces carry no evidence of the SDK's default scope.
export function fileToolTarget(item: ToolTrace) {
  const hidden = item.hiddenFields ?? []
  const path = item.path === '.' ? t.projectRoot : item.path || (hidden.includes('path') ? t.hidden : undefined)
  if (item.name === 'read') return path ?? t.missing
  if (!['grep', 'find', 'ls'].includes(item.name)) return ''
  const scope = item.scope === 'default' ? t.defaultScope : item.name === 'ls' ? t.directory : t.scope
  const query = item.name === 'find' ? t.pattern : t.search
  const pattern = item.pattern ? '“' + item.pattern + '”' : hidden.includes('pattern') ? t.hidden : undefined
  const glob = item.glob || (hidden.includes('glob') ? t.hidden : undefined)
  return [pattern && query + ' ' + pattern, path && scope + ' ' + path, glob && t.filter + ' ' + glob]
    .filter(Boolean).join(' · ') || t.missing
}

function category(name: string) {
  switch (name) {
    case 'bash': case 'run_check': return 'command'
    case 'edit': case 'write': return 'edit'
    case 'grep': case 'find': return 'search'
    case 'read': case 'ls': return name
  }
}

// Only routine workspace operations share a summary. Keep skills, user
// interactions and other tools at their original positions in this passage.
function canGroup(first: ToolTrace, next: ToolTrace) {
  if (first.skill || next.skill) return false
  return first.name === next.name || (!!category(first.name) && !!category(next.name))
}

export function toolStatus(item: ToolTrace) {
  return item.status === 'completed' && item.exitCode ? 'failed' : item.status
}

export function summarizeTools(items: ToolTrace[]) {
  const counts = new Map<ReturnType<typeof category>, number>()
  const statuses = { running: 0, completed: 0, failed: 0, cancelled: 0 }
  const paths = new Set<string>()
  let knownEdits = true
  for (const item of items) {
    const kind = category(item.name)
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
    statuses[toolStatus(item)]++
    if (kind === 'edit') {
      if (item.path && item.status === 'completed') paths.add(item.path)
      else knownEdits = false
    }
  }
  const running = statuses.running > 0
  const commandsOnly = counts.size === 1 && counts.has('command')
  const parts: string[] = []
  for (const [kind, count] of counts) {
    switch (kind) {
      case 'edit': parts.unshift(knownEdits ? t.editedFiles(paths.size) : t.editCount(count)); break
      case 'command': parts.push(commandsOnly && running ? t.runningCommands(count) : t.commandCount(count)); break
      case 'read': parts.push(t.readCount(count)); break
      case 'search': parts.push(t.searchCount(count)); break
      case 'ls': parts.push(t.directoryCount(count)); break
    }
  }
  return {
    title: parts.join(' · '), hasEdits: counts.has('edit'), commandsOnly,
    running, failed: statuses.failed > 0, cancelled: statuses.cancelled > 0,
    outcome: t.toolOutcome(statuses.failed, statuses.cancelled, commandsOnly),
  }
}

// Reply events carry both edges of a call. Keep the original start order
// when parallel calls settle out of order, and never infer success on stop.
export function latestTraces(entries: SessionTrace[]) {
  const latest = new Map<string, SessionTrace>()
  for (const entry of entries) {
    const previous = latest.get(entry.id)
    if (!previous || previous.status === 'running') latest.set(entry.id, entry)
  }
  return latest.values()
}

export function traceGroups(entries: SessionTrace[], live: boolean) {
  const groups: Group[] = []
  for (const entry of latestTraces(entries)) {
    const item = entry.status === 'running' && !live ? { ...entry, status: 'cancelled' as const } : entry
    const last = groups.at(-1)
    if (item.kind === 'compaction') groups.push(item)
    else if (last?.kind === 'tools' && canGroup(last.items[0], item))
      last.items.push(item)
    else groups.push({ kind: 'tools', id: item.id, items: [item] })
  }
  return groups
}
