// Adapted from Beautiful UI Thinking State and Tool Chips. See THIRD_PARTY_NOTICES.md.
import { ShimmeringText } from '@animate-ui/react/primitives/texts/shimmering'
import { useQuery } from '@tanstack/react-query'
import { Check, ChevronRight, CircleAlert, FileCode2, FolderOpen, LoaderCircle, Pencil, Search, Terminal, Wrench } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import { api } from '../../shared/api/client'
import type { Event, MainDetail, Task } from '../../shared/api/types'
import { copy, toolLabel } from '../../shared/i18n/zh-CN'
import { ErrorBox } from '../../shared/ui/ui'
import type { SessionTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { SessionActivity } from './session-trace'

type Call = { trace?: SessionTrace; id: string; tool: string; file?: string; output?: string; success?: boolean }

export function callsByRun(events: Event[]) {
  const runs = new Map<string, Map<string, Call>>()
  for (const { kind, data, text } of events) {
    if (!kind.startsWith('agent.tool_') && !kind.startsWith('agent.compaction_')) continue
    if (!data || typeof data !== 'object' || !('runId' in data) || typeof data.runId !== 'string') continue
    const trace = 'trace' in data ? data.trace as SessionTrace : undefined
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

function Duration({ start, end }: { start: string; end?: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (end) return
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [end])
  const seconds = Math.max(0, Math.floor(((end ? Date.parse(end) : now) - Date.parse(start)) / 1000))
  return Number.isFinite(seconds) ? <time dateTime={'PT' + seconds + 'S'}>{copy.activityTime(seconds)}</time> : null
}

const icons = { read: FileCode2, write: Pencil, edit: Pencil, bash: Terminal, grep: Search, find: Search, ls: FolderOpen }

function ToolRow({ call }: { call: Call }) {
  const { tool, file, output, success } = call
  const Icon = Object.hasOwn(icons, tool) ? icons[tool as keyof typeof icons] : Wrench
  const label = Object.hasOwn(toolLabel, tool) ? toolLabel[tool as keyof typeof toolLabel] : copy.toolCall
  const row = <><Icon size={14} /><span>{label}</span><code title={file || tool}>{file || tool}</code>
    {success === false && <CircleAlert size={13} className="tool-failure" aria-label={copy.toolFailed} />}
    {success && <Check size={13} aria-label={copy.toolSuccess} />}</>
  return output ? <details className="tool-output"><summary className="tool-row">{row}<ChevronRight size={13} /></summary>
    <pre>{output}</pre></details> : <div className="tool-row">{row}</div>
}

type ActivityProps = {
  start: string; end?: string; label: string; calls: Call[]; total?: number; paused?: boolean
}

// 任务正文增量会生成新的 calls 数组，工具状态和输出未变时复用已有日志。
function sameActivity(previous: ActivityProps, next: ActivityProps) {
  return previous.start === next.start && previous.end === next.end && previous.label === next.label &&
    previous.total === next.total && previous.paused === next.paused && previous.calls.length === next.calls.length &&
    previous.calls.every((call, index) => {
      const other = next.calls[index]
      return call.id === other.id && call.trace === other.trace && call.tool === other.tool &&
        call.file === other.file && call.success === other.success && call.output === other.output
    })
}

export const Activity = memo(function Activity({ start, end, label, calls, total = calls.length, paused }: ActivityProps) {
  const live = !end && !paused
  const header = <>{live && <LoaderCircle size={15} className="spinner" />}
    {live
      ? <ShimmeringText text={label} duration={1.5} color="var(--muted)" shimmeringColor="var(--ink)" />
      : <span>{label}</span>}
    <Duration start={start} end={end} />
    {!!total && !calls[0]?.trace && <small>{copy.toolCount(total)}</small>}</>
  const entries = calls.flatMap(call => call.trace ? [call.trace] : [])
  if (entries.length && entries.length === calls.length) {
    const outputs = new Map<string, string>()
    for (const call of calls) {
      // Preserve command output from the task log only. Other tool receipts
      // can repeat raw arguments the public activity deliberately omits.
      if (call.trace?.kind === 'tool' && call.trace.command && call.output) outputs.set(call.trace.id, call.output)
    }
    return <>
      <div className="activity-line" role={live ? 'status' : undefined}>{header}</div>
      <SessionActivity entries={entries} live={!end} outputs={outputs} />
    </>
  }
  if (!total) return <div className="activity-line" role={live ? 'status' : undefined}>{header}</div>
  const recent = calls.slice(-12)
  return <details className="activity-trace" key={start}>
    <summary className="activity-line">{header}<ChevronRight size={14} /></summary>
    <div className="activity-steps">
      {total > recent.length && <small>{copy.toolCount(total)} · {copy.recentCalls(recent.length)}</small>}
      {recent.map(call => <ToolRow call={call} key={call.id} />)}
    </div>
  </details>
}, sameActivity)

export const MainActivity = memo(function MainActivity({ activity, end, label }: { activity: NonNullable<MainDetail['activity']>; end?: string; label: string }) {
  if (activity.trace?.length) {
    const count = activity.trace.filter(entry => entry.kind === 'tool').length
    return <>
      <Activity start={activity.startedAt} end={end} label={label} calls={[]} />
      {activity.total !== undefined && activity.total > count && <small>{copy.toolCount(activity.total)} · {copy.recentCalls(count)}</small>}
      <SessionActivity entries={activity.trace} live={!end} />
    </>
  }
  const calls = activity.tools.map((tool, i) => ({ tool, id: String(i) }))
  return <Activity start={activity.startedAt} end={end} calls={calls} total={activity.total} label={label} />
})

export function FileChips({ task, active }: { task: Task; active: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const changes = useQuery({ queryKey: ['changes', task.id, task.goalVersion, task.status],
    queryFn: ({ signal }) => api.changes(task.id, signal), refetchInterval: active ? 5000 : false,
    enabled: !!task.worktree && !!task.baseSha })
  if (changes.error) return <ErrorBox error={changes.error} retry={() => void changes.refetch()} />
  const files = changes.data
  if (!files?.length) return null
  return <section className="file-changes" aria-label={copy.diffContext}>
    <details><summary>{copy.fileCount(files.length)}</summary>
    <div className="change-chips">
      {(expanded ? files : files.slice(0, 4)).map(file => <details key={file.path}>
        <summary title={file.path}><FileCode2 size={13} /><span>{file.path.split('/').at(-1)}</span>
          {file.untracked ? <small>{copy.untracked}</small> : file.added !== undefined && <>
            <b>+{file.added}</b><em>−{file.deleted}</em></>}
        </summary><code>{file.path}</code>
      </details>)}
      {files.length > 4 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? copy.collapseFiles : copy.moreFiles(files.length - 4)}</button>}
    </div></details>
  </section>
}
