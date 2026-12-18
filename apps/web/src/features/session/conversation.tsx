import { Button } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ClipboardList, MessageSquare, Square } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { messageBody, useDraft, type Draft } from './drafts'
import { MessageAttachments } from './attachments'
import { api } from '../../shared/api/client'
import { useTask, useTaskAction } from '../../shared/api/tasks'
import { copy, displayRole } from '../../shared/i18n/zh-CN'
import { activeStatuses, isMerged, type Detail, type Event } from '../../shared/api/types'
import { Empty, ErrorBox, Loading, MarkdownBody, Status } from '../../shared/ui/ui'
import { Activity, callsByRun, FileChips } from './activity'
import { RequestChanges } from '../task-detail/request-changes'
import { Team } from '../task-detail/coordination'
import { PreviewControls } from '../previews/PreviewControls'
import { CopyMessage, useMessageScroll } from './message-controls'
import { PromptInput } from './prompt-input'
import { SessionStatusBar } from './session-status-bar'

const isOutput = (event: Event) => ['agent.output_delta', 'agent.output', 'output', 'output_delta', 'agent.delta', 'role.output'].includes(event.kind)

function eventGroupStarts(event: Event) {
  return ['run.started', 'run_started', 'agent.started'].includes(event.kind)
}

export function Conversation({ id, openDetails, onOrigin }: { id: string; openDetails: () => void; onOrigin?: () => void }) {
  const detail = useTask(id)
  if (detail.isPending) return <Loading label={copy.loadingSession} />
  if (!detail.data) return <ErrorBox error={detail.error} retry={() => void detail.refetch()} />
  return <ConversationBody key={detail.data.task.goalVersion ?? 1} detail={detail.data} openDetails={openDetails} onOrigin={onOrigin} />
}

