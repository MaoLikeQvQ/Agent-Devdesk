// Adapted from Beautiful UI Thinking State and Tool Chips. See THIRD_PARTY_NOTICES.md.
import { ActivityDisclosure, ThinkingLabel } from './activity-disclosure'
import { Check, CircleAlert, FileCode2, FolderOpen, Pencil, Search, Terminal, Wrench } from 'lucide-react'
import { memo, type ReactNode } from 'react'
import { MarkdownBody } from '../../shared/ui/ui'
import { replyTimeline } from './reply-timeline'
import type { Event, MainDetail } from '../../shared/api/types'
import { copy, toolLabel } from '../../shared/i18n/zh-CN'
import type { SessionTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { SessionActivity } from './session-trace'
import { traceCopy } from './trace-zh-CN'

type Call = { trace?: SessionTrace; id: string; tool: string; file?: string; output?: string; success?: boolean; legacyMain?: boolean }

export function callsByRun(events: Event[], positions: Map<string, number>) {
  const runs = new Map<string, Map<string, Call>>()
  for (const { kind, data, text } of events) {
    if (!kind.startsWith('agent.tool_') && !kind.startsWith('agent.compaction_')) continue
    if (!data || typeof data !== 'object' || !('runId' in data) || typeof data.runId !== 'string') continue
    const original = 'trace' in data ? data.trace as SessionTrace : undefined
    const textOffset = original && positions.get(original.id)
    const trace = original && textOffset ? { ...original, textOffset } : original
    const calls = runs.get(data.runId) ?? new Map<string, Call>()
    if (kind.startsWith('agent.compaction_') && trace?.kind === 'compaction') {
      calls.set(trace.id, { id: trace.id, tool: 'compaction', trace })
      runs.set(data.runId, calls)
      continue
    }
    if (!kind.startsWith('agent.tool_') || !('detail' in data)) continue
    const item = data.detail
    if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string'
      || !('tool' in item) || typeof item.tool !== 'string') continue
    const call = calls.get(item.id) ?? { id: item.id, tool: item.tool }
    if (trace?.kind === 'tool') call.trace = trace
    if ('file' in item && typeof item.file === 'string') call.file = item.file
    if (kind === 'agent.tool_updated' || kind === 'agent.tool_completed') call.output = text
    if (kind === 'agent.tool_completed' && 'success' in item && typeof item.success === 'boolean') call.success = item.success
    calls.set(item.id, call)
    runs.set(data.runId, calls)
  }
  return runs
}

function Duration({ start, end }: { start: string; end: string }) {
  const seconds = Math.max(0, Math.floor((Date.parse(end) - Date.parse(start)) / 1000))
  return Number.isFinite(seconds) ? <time dateTime={'PT' + seconds + 'S'}>{copy.activityTime(seconds)}</time> : null
}

const icons = { read: FileCode2, write: Pencil, edit: Pencil, bash: Terminal, grep: Search, find: Search, ls: FolderOpen }

function ToolRow({ call }: { call: Call }) {
  const { tool, file, output, success } = call
  const Icon = Object.hasOwn(icons, tool) ? icons[tool as keyof typeof icons] : Wrench
  const label = Object.hasOwn(toolLabel, tool) ? toolLabel[tool as keyof typeof toolLabel] : copy.toolCall
  const target = call.legacyMain ? traceCopy.missing : file || tool
  const row = <><Icon size={14} /><span>{label}</span><code title={target}>{target}</code>
    {success === false && <CircleAlert size={13} className="tool-failure" aria-label={copy.toolFailed} />}
    {success && <Check size={13} aria-label={copy.toolSuccess} />}</>
  return output ? <ActivityDisclosure className="tool-output" label={row}>
    <pre>{output}</pre></ActivityDisclosure> : <div className="tool-row">{row}</div>
}

type ActivityProps = {
  start: string; end?: string; label: string; calls: Call[]; total?: number; paused?: boolean; inline?: boolean
}

