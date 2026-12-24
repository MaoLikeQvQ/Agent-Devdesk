import { checkOutput, failedEvent, keyEvent } from '../task-detail/execution-model'
import { resources } from '../resources/zh-CN'
import { TaskResources } from '../resources/task-resources'
import { Button, IconButton } from '@radix-ui/themes'
import { ChevronDown, ChevronRight, CirclePause, Clipboard } from 'lucide-react'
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
  const [kind, setKind] = useState('key')
  const [role, setRole] = useState('')
  const [follow, setFollow] = useState(true)
  const [eventId, setEventId] = useState<number>()
  const [copyState, setCopyState] = useState('')
  const [limit, setLimit] = useState(160)
  const list = useRef<HTMLDivElement>(null)
  const reduce = useReducedMotion()
  const types = [...new Set(events.map((event) => event.kind))]
  const filtered = events.filter(event => (!role || event.role === role) &&
    (kind === 'key' ? keyEvent(event) : kind === 'failed' ? failedEvent(event) : !kind || event.kind === kind))

  useEffect(() => {
    if (follow && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [filtered.at(-1)?.seq, follow])

  return <section className="logs panel">
    <div className="log-filters">
      <Choice label={copy.allEvents} value={kind} onChange={setKind}
        options={[[ 'key', copy.logKeyEvents ], ['failed', copy.logFailures], ['', copy.allEvents], ...types.map((type): [string, string] => [type, displayEvent(type)])]} />
      <Choice label={copy.allRoles} value={role} onChange={setRole}
        options={[[ '', copy.allRoles ], ...roleIds.map((id): [string, string] => [id, displayRole(id)])]} />
      <IconButton type="button" variant="ghost" className="icon-button" aria-label={follow ? copy.pauseLogs : copy.followLogs} title={follow ? copy.pauseLogs : copy.followLogs} aria-pressed={!follow} onClick={() => setFollow((value) => !value)}>
        <CirclePause size={17} />
      </IconButton>
    </div>
    <div ref={list} className="log-list">
      {filtered.length > limit && <Button type="button" variant="ghost" className="button button-small log-previous" onClick={() => { setFollow(false); setLimit((current) => current + 160) }}>{copy.earlierEvents}</Button>}
      {filtered.slice(-limit).map((event) => {
        const summary = logSummary(event)
        const text = checkOutput(event)
        return (
        <div key={event.seq} className="log-entry" data-failed={failedEvent(event) || undefined}>
          <Button type="button" variant="ghost" className="log-toggle" aria-expanded={eventId === event.seq} aria-controls={'activity-' + event.seq} onClick={() => { setFollow(false); setCopyState(''); setEventId(eventId === event.seq ? undefined : event.seq) }}>
            <time>{date(event.createdAt)}</time>
            <span className="log-label">{event.kind === 'agent.tool_completed' && failedEvent(event) ? copy.toolFailed : displayEvent(event.kind)}{event.role ? ' / ' + displayRole(event.role) : ''}</span>
            {summary && <span className="log-summary" title={summary}>{summary}</span>}
            <ChevronDown size={14} />
          </Button>
          {eventId === event.seq && (
            <motion.div className="log-detail" id={'activity-' + event.seq} initial={reduce ? false : { opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.13 }}>
              <pre>{text}</pre>
              <Button type="button" variant="ghost" className="button button-small" onClick={() => void navigator.clipboard.writeText(text)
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
  const [logsOpen, setLogsOpen] = useState(false)
  const [resourcesOpen, setResourcesOpen] = useState(false)
  return <>
    <details onToggle={event => setLogsOpen(event.currentTarget.open)}>
      <summary><ChevronRight size={15} />{copy.logs}<span>{events.length}</span></summary>
      {logsOpen && <Logs events={events} />}
    </details>
    <details onToggle={event => setResourcesOpen(event.currentTarget.open)}>
      <summary><ChevronRight size={15} />{resources.taskUsage}</summary>
      {resourcesOpen && <TaskResources taskId={detail.task.id} active={runs.some(run => run.status === 'running')} />}
    </details>
    <details className="runs">
      <summary><ChevronRight size={15} />{copy.runs}<span>{runs.length}</span></summary>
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
    </details>
  </>
}
