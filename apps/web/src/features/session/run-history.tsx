import { TaskResources } from '../resources/task-resources'
import { Button, IconButton } from '@radix-ui/themes'
import { ChevronDown, CirclePause, Clipboard, Terminal, Workflow } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { copy, date, displayEvent, displayRole, displayRun } from '../../shared/i18n/zh-CN'
import { roleIds, type Detail, type Event } from '../../shared/api/types'
import { Choice, Empty, MarkdownBody } from '../../shared/ui/ui'

function logSummary(event: Event): string {
  const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : undefined
  if (typeof data?.summary === 'string' && data.summary.trim()) return data.summary.trim()
  if (typeof data?.tool === 'string' && data.tool.trim()) {
    const file = typeof data.file === 'string' && data.file.trim() ? ' ' + data.file.trim() : ''
    return data.tool.trim() + file
  }
  const firstLine = event.text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
  return firstLine.length > 90 ? firstLine.slice(0, 89) + '…' : firstLine
}

function Logs({ events }: { events: Event[] }) {
  const [kind, setKind] = useState('')
  const [role, setRole] = useState('')
  const [follow, setFollow] = useState(true)
  const [eventId, setEventId] = useState<number>()
  const [copyState, setCopyState] = useState('')
  const [limit, setLimit] = useState(160)
  const list = useRef<HTMLDivElement>(null)
  const reduce = useReducedMotion()
  const types = [...new Set(events.map((event) => event.kind))]
  const filtered = events.filter((event) => (!kind || event.kind === kind) && (!role || event.role === role))

  useEffect(() => {
    if (follow && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [filtered.at(-1)?.seq, follow])

  return <section className="logs panel">
    <div className="panel-heading"><h2><Terminal size={18} />{copy.logs}</h2>
      <IconButton type="button" variant="ghost" className="icon-button" aria-label={follow ? copy.pauseLogs : copy.followLogs} title={follow ? copy.pauseLogs : copy.followLogs} aria-pressed={!follow} onClick={() => setFollow((value) => !value)}>
        <CirclePause size={17} />
      </IconButton>
    </div>
    <div className="log-filters">
      <Choice label={copy.allEvents} value={kind} onChange={setKind}
        options={[[ '', copy.allEvents ], ...types.map((type): [string, string] => [type, displayEvent(type)])]} />
      <Choice label={copy.allRoles} value={role} onChange={setRole}
        options={[[ '', copy.allRoles ], ...roleIds.map((id): [string, string] => [id, displayRole(id)])]} />
    </div>
    <div ref={list} className="log-list">
      {filtered.length > limit && <Button type="button" variant="ghost" className="button button-small log-previous" onClick={() => { setFollow(false); setLimit((current) => current + 160) }}>{copy.earlierEvents}</Button>}
      {filtered.slice(-limit).map((event) => {
        const summary = logSummary(event)
        return (
        <div key={event.seq} className="log-entry">
          <Button type="button" variant="ghost" className="log-toggle" aria-expanded={eventId === event.seq} aria-controls={'activity-' + event.seq} onClick={() => { setFollow(false); setCopyState(''); setEventId(eventId === event.seq ? undefined : event.seq) }}>
            <time>{date(event.createdAt)}</time>
            <span className="log-label">{displayEvent(event.kind)}{event.role ? ' / ' + displayRole(event.role) : ''}</span>
            {summary && <span className="log-summary" title={summary}>{summary}</span>}
            <ChevronDown size={14} />
          </Button>
          {eventId === event.seq && (
            <motion.div className="log-detail" id={'activity-' + event.seq} initial={reduce ? false : { opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.13 }}>
              <pre>{event.text}</pre>
              <Button type="button" variant="ghost" className="button button-small" onClick={() => void navigator.clipboard.writeText(event.text)
                .then(() => setCopyState(copy.copied)).catch(() => setCopyState(copy.copyFailed))}><Clipboard size={14} />{copyLogLabel(copyState)}</Button>
            </motion.div>
          )}
        </div>
        )
      })}
      {!filtered.length && <Empty title={copy.noLogs} />}
    </div>
  </section>
}

function copyLogLabel(value: string) { return value || copy.copyLog }

export function RunHistory({ detail }: { detail: Detail }) {
  const { events, runs } = detail
  return (
  <div className="history-column">
    <Logs events={events} />
    <TaskResources taskId={detail.task.id} active={runs.some(run => run.status === 'running')} />
    <section className="panel runs">
      <div className="panel-heading"><h2><Workflow size={18} />{copy.runs}</h2></div>
      {!runs.length && <Empty title={copy.noRuns} />}
      {[...runs].reverse().map((run) => {
        const profile = run.config
        return <details className="run-entry" key={run.id}>
          <summary>
            <div><strong>{run.workerId ?? run.actor ?? displayRole(run.role)}</strong><small>{date(run.startedAt)}</small></div>
            <span>{displayRun(run.status)}</span><ChevronDown size={14} />
          </summary>
          <div className="run-content">
            {run.summary && <MarkdownBody>{run.summary}</MarkdownBody>}
            <h3>{copy.recordedRole}</h3>
            {profile ? <>
              <dl className="metadata">
                <div><dt>{copy.modelId}</dt><dd>{run.model || profile.modelId || copy.unavailable}</dd></div>
                {run.effectiveThinkingLevel && <div><dt>{copy.thinking}</dt><dd>
                  {profile.thinkingLevel && profile.thinkingLevel !== run.effectiveThinkingLevel && copy.thinkingLevels[profile.thinkingLevel] + ' → '}
                  {copy.thinkingLevels[run.effectiveThinkingLevel]}
                </dd></div>}
                <div><dt>{copy.roleSkills}</dt><dd>{(run.skills ? run.skills.map(skill => skill.name) : profile.skillIds)?.join('、') || copy.unavailable}</dd></div>
                <div><dt>{copy.roleTools}</dt><dd>{profile.tools?.join('、') || copy.unavailable}</dd></div>
              </dl>
              {profile.instructions && <MarkdownBody>{profile.instructions}</MarkdownBody>}
            </> : <p className="muted">{copy.noRecordedRole}</p>}
          </div>
        </details>
      })}
    </section>
  </div>
  )
}
