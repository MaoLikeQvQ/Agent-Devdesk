import { isCollaborationTool, type CompactionTrace, type SessionTrace, type ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { CircleAlert, FilePenLine, FileText, FolderOpen, FoldVertical, LoaderCircle, Search, Wrench } from 'lucide-react'
import { useContext } from 'react'
import { DiffLink, EditWorkspace, TaskWorkspace } from './task-changes'
import { copy, toolLabel } from '../../shared/i18n/zh-CN'
import { traceCopy as t } from './trace-zh-CN'
import { ActivityDisclosure } from './activity-disclosure'
import { CommandTrace } from './command-trace'
import { traceGroups } from './trace-groups'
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
  if (item.path) return [item.pattern && '“' + item.pattern + '”', item.path, item.glob].filter(Boolean).join(' · ')
  if (['bash', 'read', 'edit', 'write', 'ls', 'grep', 'find'].includes(item.name)) return t.hidden
  return ''
}

function ToolGroup({ items, outputs }: { items: ToolTrace[]; outputs?: Map<string, string> }) {
  const workspace = useContext(TaskWorkspace)
  const edits = useContext(EditWorkspace)
  const first = items[0]
  if (first.name === 'bash' || first.name === 'run_check') return <CommandTrace items={items} outputs={outputs} />
  const label = first.skill ? t.skill : Object.hasOwn(toolLabel, first.name)
    ? toolLabel[first.name as keyof typeof toolLabel] : copy.toolCall
  const edit = first.name === 'edit' || first.name === 'write'
  const Icon = first.name === 'ls' ? FolderOpen : first.name === 'read' ? FileText
    : first.name === 'grep' || first.name === 'find' ? Search : edit ? FilePenLine : Wrench
  if (items.length > 1) {
    const title = first.name === 'ls' ? t.directoryCount(items.length) : t.repeated(label, items.length)
    const trigger = <><Icon size={14} aria-hidden /><span>{title}</span>
      {items.some(item => item.status === 'failed') && <span data-status="failed">{t.status.failed}</span>}
      {items.some(item => item.status === 'running') && <span>{t.status.running}</span>}
    </>
    return <ActivityDisclosure className="session-trace-group" label={trigger}>
      <div className="trace-items">
        {items.map(item => <ToolGroup key={item.id} items={[item]} />)}
      </div>
    </ActivityDisclosure>
  }
  const { path, status } = first
  if (edit && path && status === 'completed') {
    const run = edits?.runs.findLast(run => run.files.some(file => file.path === path))
    const source = edits && run ? { sessionId: edits.sessionId, project: edits.project, runId: run.id }
      : workspace?.task.worktree && workspace.task.baseSha ? workspace : null
    if (source) return <DiffLink workspace={source} path={path}>
      <Icon size={14} aria-hidden /><span>{label}</span><span className="trace-target">{path}</span>
    </DiffLink>
  }
  const preview = target(first)
  const facts = [first.offset !== undefined && t.offset(first.offset),
    first.limit !== undefined && t.max(first.limit), first.count !== undefined && t.matches(first.count),
    first.exitCode !== undefined && t.exit(first.exitCode), t.status[status],
    first.elapsedMs !== undefined && t.elapsed(first.elapsedMs)].filter(Boolean)
  const trigger = <>
    <Icon size={14} aria-hidden /><span data-status={status}>{label}</span>
    {preview && preview !== t.hidden && <span className="trace-target" title={preview}>{preview}</span>}
    {status !== 'completed' && <span data-status={status}>{t.status[status]}</span>}
  </>
  return <ActivityDisclosure className="session-trace-group" label={trigger}>
    <div className="trace-items">
      {preview && <code>{preview}</code>}
      <small data-status={status}>{facts.join(' · ')}</small>
    </div>
  </ActivityDisclosure>
}

export function SessionActivity({ entries, live, outputs }: {
  entries: SessionTrace[]; live: boolean; outputs?: Map<string, string>
}) {
  if (!entries.length) return null
  return <div className="session-trace">
    {traceGroups(entries, live).map(group => group.kind === 'compaction'
      ? <Compression key={group.id} item={group} />
      : <ToolGroup key={group.id} items={group.items} outputs={outputs} />)}
  </div>
}
