import { isCollaborationTool, type CompactionTrace, type SessionTrace, type ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { CircleAlert, FilePenLine, FileText, FolderOpen, FoldVertical, LoaderCircle, Search, SquareTerminal, Wrench } from 'lucide-react'
import { useContext } from 'react'
import { DiffLink, EditWorkspace, TaskWorkspace } from './task-changes'
import { copy, toolLabel } from '../../shared/i18n/zh-CN'
import { traceCopy as t } from './trace-zh-CN'
import { ActivityDisclosure } from './activity-disclosure'
import { CommandProgress, CommandTrace, usePlanAttempts, useTraceDisclosure } from './command-trace'
import { fileToolTarget, summarizeTools, traceGroups } from './trace-groups'
import './session-trace.css'

function StatusIcon({ status }: Pick<SessionTrace, 'status'>) {
  if (status === 'running') return <LoaderCircle className="spinner" size={14} aria-hidden />
  return status === 'failed' ? <CircleAlert size={14} aria-hidden /> : null
}

function Compression({ item }: { item: CompactionTrace }) {
  const facts = [t.reasons[item.reason], item.tokensBefore !== undefined && t.before(item.tokensBefore),
    item.estimatedTokensAfter !== undefined && t.after(item.estimatedTokensAfter),
    item.elapsedMs !== undefined && t.elapsed(item.elapsedMs)].filter(Boolean)
  return <div className="session-compression" data-status={item.status} role="status">
    {item.status === 'completed' || item.status === 'cancelled'
      ? <FoldVertical size={14} aria-hidden /> : <StatusIcon status={item.status} />}
    <span>{item.outputLimit ? t.limit : t.compact[item.status]}<small>{facts.join(' · ')}</small></span>
  </div>
}

function target(item: ToolTrace) {
  if (item.name === 'spawn_agent') return item.investigationName || t.hidden
  if (isCollaborationTool(item.name)) return item.investigations ? t.investigationProgress(item.investigations) : ''
  if (item.name === 'browser') return item.browserAction ? t.browserAction[item.browserAction] : t.hidden
  if (item.skill) return item.skill
  if (item.command) return item.command
  const target = fileToolTarget(item)
  if (target) return target
  if (item.path) return item.path
  if (['bash', 'edit', 'write'].includes(item.name)) return t.hidden
  return ''
}

function toolName(item: ToolTrace) {
  return item.skill ? t.skill : Object.hasOwn(toolLabel, item.name)
    ? toolLabel[item.name as keyof typeof toolLabel] : copy.toolCall
}

function toolIcon(name: string) {
  switch (name) {
    case 'bash': case 'run_check': return SquareTerminal
    case 'ls': return FolderOpen
    case 'read': return FileText
    case 'grep': case 'find': return Search
    case 'edit': case 'write': return FilePenLine
    default: return Wrench
  }
}

function ToolRecord({ item, outputs, nested }: { item: ToolTrace; outputs?: Map<string, string>; nested?: boolean }) {
  if (item.name === 'bash' || item.name === 'run_check')
    return <CommandTrace item={item} outputs={outputs} nested={nested} />
  return <ToolDetail item={item} />
}

function ToolGroup({ items, outputs }: { items: ToolTrace[]; outputs?: Map<string, string> }) {
  const first = items[0]
  const disclosure = useTraceDisclosure(first.id, true)
  const summary = summarizeTools(items)
  const title = summary.title || t.repeated(toolName(first), items.length)
  const Icon = summary.hasEdits ? FilePenLine : toolIcon(first.name)
  const trigger = <>
    <Icon size={14} aria-hidden />
    <span className="trace-target" title={title} data-status={summary.commandsOnly && summary.running ? 'running' : undefined}>{title}</span>
    {summary.outcome && <span className="trace-outcome" data-failed={summary.failed || undefined}>
      {summary.outcome}
    </span>}
    {summary.running && !summary.commandsOnly && <span data-status="running">{t.status.running}</span>}
  </>
  const active = items.find(item => item.status === 'running' && item.hasLocalCommand)
  return <ActivityDisclosure className="session-trace-group" label={trigger} {...disclosure}
    progress={open => !open && active && <CommandProgress key={active.id} item={active} />}>
    <div className="trace-list">
      {items.map(item => <ToolRecord key={item.id} item={item} nested outputs={outputs} />)}
    </div>
  </ActivityDisclosure>
}

function ToolDetail({ item }: { item: ToolTrace }) {
  const workspace = useContext(TaskWorkspace)
  const edits = useContext(EditWorkspace)
  const disclosure = useTraceDisclosure(item.id)
  const label = toolName(item)
  const edit = item.name === 'edit' || item.name === 'write'
  const Icon = toolIcon(item.name)
  const { path, status } = item
  if (edit && path && status === 'completed') {
    const run = edits?.runs.findLast(run => run.files.some(file => file.path === path))
    const source = edits && run ? { sessionId: edits.sessionId, project: edits.project, runId: run.id }
      : workspace?.task.worktree && workspace.task.baseSha ? workspace : null
    if (source) return <DiffLink workspace={source} path={path}>
      <Icon size={14} aria-hidden /><span>{label}</span><span className="trace-target">{path}</span>
    </DiffLink>
  }
  const preview = target(item)
  const facts = [item.offset !== undefined && t.offset(item.offset),
    item.limit !== undefined && t.max(item.limit), item.count !== undefined && t.matches(item.count),
    item.exitCode !== undefined && t.exit(item.exitCode), t.status[status],
    item.elapsedMs !== undefined && t.elapsed(item.elapsedMs)].filter(Boolean)
  const trigger = <>
    <Icon size={14} aria-hidden /><span data-status={status === 'failed' ? status : undefined}>{label}</span>
    {preview && <span className="trace-target" title={preview}>{preview}</span>}
    {status !== 'completed' && <span data-status={status}>{t.status[status]}</span>}
  </>
  return <ActivityDisclosure className="session-trace-group" label={trigger} {...disclosure}>
    <div className="trace-items">
      {preview && <code>{preview}</code>}
      <small data-status={status}>{facts.join(' · ')}</small>
    </div>
  </ActivityDisclosure>
}

export function SessionActivity({ entries, live, outputs }: {
  entries: SessionTrace[]; live: boolean; outputs?: Map<string, string>
}) {
  const attempts = usePlanAttempts()
  const visible = attempts?.size ? entries.filter(entry => !attempts.has(entry.id)) : entries
  if (!visible.length) return null
  return <div className="session-trace">
    {traceGroups(visible, live).map(group => group.kind === 'compaction'
      ? <Compression key={group.id} item={group} />
      : group.items.length === 1 ? <ToolRecord key={group.id} item={group.items[0]} outputs={outputs} />
      : <ToolGroup key={group.id} items={group.items} outputs={outputs} />)}
  </div>
}
