import type { CompactionTrace, SessionTrace, ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { ChevronRight, CircleAlert, FoldVertical, LoaderCircle } from 'lucide-react'
import { copy, toolLabel } from '../../shared/i18n/zh-CN'
import { traceCopy as t } from './trace-zh-CN'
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
  if (item.skill) return item.skill
  if (item.command) return item.command
  if (item.path) return [item.pattern && '“' + item.pattern + '”', item.path, item.glob].filter(Boolean).join(' · ')
  if (['bash', 'read', 'edit', 'write', 'ls', 'grep', 'find'].includes(item.name)) return t.hidden
  return ''
}

function ToolGroup({ items, outputs }: { items: ToolTrace[]; outputs?: Map<string, string> }) {
  const active = items.find(item => item.status === 'running')
  const latest = active ?? items[items.length - 1]!
  const status = active ? 'running' : items.find(item => item.status === 'failed')?.status
    ?? items.find(item => item.status === 'cancelled')?.status ?? latest.status
  const label = latest.skill ? t.skill : Object.hasOwn(toolLabel, latest.name)
    ? toolLabel[latest.name as keyof typeof toolLabel] : copy.toolCall
  const title = items.length === 1 ? label : t.summary(latest.name, items.length)
  const preview = target(latest) || latest.name
  return <details className="session-trace-group">
    <summary data-status={status}>
      <StatusIcon status={status} />
      <span>{title}</span><code title={preview}>{preview}</code>
      {status !== 'completed' && <span>{t.status[status]}</span>}
      <ChevronRight className="trace-chevron" size={14} aria-hidden />
    </summary>
    <ol>
      {items.map(item => {
        const facts = [item.name, item.offset !== undefined && t.offset(item.offset),
          item.limit !== undefined && t.max(item.limit), item.count !== undefined && t.matches(item.count),
          item.exitCode !== undefined && t.exit(item.exitCode), t.status[item.status],
          item.elapsedMs !== undefined && t.elapsed(item.elapsedMs)].filter(Boolean)
        const output = outputs?.get(item.id)
        return <li key={item.id} data-status={item.status}>
          <code>{target(item) || label}</code>
          <small>{facts.join(' · ')}</small>
          {output && <details className="tool-output"><summary>{t.output}</summary><pre>{output}</pre></details>}
        </li>
      })}
    </ol>
  </details>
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
