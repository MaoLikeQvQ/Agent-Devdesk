import { useState } from 'react'
import { Button } from '@radix-ui/themes'
import type {
  MonitorExecution, MonitorModelActivity, MonitorModelAttempt, MonitorModelPhase, TokenUsage,
} from '@agent-devdesk/contracts/engine/contracts.js'
import { monitor as m, t } from './zh-CN'

function timestamp(value: string) {
  return new Date(value).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 })
}

function duration(ms: number) {
  return ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s'
}

export function Usage({ usage }: { usage: TokenUsage }) {
  const fields: [string, string][] = [
    [m.inputTotal, usage.inputTotal.toLocaleString()],
    [m.input, usage.input.toLocaleString()],
    [m.read, usage.cacheRead.toLocaleString()],
    [m.written, usage.cacheWrite.toLocaleString()],
    [m.hit, usage.hitRate == null ? '—' : usage.hitRate.toFixed(1) + '%'],
    [m.output, usage.output.toLocaleString()],
    [m.reasoning, usage.reasoning?.toLocaleString() ?? m.unknown],
  ]
  return <dl className="runtime-metrics">
    {fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>
}

export function Timing({ execution: row }: { execution: MonitorExecution }) {
  return <>
    {row.usage ? <Usage usage={row.usage} /> : <p>{row.usageStatus === 'waiting' ? m.waiting : m.unknown}</p>}
    <p>{m.elapsed} · {duration(row.elapsedMs)} · {m.compactions} · {row.compactions ?? m.unknown}</p>
    {row.finishedAt && <small>{m.end} · {timestamp(row.finishedAt)}</small>}
    {!row.modelActivity || row.modelActivity.collection !== 'recorded' ?
      <p>{m.unavailable}</p> : <Timeline activity={row.modelActivity} />}
  </>
}

function Timeline({ activity }: { activity: MonitorModelActivity }) {
  const [limit, setLimit] = useState(25)
  const rows = [...activity.attempts, ...activity.phases].sort((a, b) => b.id - a.id)
  return <details>
    <summary>{m.timeline} · {m.attempts} {activity.attempts.length} · {m.phases} {activity.phases.length}</summary>
    {rows.length ? <small>{m.overlap}</small> : <p>{t.empty}</p>}
    {rows.slice(0, limit).map(item => <Interval key={item.id} row={item} />)}
    {rows.length > limit && <Button size="1" variant="soft" onClick={() => setLimit(limit + 25)}>{m.more}</Button>}
  </details>
}

function Interval({ row }: { row: MonitorModelAttempt | MonitorModelPhase }) {
  const attempt = 'purpose' in row
  const outcome = m.outcome[row.outcome ?? row.state]
  const caption = attempt ? m.purpose[row.purpose] : m.phase[row.kind]
  return <details className="runtime-interval">
    <summary>
      #{row.id} · {caption} · {outcome} · {duration(row.elapsedMs)}
      {attempt && row.retryOf != null && ' · ' + m.retry + ' #' + row.retryOf}
    </summary>
    <small>{m.started} · {timestamp(row.startedAt)}</small>
    {row.parentId != null && <small>{m.parent} #{row.parentId}</small>}
    {attempt && <>
      <small>{m.requests} · {row.requests ?? m.unknown}</small>
      {row.responseHeadersAt && <small>{m.headers} · {timestamp(row.responseHeadersAt)}</small>}
      {row.firstProgressAt && <small>{m.first} · {timestamp(row.firstProgressAt)}
        {row.firstProgressKind && ' · ' + m.progress[row.firstProgressKind]}</small>}
      {row.lastProgressAt && <small>{m.last} · {timestamp(row.lastProgressAt)}
        {row.lastProgressKind && ' · ' + m.progress[row.lastProgressKind]}</small>}
    </>}
    <small>{row.endedAt ? m.end : m.sample} · {timestamp(row.endedAt ?? row.sampledAt)}</small>
  </details>
}
