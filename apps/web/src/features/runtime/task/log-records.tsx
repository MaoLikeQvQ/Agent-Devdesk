import { Button } from '@radix-ui/themes'
import { useMemo, useState } from 'react'
import type { TaskEvent } from '@agent-devdesk/contracts/engine/contracts.js'
import { publicRecords } from './records'
import { logs, t } from './zh-CN'

export function LogRecords({ events, names }: { events: TaskEvent[]; names?: Map<string, string> }) {
  const records = useMemo(() => publicRecords(events), [events])
  const [limit, setLimit] = useState(40)
  if (!records.length) return <p>{t.empty}</p>
  return <div className="runtime-log">
    {records.slice(0, limit).map(({ first, last, output, incomplete }) => (
      <details key={first.seq}>
        <summary>
          <small>
            {new Date(last.createdAt).toLocaleString()} · {first.actorId ? names?.get(first.actorId) || first.role || first.actorId : logs.system}
          </small>
          <span data-error={last.kind === 'error'}>
            {first.data.toolName ?? logs.kinds[first.kind]} · {first.summary}
            {last !== first && ' · ' + last.summary}
          </span>
        </summary>
        <small>{logs.window} #{first.seq}{first !== last && ' ' + logs.at + ' #' + last.seq}
          {first.actorId && ' · ' + first.actorId}
          {first.model && ' · ' + first.model}
          {first.data.activityId && ' · ' + first.data.activityId}
        </small>
        {incomplete && <p>{logs.partial}</p>}
        {first.data.toolName && <strong>{logs.command}</strong>}
        <pre>{first.summary}</pre>
        {first !== last && <p>{last.summary}</p>}
        {output && <><strong>{logs.output}</strong><pre>{output}</pre></>}
      </details>
    ))}
    {limit < records.length && <Button variant="soft" onClick={() => setLimit(limit + 40)}>{logs.expand}</Button>}
  </div>
}
