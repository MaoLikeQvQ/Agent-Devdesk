import type { LocalCommandDetail, ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { useQuery } from '@tanstack/react-query'
import { Button, IconButton } from '@radix-ui/themes'
import { Check, CircleAlert, Copy, SquareTerminal } from 'lucide-react'
import type { EngineProject } from '../../engine'
import { api, json } from '../../shared/api/client'
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { copy } from '../../shared/i18n/zh-CN'
import { ActivityDisclosure } from './activity-disclosure'
import { toolStatus } from './trace-groups'
import { commandProgress, traceCopy as t } from './trace-zh-CN'
import './command-trace.css'

function CopyCommand({ command }: { command: string }) {
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(''), 1800)
    return () => window.clearTimeout(timer)
  }, [feedback])

  const label = feedback || t.command.copy
  return <>
    <IconButton type="button" variant="ghost" size="1" aria-label={label} title={label} onClick={async () => {
      try { await navigator.clipboard.writeText(command); setFeedback(copy.copied) }
      catch { setFeedback(copy.copyFailed) }
    }}>
      {feedback === copy.copied ? <Check size={14} /> : <Copy size={14} />}
    </IconButton>
    {feedback && <span role="status" className={feedback === copy.copyFailed ? 'command-copy-error' : 'sr-only'}>{feedback}</span>}
  </>
}

type CommandProps = {
  item: ToolTrace
  nested?: boolean
  outputs?: Map<string, string>
}

export type CommandSource = {
  id: string; project?: EngineProject; projectId?: string; task?: boolean; stopTurn?: () => void; planAttempts?: ReadonlySet<string>
}
const CommandContext = createContext<(CommandSource & { expanded: Map<string, boolean> }) | null>(null)

// The live reply and saved history use different React subtrees. Retain only
// disclosure choices for this viewport, never command text or process output.
export function CommandWorkspace({ id, project, projectId, task, stopTurn, planAttempts, children }: CommandSource & { children: ReactNode }) {
  const expanded = useMemo(() => new Map<string, boolean>(), [id, project, projectId, task])
  const source = useMemo(() => ({ id, project, projectId, task, stopTurn, planAttempts, expanded }),
    [id, project, projectId, task, stopTurn, planAttempts, expanded])
  return <CommandContext.Provider value={source}>{children}</CommandContext.Provider>
}

export function usePlanAttempts() {
  return useContext(CommandContext)?.planAttempts
}

export function useTraceDisclosure(firstId: string, group = false) {
  const expanded = useContext(CommandContext)?.expanded
  const id = group ? 'group:' + firstId : firstId
  // 成组时保留正在查看的第一项，之后单项和分组各自开合。
  const [autoOpen] = useState(() => expanded?.get(id) ?? expanded?.get(firstId))
  return { autoOpen, onToggle: (open: boolean) => expanded?.set(id, open) }
}

function CommandOutput({ text }: { text: string }) {
  const output = useRef<HTMLPreElement>(null)
  const following = useRef(true)
  useLayoutEffect(() => {
    const node = output.current
    if (node && following.current) node.scrollTop = node.scrollHeight
  }, [text])
  return <pre ref={output} className="command-result" tabIndex={0} onScroll={event => {
    const node = event.currentTarget
    following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 8
  }}>{text}</pre>
}

// Collapsed rows never request command text or stdout. Keep live snapshots
// out of the final query even if a reply is delivered out of order.
function useLocalCommand(item: Pick<ToolTrace, 'id' | 'hasLocalCommand'>, view?: 'progress' | 'live') {
  const source = useContext(CommandContext)
  return useQuery<LocalCommandDetail>({
    queryKey: ['local-command', source?.project?.runtimeId, source?.project?.id ?? source?.projectId, source?.task, source?.id, item.id, view],
    enabled: !!(source && item.hasLocalCommand), gcTime: 0, retry: false,
    refetchInterval: query => !view || (query.state.data && !query.state.data.progress) ? false : view === 'progress' ? 2000 : 1000,
    queryFn: ({ signal }) => {
      if (!source) throw new Error(t.command.readFailed)
      if (source.project) return source.project.session(source.id).localCommand(item.id, signal, view, source.planAttempts?.has(item.id))
      const owner = source.task ? 'tasks' : 'sessions'
      if (!view) return api.localCommand(owner, source.id, item.id, signal)
      return json<LocalCommandDetail>('/api/' + owner + '/' + encodeURIComponent(source.id) + '/commands/' +
        encodeURIComponent(item.id) + '?view=' + view, { signal, cache: 'no-store', redirect: 'error' })
    },
  })
}