// 任务正文增量会生成新的 calls 数组，工具状态和输出未变时复用已有日志。
function sameActivity(previous: ActivityProps, next: ActivityProps) {
  return previous.start === next.start && previous.end === next.end && previous.label === next.label &&
    previous.inline === next.inline && previous.total === next.total && previous.paused === next.paused && previous.calls.length === next.calls.length &&
    previous.calls.every((call, index) => {
      const other = next.calls[index]
      return call.id === other.id && call.trace === other.trace && call.tool === other.tool &&
        call.file === other.file && call.success === other.success && call.output === other.output
    })
}

const Activity = memo(function Activity({ start, end, label, calls, total = calls.length, paused, inline }: ActivityProps) {
  const live = !end && !paused
  const header = <>
    {live && label !== copy.activityHistory ? <ThinkingLabel>{label}</ThinkingLabel> : <span>{label}</span>}
    {end && <Duration start={start} end={end} />}
  </>
  const entries = calls.flatMap(call => call.trace ? [call.trace] : [])
  if (!total && !entries.length) return <div className="activity-line">{header}</div>
  const outputs = new Map<string, string>()
  for (const call of calls) {
    // 只展示任务日志中已公开命令对应的输出，不从参数或其他工具回执补齐。
    if (call.trace?.kind === 'tool' && call.trace.command && call.output) outputs.set(call.trace.id, call.output)
  }
  if (inline) return <SessionActivity entries={entries} live={!end} outputs={outputs} />
  const recent = calls.filter(call => !call.trace).slice(-12)
  return <ActivityDisclosure key={start} className="activity-trace" label={header}
    autoOpen={live && label !== copy.streamInProgress && label !== copy.activityHistory}>
    {total > entries.length + recent.length && <small>
      {copy.toolCount(total)} · {copy.recentCalls(entries.length + recent.length)}
    </small>}
    <SessionActivity entries={entries} live={!end} outputs={outputs} />
    {!!recent.length && <div className="activity-steps">
      {recent.map(call => <ToolRow call={call} key={call.id} />)}
    </div>}
  </ActivityDisclosure>
}, sameActivity)

export function ActivityReply({ text, ...props }: ActivityProps & { text: string }) {
  const { calls, end, total = calls.length } = props
  const groups = replyTimeline(calls, text)
  const initial = groups[0]?.offset === 0 ? groups[0].calls : []
  const parts: ReactNode[] = []
  if (initial.length || !groups.length || end) {
    // Compactions have their own trace but do not increment the tool count.
    const hidden = Math.max(0, total - calls.length)
    parts.push(<Activity key="initial" {...props} calls={initial} total={initial.length + hidden}
      label={!end && initial.length && text ? copy.activityHistory : props.label} />)
  }
  let cursor = 0
  for (const group of groups) {
    if (!group.offset) continue
    parts.push(<MarkdownBody reply key={'text-' + cursor}>{text.slice(cursor, group.offset)}</MarkdownBody>)
    parts.push(<Activity key={'tools-' + group.offset} {...props} calls={group.calls} inline />)
    cursor = group.offset
  }
  if (text.length > cursor)
    parts.push(<MarkdownBody reply key={'text-' + cursor} streaming={!end}>{text.slice(cursor)}</MarkdownBody>)
  else if (!end && !props.paused && cursor && !calls.some(call => call.trace?.status === 'running')) {
    const label = props.label === copy.streamInProgress ? copy.discussionBusy.chat : props.label
    parts.push(<ThinkingLabel key="waiting">{label}</ThinkingLabel>)
  }
  return parts
}

export const MainActivity = memo(function MainActivity({ activity, end, label, text }: {
  activity: NonNullable<MainDetail['activity']>; end?: string; label: string; text: string
}) {
  const calls = activity.trace?.length
    ? activity.trace.map(trace => ({ id: trace.id, tool: trace.kind === 'tool' ? trace.name : trace.kind, trace }))
    : activity.tools.map((tool, i) => ({ tool, id: String(i), legacyMain: true }))
  return <ActivityReply start={activity.startedAt} end={end} calls={calls} total={activity.total} label={label}
    text={(activity.progressText ?? '') + text} />
})
