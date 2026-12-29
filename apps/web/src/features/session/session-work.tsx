import type { WorkspaceWorker } from '@agent-devdesk/contracts/engine/session-edits.js'
import { Button, Popover } from '@radix-ui/themes'
import { ChevronUp } from 'lucide-react'
import { copy } from '../../shared/i18n/zh-CN'
import { editCopy } from './session-edits-zh-CN'
import type { WorkSignal } from './work-signals'
import { workText as text } from './work-signals-zh-CN'
import './session-work.css'

export function SessionWork({ signals, workers, busy, open }: {
  signals: WorkSignal[]
  workers: WorkspaceWorker[]
  busy?: string
  open: (item: WorkSignal) => void
}) {
  const first = signals[0]
  if (!first && !busy && !workers.length) return null
  const progress = workers.length ? text.workers(workers.filter(w => w.status === 'completed').length, workers.length) : ''
  const main = [busy, progress].filter(Boolean).join(' · ')
  const primary = first && (!main || first.kind !== 'failed') ? first : undefined
  const count = signals.length - Number(!!primary)
  return <Popover.Root>
    <Popover.Trigger>
      <Button type="button" size="1" variant="ghost" color="gray" className="session-work-trigger">
        <strong data-work-kind={primary?.kind}>{primary?.label ?? text.main}</strong>
        <span>{primary ? [primary.title, primary.detail].filter(Boolean).join(' · ') : main}</span>
        {primary && main && <span>{main}</span>}
        {count > 0 && <small>{text.more(count)}</small>}
        <ChevronUp size={14} aria-hidden />
      </Button>
    </Popover.Trigger>
    <Popover.Content side="top" align="start" size="2" className="session-work-panel" aria-label={text.details}>
      {main && <div className="session-work-main">
        <strong>{text.main} · {main}</strong>
        {workers.map((worker, index) => <div key={index}>{worker.name} · {editCopy.workerStatus[worker.status]}</div>)}
      </div>}
      {signals.map(item => <Popover.Close key={item.id}>
        <Button type="button" variant="ghost" color="gray" size="1" onClick={() => open(item)}>
          <span><strong data-work-kind={item.kind}>{item.label}</strong> · {item.title}</span>
          {item.detail && <span>{item.detail}</span>}
          <small>{item.answerSession ? copy.answerTask : item.kind === 'failed' ? text.recovery : copy.showTaskDetails}</small>
        </Button>
      </Popover.Close>)}
    </Popover.Content>
  </Popover.Root>
}