export function CommandProgress({ item }: { item: ToolTrace }) {
  const source = useContext(CommandContext)
  const local = useLocalCommand(item, 'progress')
  const progress = local.data?.progress
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (progress?.startedAt === undefined) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [progress?.startedAt])
  const label = local.isError || local.isPaused ? t.command.disconnected : progress ? commandProgress(progress, now)
    : local.data ? t.command.ended : t.command.syncing
  return <div className="command-progress">
    <span>{label}</span>
    {source?.stopTurn && progress && <Button size="1" type="button" variant="soft" color="red"
      onClick={source.stopTurn}>{t.command.stopTurn}</Button>}
  </div>
}

function CommandPanel({ item, outputs, status, live }: {
  item: Pick<ToolTrace, 'id' | 'hasLocalCommand' | 'command' | 'elapsedMs' | 'exitCode'>
  outputs?: Map<string, string>; status?: ToolTrace['status']; live?: boolean
}) {
  const enabled = !!(useContext(CommandContext) && item.hasLocalCommand)
  const local = useLocalCommand(item, live || status === 'running' ? 'live' : undefined)
  const detail = local.isError ? undefined : local.data
  const command = detail?.command ?? item.command
  const output = detail?.output ?? (item.command && !item.hasLocalCommand ? outputs?.get(item.id) : undefined)
  const exitCode = detail?.exitCode ?? item.exitCode
  const success = status === 'completed'
  return <div className="command-panel">
    <div className="command-heading">
      <span>{t.command.shell}{item.hasLocalCommand && <small>{t.command.local}</small>}</span>
      {command && <CopyCommand command={command} />}
    </div>
    {command && <pre className="command-text"><span aria-hidden>$ </span>{command}</pre>}
    {enabled && local.isPending && !command && <span role="status">{copy.loading}</span>}
    {local.isError && <div className="command-error" role="status">{t.command.readFailed}
      <Button size="1" variant="ghost" onClick={() => void local.refetch()}>{copy.retry}</Button>
    </div>}
    {!command && !enabled && <span>{t.command.missing}</span>}
    {detail?.truncated && <small>{t.command.truncated}</small>}
    {output && <CommandOutput text={output} />}
    {detail?.error && <pre className="command-result command-error" tabIndex={0}>{detail.error}</pre>}
    {(success || !status) && detail && !output && <small>{t.command.noOutput}</small>}
    {status && <div className="command-status" data-status={status}>
      {item.elapsedMs !== undefined && <span>{item.elapsedMs >= 60_000
        ? copy.activityTime(Math.floor(item.elapsedMs / 1000)) : t.elapsed(item.elapsedMs)}</span>}
      {exitCode !== undefined && <span>{t.exit(exitCode)}</span>}
      {success && <Check size={13} aria-hidden />}
      {status === 'failed' && <CircleAlert size={13} aria-hidden />}
      {success ? t.command.success : t.status[status]}
    </div>}
  </div>
}

// Plan attempts have richer states than ToolTrace. Don't infer a tool status, poll a
// second clock, or offer the model turn's stop action for an independent process.
type AttemptProps = { attemptId: string; live: boolean; label: ReactNode; children: ReactNode }

export function CommandTrace(props: CommandProps | AttemptProps) {
  const disclosure = useTraceDisclosure('attemptId' in props ? props.attemptId : props.item.id)
  if ('attemptId' in props) return <ActivityDisclosure className="command-trace" label={props.label} {...disclosure}>
    {props.children}
    <CommandPanel item={{ id: props.attemptId, hasLocalCommand: true }} live={props.live} />
  </ActivityDisclosure>
  const { item, nested, outputs } = props
  const status = toolStatus(item)
  const title = nested && item.command ? t.command.prefix[status] + ' ' + item.command : t.command.title[status]
  const label = <><SquareTerminal size={14} aria-hidden /><span className="command-title" data-status={status}>{title}</span></>
  return <ActivityDisclosure className="command-trace" label={label} {...disclosure}
    progress={() => status === 'running' && item.hasLocalCommand && <CommandProgress item={item} />}>
    <CommandPanel item={item} status={status} outputs={outputs} />
  </ActivityDisclosure>
}
