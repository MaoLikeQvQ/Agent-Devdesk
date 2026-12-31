import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Detail, Run } from '../../shared/api/types'
import { duration, traceCopy } from '../session/trace-zh-CN'
import { executionTiming } from './execution-timing'
import { timingText as t } from './timing-zh-CN'

const categories = ['check', 'wait', 'worker'] as const
function format(ms?: number) {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return t.unknown
  return ms < 1000 ? traceCopy.elapsed(ms) : duration(ms)
}

export function ExecutionTiming({ lead, detail }: { lead: Run; detail: Detail }) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (lead.status !== 'running' || lead.endedAt) return
    const timer = setInterval(() => tick(value => value + 1), 1000)
    return () => clearInterval(timer)
  }, [lead.status, lead.endedAt])
  const times = executionTiming(lead, detail, Date.now())
  if (!times) return <p>{t.elapsed} · {t.unknown}</p>
  const longest = categories.filter(key => times[key] !== undefined)
    .sort((a, b) => times[b]! - times[a]!)[0]
  const labels = new Map((detail.workerResults ?? detail.task.team?.workers)?.map(item => [item.runId, item.title]))
  return <details className="task-timing">
    <summary>
      <ChevronRight size={14} />
      <strong>{t.elapsed} {format(times.elapsed)}</strong>
      {longest && <span>{t.longest} · {t[longest]} {format(times[longest])}</span>}
    </summary>
    <dl>
      {categories.map(key => <div key={key}>
        <dt>{t[key]}</dt>
        <dd>
          <span aria-hidden="true" style={{ width: ((times[key] ?? 0) / (times.elapsed || 1)) * 100 + '%' }} />
          {format(times[key])}
        </dd>
      </div>)}
    </dl>
    {times.workers.map(worker => <div className="task-timing-worker" key={worker.id}>
      <span>{labels.get(worker.id) ?? worker.name}</span><span>{format(worker.end - worker.start)}</span>
    </div>)}
    <p>{times.partial && t.partial}{t.note}</p>
  </details>
}
