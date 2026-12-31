import { Button } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ClipboardList, MessageSquare, Square } from 'lucide-react'
import { useMemo, useRef } from 'react'
import { messageBody, useDraft, type Draft } from './drafts'
import { MessageAttachments } from './attachments'
import { api } from '../../shared/api/client'
import { useTask, useTaskAction } from '../../shared/api/tasks'
import { copy, displayRole } from '../../shared/i18n/zh-CN'
import { activeStatuses, type Detail } from '../../shared/api/types'
import { BoardStatusBadge, TrashTaskButton } from '../task-board/task-card'
import { Empty, ErrorBox, Loading, MarkdownBody } from '../../shared/ui/ui'
import { ActivityReply, callsByRun } from './activity'
import { RequestChanges } from '../task-detail/request-changes'
import { Team } from '../task-detail/coordination'
import { TaskChanges, TaskWorkspace } from './task-changes'
import { PreviewControls } from '../previews/PreviewControls'
import { CopyMessage, MessageViewport, useMessageScroll } from './message-controls'
import { PromptInput } from './prompt-input'
import { PathMessage } from './path-tags'
import { SessionStatusBar } from './session-status-bar'
import { liveOutput, taskProgress } from './live-output'

export function Conversation({ id, openDetails, onOrigin }: { id: string; openDetails: () => void; onOrigin?: () => void }) {
  const detail = useTask(id)
  if (detail.isPending) return <Loading label={copy.loadingSession} />
  if (!detail.data) return <ErrorBox error={detail.error} retry={() => void detail.refetch()} />
  return <ConversationBody key={detail.data.task.goalVersion ?? 1} detail={detail.data} openDetails={openDetails} onOrigin={onOrigin} />
}

