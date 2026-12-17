import { useState } from 'react'
import { Events, Lines, Pending, useRead, type Context } from './shared'
import { t, monitor as labels } from './zh-CN'
import { useBoardFeed } from '../board/live'
import { Usage, Timing } from './metrics'

export function Skills({ ctx }: { ctx: Context }) {
  const query = useRead(ctx, 'skills', ctx.api.skillUsage)
  if (query.error || !query.data) return <Pending query={query} />
  if (!query.data.collected) return <p>{t.uncollected}</p>
  return query.data.records.length ? (
    query.data.records.map((record) => (
      <section key={record.id}>
        <strong>{record.skillName}</strong> · {t.source[record.source]}
        <p>
          {record.memberName} · {record.role} · {new Date(record.usedAt).toLocaleString()}
        </p>
        <small>
          {record.skillId} · {record.memberId}
        </small>
      </section>
    ))
  ) : (
    <p>{t.empty}</p>
  )
}

export function Team({ ctx }: { ctx: Context }) {
  const feed = useBoardFeed(ctx.project)
  const team = useRead(ctx, 'team', ctx.api.team)
  const monitor = useRead(ctx, 'monitor', ctx.api.monitor)
  const data = monitor.data
  return (
    <>
      {monitor.error || !data ? (
        <Pending query={monitor} />
      ) : (
        <section>
          <strong>
            {t.total} · {data.usage?.total.toLocaleString() ?? '—'} tokens
          </strong>
          <p>
            {t.coverage} {data.coverage.recorded}/{data.coverage.total} ·{' '}
            {new Date(data.sampledAt).toLocaleString()}
          </p>
          {data.usage && <Usage usage={data.usage} />}
          {!data.coverage.complete && <small>{t.partial}</small>}
        </section>
      )}
      {team.error || !team.data ? (
        <Pending query={team} />
      ) : (
        <>
          <h4>
            {t.team} · {team.data.members.length}
          </h4>
          {team.data.members.map((member) => (
            <Member
              key={member.id}
              ctx={ctx}
              id={member.id}
              title={[
                member.role === 'taskLead'
                  ? (member.name === 'TaskLead' ? null : 'TaskLead')
                  : (member.name.startsWith('Worker ') ? null : 'Worker'),
                member.name,
                t.status[member.status],
                member.current && t.action[member.current.kind],
                member.current?.target,
              ]
                .filter(Boolean)
                .join(' · ')}
              objective={member.objective}
              startedAt={member.startedAt}
              output={member.role === 'worker' && member.status === 'running' &&
                feed.output.get(member.id)?.taskId === ctx.taskId ? ctx.api.workerOutput(member.id) : undefined}
            />
          ))}
          {!!team.data.unstarted.length && <h4>{t.waiting}</h4>}
          {team.data.unstarted.map((item) => (
            <section key={JSON.stringify([item.goalRevision, item.workItemId])}>
              <strong>{item.name}</strong> · {t.state[item.state]} · {t.goal} {item.goalRevision}
              <p>{item.reason || item.objective}</p>
              <Lines title={t.dependencies} items={item.dependencies} />
            </section>
          ))}
        </>
      )}
    </>
  )
}

function Member({
  ctx,
  id,
  title,
  objective,
  startedAt,
  output,
}: {
  ctx: Context
  id: string
  title: string
  objective: string | null
  startedAt: string
  output?: string
}) {
  const [open, setOpen] = useState(false)
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {title}
        {output && <small className="runtime-worker-output">{t.output} · {output}</small>}
      </summary>
      <small>{labels.started} · {new Date(startedAt).toLocaleString()} · {id}</small>
      <p>{objective}</p>
      {open && <Execution ctx={ctx} id={id} />}
    </details>
  )
}

function Execution({ ctx, id }: { ctx: Context; id: string }) {
  const query = useRead(ctx, 'execution-' + id, (signal) => ctx.api.execution(id, signal))
  if (query.error || !query.data) return <Pending query={query} />
  const { execution, work, settlement, result, events } = query.data
  return (
    <>

      <p>
        {t.model} · {execution.model} {execution.thinkingLevel} ·{' '}
        {execution.usage?.total.toLocaleString() ?? '—'} tokens
      </p>
      <Timing execution={execution} />
      {execution.context && (
        <p>
          {t.context} · {execution.context.tokens ?? '—'}/{execution.context.window}
        </p>
      )}
      {execution.incomplete && <small>{t.partial}</small>}
      <p>{execution.currentStep}</p>
      {work && (
        <>
          <h4>
            {t.assignment} · {t.goal} {work.goalRevision}
          </h4>
          <p>{work.assignment}</p>
          <Lines title={t.paths} items={work.ownedPaths} />
          <Lines title={t.dependencies} items={work.dependencies} />
          <Lines title={t.criteria} items={work.acceptanceCriteria} />
          <Lines title={t.artifacts} items={work.expectedArtifacts} />
        </>
      )}
      <p>{settlement?.reason}</p>
      <p>{settlement?.result ?? result}</p>
      <Events events={events} />
    </>
  )
}
