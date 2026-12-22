import type { ToolTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { IconButton } from '@radix-ui/themes'
import { Check, CircleAlert, Copy, SquareTerminal } from 'lucide-react'
import { useEffect, useState } from 'react'
import { copy } from '../../shared/i18n/zh-CN'
import { ActivityDisclosure } from './activity-disclosure'
import { traceCopy as t } from './trace-zh-CN'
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

function commandStatus(item: ToolTrace) {
  return item.status === 'completed' && item.exitCode ? 'failed' : item.status
}

type CommandProps = {
  item: ToolTrace
  nested: boolean
  outputs?: Map<string, string>
  autoOpen?: boolean
  onToggle?: (open: boolean) => void
}

function Command({ item, nested, outputs, autoOpen, onToggle }: CommandProps) {
  // 只使用服务端允许公开的命令，隐藏参数时也不展示可能回显参数的日志。
  const { command, elapsedMs, exitCode } = item
  const status = commandStatus(item)
  const output = command && outputs?.get(item.id)
  const title = nested ? t.command.prefix[status] + ' ' + (command || t.hidden) : t.command.title[status]
  const success = status === 'completed'
  const label = <><SquareTerminal size={14} aria-hidden /><span className="command-title" data-status={status}>{title}</span></>

  return <ActivityDisclosure className="command-trace" label={label} autoOpen={autoOpen} onToggle={onToggle}>
    <div className="command-panel">
      <div className="command-heading">
        <span>{t.command.shell}</span>
        {command && <CopyCommand command={command} />}
      </div>
      {command ? <pre className="command-text"><span aria-hidden>$ </span>{command}</pre> : <div>{t.hidden}</div>}
      {output && <pre className="command-result" tabIndex={0}>{output}</pre>}
      <div className="command-status" data-status={status}>
        {elapsedMs !== undefined && <span>{t.elapsed(elapsedMs)}</span>}
        {exitCode !== undefined && <span>{t.exit(exitCode)}</span>}
        {success && <Check size={13} aria-hidden />}
        {status === 'failed' && <CircleAlert size={13} aria-hidden />}
        {success ? t.command.success : t.status[status]}
      </div>
    </div>
  </ActivityDisclosure>
}

export function CommandTrace({ items, outputs }: { items: ToolTrace[]; outputs?: Map<string, string> }) {
  // 第一条命令展开时收到第二条，保留正在查看的 Shell。
  const [firstOpen, setFirstOpen] = useState(false)
  if (!items.length) return null
  if (items.length === 1) return <Command item={items[0]} nested={false} outputs={outputs} onToggle={setFirstOpen} />
  const label = <><SquareTerminal size={14} aria-hidden /><span>{t.commandCount(items.length)}</span>
    {items.some(item => commandStatus(item) === 'failed') && <span data-status="failed">{t.status.failed}</span>}
    {items.some(item => item.status === 'running') && <span>{t.status.running}</span>}
  </>
  return <ActivityDisclosure className="command-group" label={label} autoOpen={firstOpen}>
    <div className="command-list">
      {items.map((item, index) => <Command key={item.id} item={item} nested autoOpen={index === 0 && firstOpen} outputs={outputs} />)}
    </div>
  </ActivityDisclosure>
}