function ConversationBody({ detail, openDetails, onOrigin }: { detail: Detail; openDetails: () => void; onOrigin?: () => void }) {
  const { task, runs, events, messages } = detail
  const client = useQueryClient()
  const action = useTaskAction(task.id)
  const consulting = runs.some(run => run.questionOnly && run.status === 'running')
  const stopConsult = useMutation({
    mutationFn: () => api.cancelConsultation(task),
    onSettled: () => client.invalidateQueries({ queryKey: ['task', task.id] }),
  })
  const scroll = useMessageScroll([messages.length, events.at(-1)?.seq, detail.question?.id].join('/'))
  const active = activeStatuses.includes(task.status)
  const workspace = useMemo(() => ({ task }), [task])
  const { calls, prefixes } = useMemo(() => {
    const { positions, prefixes } = taskProgress(events)
    return { calls: callsByRun(events, positions), prefixes }
  }, [events])
  const runsById = useMemo(() => new Map(runs.map(run => [run.id, run])), [runs])
  const liveRuns = useMemo(() => {
    return runs.filter(run => !run.workerId && !run.endedAt && run.status === 'running').map(run => {
      return { run, ...liveOutput(events, run), waiting: detail.question?.runId === run.id }
    })
  }, [events, runs, detail.question?.runId])

  const current = messages.filter(m => (m.goalVersion ?? 1) === (task.goalVersion ?? 1))
  const history = messages.filter(m => (m.goalVersion ?? 1) !== (task.goalVersion ?? 1))

  return <section className="conversation" aria-label={copy.taskMessages}>
    <div className="session-tools">
      <BoardStatusBadge task={task} awaitingAnswer={!!detail.question} />
      {onOrigin && <Button type="button" size="1" variant="ghost" onClick={onOrigin}>{copy.originMain}</Button>}
      <Button type="button" variant="ghost" size="1" onClick={openDetails}><ClipboardList size={14} />{copy.taskSections}</Button>
      <TrashTaskButton id={task.id} disabled={action.isPending || stopConsult.isPending} />
      <RequestChanges detail={detail} source="task_chat" />
      {active && task.status !== 'cancelling' && <Button type="button" variant="ghost" color="red" size="1" disabled={action.isPending} onClick={() => action.mutate({ name: 'cancel', goalVersion: task.goalVersion ?? 1 })}><Square size={12} />{copy.stop}</Button>}
      {consulting && <Button size="1" variant="ghost" disabled={stopConsult.isPending} onClick={() => stopConsult.mutate()}>{copy.stopConsult}</Button>}
    </div>
    <ErrorBox error={action.error ?? stopConsult.error} />
    <TaskWorkspace.Provider value={workspace}>
      <MessageViewport {...scroll.list} commands={{ id: task.id, task: true }}>
        {history.length > 0 && <details className="goal-messages">
          <summary>{copy.previousMessages}</summary>
          {history.map(message => <article key={message.id}>
            <small>{copy.goalVersion(message.goalVersion ?? 1)} · {displayRole(message.role)}</small>
            <MessageAttachments files={message.attachments} />
            {message.role === 'user' ? <PathMessage text={message.text}>{body => <MarkdownBody>{body}</MarkdownBody>}</PathMessage>
              : <MarkdownBody reply>{message.text}</MarkdownBody>}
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
            {run?.endedAt && <ActivityReply text={(prefixes.get(run.id) ?? '') + message.text} start={run.startedAt} end={run.endedAt} label={(run.actor ?? displayRole(run.role)) + ' · ' + copy.thought}
              calls={Array.from(calls.get(run.id)?.values() ?? [])} />}
            <MessageAttachments files={message.attachments} />
            {message.text && <>{!run?.endedAt && (message.role === 'user'
              ? <PathMessage text={message.text}>{body => <MarkdownBody>{body}</MarkdownBody>}</PathMessage>
              : <MarkdownBody reply>{message.text}</MarkdownBody>)}<CopyMessage text={message.text} /></>}
          </article>
        })}
        {liveRuns.map(({ run, stream, waiting, retry }) => <article key={run.id} className="message message-stream">
          <ActivityReply text={stream} start={run.startedAt} paused={waiting}
            label={waiting ? copy.waitingForAnswer : retry ?? (stream ? copy.streamInProgress : copy.discussionBusy.chat)}
            calls={Array.from(calls.get(run.id)?.values() ?? [])} />
        </article>)}
        <Team task={task} results={detail.workerResults} />
        <TaskChanges task={task} />
        <div className="task-previews"><PreviewControls projectId={task.projectId} task={task} /></div>
      </MessageViewport>
    </TaskWorkspace.Provider>
    <div className="composer-wrap">
      {scroll.control}
      {detail.question && <TaskAnswer key={detail.question.id} task={task} question={detail.question} onSubmit={scroll.jump} />}
      <SessionStatusBar stats={detail.stats} />
    </div>
  </section>
}

function TaskAnswer({ task, question, onSubmit }: {
  task: Detail['task']; question: NonNullable<Detail['question']>; onSubmit: () => void
}) {
  const client = useQueryClient()
  const { draft, edit, setFiles, save, clear } = useDraft(task.id + '/' + (task.goalVersion ?? 1) + '/' + question.id)
  const submitting = useRef(false)
  const mutation = useMutation({
    mutationFn: async (sent: Draft) => api.message(task.id, {
      ...await messageBody(sent), goalVersion: task.goalVersion ?? 1, questionId: question.id, questionOnly: false,
    }),
    onSuccess: async (_, sent) => {
      clear(sent)
      await client.invalidateQueries({ queryKey: ['task', task.id] })
    },
    onSettled: () => { submitting.current = false },
  })

  function submit() {
    if ((!draft.text.trim() && !draft.files.length && !draft.paths?.length) || submitting.current) return
    onSubmit()
    submitting.current = true
    mutation.mutate(draft)
  }

  return <>
    <aside className="message message-stream" role="status">
      <header><strong>{displayRole(question.role)}</strong><span className="live-indicator">{copy.waitingForAnswer}</span></header>
      <MarkdownBody>{question.text}</MarkdownBody>
    </aside>
    <ErrorBox error={mutation.error} />
    <PromptInput key={question.id} value={draft.text} files={draft.files} onFilesChange={setFiles} onValueChange={edit}
      paths={draft.paths} onPathsChange={paths => save({ ...draft, paths })}
      onSubmit={submit} disabled={mutation.isPending} label={copy.answerTask} placeholder={copy.answerPlaceholder} />
  </>
}