function ConversationBody({ detail, openDetails, onOrigin }: { detail: Detail; openDetails: () => void; onOrigin?: () => void }) {
  const { task, runs, events, messages } = detail
  const client = useQueryClient()
  const { draft, edit, setFiles, clear } = useDraft(task.id + '/' + (task.goalVersion ?? 1))
  const action = useTaskAction(task.id)
  const submitting = useRef(false)
  const [consult, setConsult] = useState<boolean>()
  const questionOnly = task.status === 'ready' || isMerged(task) || (consult ?? task.status !== 'implementing')
  const consulting = runs.some(run => run.questionOnly && run.status === 'running')
  const stopConsult = useMutation({
    mutationFn: () => api.cancelConsultation(task),
    onSettled: () => client.invalidateQueries({ queryKey: ['task', task.id] }),
  })
  const scroll = useMessageScroll([messages.length, events.at(-1)?.seq, detail.question?.id].join('/'))
  const active = activeStatuses.includes(task.status)
  const calls = useMemo(() => callsByRun(events), [events])
  const runsById = useMemo(() => new Map(runs.map(run => [run.id, run])), [runs])
  const liveRuns = useMemo(() => {
    return runs.filter(run => !run.workerId && !run.endedAt && run.status === 'running').map(run => {
      const start = events.findLastIndex(event => event.role === run.role && eventGroupStarts(event))
      const stream = events.filter((event, index) => {
        if (!isOutput(event) || event.role !== run.role) return false
        if (event.data && typeof event.data === 'object' && 'runId' in event.data) return event.data.runId === run.id
        return start >= 0 ? index > start : Date.parse(event.createdAt) >= Date.parse(run.startedAt)
      }).map(event => event.text).join('')
      return { run, stream, waiting: detail.question?.runId === run.id }
    })
  }, [events, runs, detail.question?.runId])

  const mutation = useMutation({
    mutationFn: async (sent: Draft) => api.message(task.id, { ...await messageBody(sent), goalVersion: task.goalVersion ?? 1, questionId: detail.question?.id, questionOnly: !detail.question && questionOnly }),
    onSuccess: async (_, sent) => {
      clear(sent)
      await client.invalidateQueries({ queryKey: ['task', task.id] })
    },
    onSettled: () => { submitting.current = false },
  })

  const current = messages.filter(m => (m.goalVersion ?? 1) === (task.goalVersion ?? 1))
  const history = messages.filter(m => (m.goalVersion ?? 1) !== (task.goalVersion ?? 1))
  function submit() {
    if ((!draft.text.trim() && !draft.files.length) || submitting.current) return
    scroll.jump()
    submitting.current = true
    mutation.mutate(draft)
  }

  return <section className="conversation" aria-label={copy.taskMessages}>
    <div className="session-tools">
      <Status status={task.status} />
      {onOrigin && <Button type="button" size="1" variant="ghost" onClick={onOrigin}>{copy.originMain}</Button>}
      <Button type="button" variant="ghost" size="1" onClick={openDetails}><ClipboardList size={14} />{copy.taskSections}</Button>
      <RequestChanges detail={detail} source="task_chat" draft={draft} onSent={clear} />
      {active && task.status !== 'cancelling' && <Button type="button" variant="ghost" color="red" size="1" disabled={action.isPending} onClick={() => action.mutate({ name: 'cancel', goalVersion: task.goalVersion ?? 1 })}><Square size={12} />{copy.stop}</Button>}
      {consulting && <Button size="1" variant="ghost" disabled={stopConsult.isPending} onClick={() => stopConsult.mutate()}>{copy.stopConsult}</Button>}
    </div>
    <ErrorBox error={action.error ?? stopConsult.error} />
    <div className="conversation-scroll" ref={scroll.ref} onScroll={scroll.onScroll}>
      {history.length > 0 && <details className="goal-messages">
        <summary>{copy.previousMessages}</summary>
        {history.map(message => <article key={message.id}>
          <small>{copy.goalVersion(message.goalVersion ?? 1)} · {displayRole(message.role)}</small>
          <MessageAttachments files={message.attachments} />
          <MarkdownBody>{message.text}</MarkdownBody>
        </article>)}
      </details>}
      {task.goal && <article className="message message-user" aria-label={copy.goal}>
        <MarkdownBody>{task.goal}</MarkdownBody><CopyMessage text={task.goal} />
      </article>}
      {!current.length && !liveRuns.length && !task.goal && <Empty icon={<MessageSquare size={22} />} title={copy.noMessages} />}
      {current.map(message => {
        const run = message.runId ? runsById.get(message.runId) : undefined
        if (run?.workerId) return <details key={message.id} className="worker-report">
          <summary>{run.workerId} · {copy.workerOutput}</summary>
          <MarkdownBody>{message.text}</MarkdownBody>
        </details>
        return <article key={message.id} aria-label={displayRole(message.role)} className={'message ' + (message.role === 'user' ? 'message-user' : '')}>
          {run?.endedAt && <Activity start={run.startedAt} end={run.endedAt} label={(run.actor ?? displayRole(run.role)) + ' · ' + copy.thought}
            calls={Array.from(calls.get(run.id)?.values() ?? [])} />}
          <MessageAttachments files={message.attachments} />
          {message.text && <><MarkdownBody>{message.text}</MarkdownBody><CopyMessage text={message.text} /></>}
        </article>
      })}
      {liveRuns.map(({ run, stream, waiting }) => <article key={run.id} className="message message-stream">
        <Activity start={run.startedAt} paused={waiting}
          label={(run.actor ?? displayRole(run.role)) + ' · ' + (waiting ? copy.waitingForAnswer : stream ? copy.streamInProgress : copy.discussionBusy.chat)}
          calls={Array.from(calls.get(run.id)?.values() ?? [])} />
        {stream && <MarkdownBody>{stream}</MarkdownBody>}
      </article>)}
      <Team task={task} />
      <FileChips task={task} active={active} />
      <div className="task-previews"><PreviewControls projectId={task.projectId} task={task} /></div>
    </div>
    <div className="composer-wrap">
      {scroll.control}
      {detail.question && <aside className="message message-stream" role="status">
        <header><strong>{displayRole(detail.question.role)}</strong><span className="live-indicator">{copy.waitingForAnswer}</span></header>
        <MarkdownBody>{detail.question.text}</MarkdownBody>
      </aside>}
      <ErrorBox error={mutation.error} />
      <PromptInput value={draft.text} files={draft.files} onFilesChange={setFiles} onValueChange={edit} onSubmit={submit} disabled={mutation.isPending}
        extra={!detail.question && <Button variant="ghost" type="button" className="task-mode" aria-pressed={questionOnly}
          disabled={isMerged(task) || task.status === 'ready'} title={questionOnly ? copy.consultHint : copy.taskSteer}
          onClick={() => setConsult(!questionOnly)}>{questionOnly ? copy.consult : copy.instruct}</Button>}
        label={copy.messageLabel} placeholder={detail.question ? copy.answerPlaceholder : questionOnly ? copy.consultHint : copy.taskSteer} />
      <SessionStatusBar stats={detail.stats} />
    </div>
  </section>
}
