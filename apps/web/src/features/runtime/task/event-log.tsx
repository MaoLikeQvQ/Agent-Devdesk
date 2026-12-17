import { useState } from 'react'
import { Choice, Field } from '../../../shared/ui/ui'
import { Pending, useRead, type Context } from './shared'
import { filterEvents, memberId } from './records'
import { LogRecords } from './log-records'
import { logs, t } from './zh-CN'

export function EventLog({ ctx }: { ctx: Context }) {
  const query = useRead(ctx, 'detail', ctx.api.detail)
  const [member, setMember] = useState('')
  const [execution, setExecution] = useState('')
  if (!query.data || query.error) return <Pending query={query} />
  const { events, executions } = query.data
  const names = new Map(executions.map(run => [run.id, run.name]))
  const members = new Map(executions.map(run => [memberId(run), run.role + ' · ' + run.name]))
  const runs = executions.filter(run => !member || memberId(run) === member)
  const filtered = filterEvents(events, executions, member, execution)
  return <section aria-label={logs.filter}>
    <div className="runtime-log-filters">
      <Field label={logs.member}>
        <Choice label={logs.member} value={member} onChange={value => { setMember(value); setExecution('') }}
          options={[[ '', logs.all ], ['runtime', logs.system], ...members.entries()]} />
      </Field>
      <Field label={logs.execution}>
        <Choice label={logs.execution} value={execution} onChange={setExecution} disabled={!runs.length}
          options={[[ '', logs.allRuns ], ...runs.map<[string, string]>(run => [run.id,
            [run.id, run.name, t.status[run.status], new Date(run.createdAt).toLocaleString()].join(' · ')])]} />
      </Field>
    </div>
    <p>{logs.recorded}</p>
    {events.length >= 500 && <p>{logs.recent}</p>}
    <LogRecords key={member + execution} events={filtered} names={names} />
  </section>
}
