import { WebSources } from '../web-access'
import { InlineMedia } from '../media/inline-media'
import { SessionWork } from './session-work'
import { localSignals } from './work-signals'
import { Button, IconButton } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, ChevronRight, FileText, X } from 'lucide-react'
import { Fragment, memo, useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { api } from '../../shared/api/client'
import type { BoardTask, MainDetail, ModelConnection } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading, MarkdownBody } from '../../shared/ui/ui'
import { PathMessage } from './path-tags'
import { clearDraft, messageBody, useDraft, type Draft } from './drafts'
import { MessageAttachments } from './attachments'
import { ThinkingLabel } from './activity-disclosure'
import { MainActivity } from './activity'
import { discussionFeedback } from './edit-timeline'
import { useSessionEdits, type EditHistory } from './session-edits'
import { SessionModel } from './session-model'
import { ContextPanel, useContextCommand, sessionMetrics } from './context-panel'
import { contextCopy } from './context-zh-CN'
import { SessionStatusBar } from './session-status-bar'
import { SuggestedPrompt } from '../runtime/chat/suggested-prompt'
import { contextCommands, referencesForSend, type ContextCommand } from '../runtime/chat/references'
import { SessionMemory } from '../resources/session-memory'
import { PreviewControls } from '../previews/PreviewControls'
import type { TaskTab } from '../workbench/workbench-state'
import { EditWorkspace, TaskChanges } from './task-changes'
import { ChatWindow } from './chat-window'
import { PlanScope, ProposalCard, ProposalPanel, type ProposalActions } from './proposal-review'
import { ScopeSummary } from './scope-summary'
import { conversationRows } from './plan-progress'
import { PlanProgressCard } from './plan-progress-card'
import { BrowserHandoff } from './browser-handoff'
import { CopyMessage, MessageViewport, useMessageScroll } from './message-controls'

type Operation = { action: 'messages' | 'queue'; body: Draft } |
  { action: Exclude<Parameters<typeof api.discuss>[1], 'messages' | 'queue'>; body: object }

type MainProps = {
  id: string
  tasks: BoardTask[]
  board: ReactNode
  taskPanelOpen: boolean
  onReviewOpen: () => void
  openLead: (id: string) => void
  awaiting: string[]
  openTask: (id: string, tab?: TaskTab) => void
  connections: ModelConnection[]
  openModels: () => void
}

// 只让实时正文订阅逐段变化的 stream，轮询仍以完整缓存为准。
function withoutStream(detail: MainDetail): MainDetail {
  if (!detail.activity) return detail
  const { stream: _stream, ...activity } = detail.activity
  return { ...detail, activity }
}

function LiveReply({ id, projectId, activity, busy }: {
  id: string
  projectId: string | null
  activity: NonNullable<MainDetail['activity']>
  busy: NonNullable<MainDetail['busy']>
}) {
  const { data: stream } = useQuery({
    queryKey: ['discussion', id],
    queryFn: ({ signal }) => api.discussion(id, signal),
    enabled: false,
    select: detail => detail.activity?.stream,
  })
  return <article className="message message-stream">
    <MainActivity activity={activity} text={stream ?? ''} label={activity.retry ?? (stream ? copy.streamInProgress : copy.discussionBusy[busy])} />
    <InlineMedia scope={{ projectId, sessionId: id }} entries={activity.trace} live />
  </article>
}

type ComposerProps = Omit<ComponentProps<typeof SuggestedPrompt<ContextCommand>>,
  'draft' | 'save' | 'clear' | 'onFilesChange' | 'onSubmit'> & { onSubmit: (draft: Draft) => void }

function MainComposer({ onSubmit, ...props }: ComposerProps) {
  const { draft, save, setFiles, clear } = useDraft(props.scope)
  return <SuggestedPrompt {...props} draft={draft} save={save} clear={clear}
    onFilesChange={setFiles} onSubmit={() => onSubmit(draft)} />
}

export function MainConversation({ id, tasks, openTask, openLead, awaiting, connections, openModels, board, taskPanelOpen, onReviewOpen }: MainProps) {
  const client = useQueryClient()
  const [command, onContext] = useContextCommand()
  const showContext = useCallback(() => onContext('context'), [onContext])
  const queryKey = ['discussion', id]
  const query = useQuery({ queryKey, select: withoutStream, queryFn: ({ signal }) => api.discussion(id, signal),
    refetchInterval: query => query.state.data?.busy ? 500 : 6000 })
  const [reviewId, setReviewId] = useState<string>()
  const [policy, setPolicy] = useState<{ id: string; approval: 'auto' | 'human' }>()
  const reviewTrigger = useRef<HTMLButtonElement>(null)
  const composer = useRef<HTMLDivElement>(null)
  const { messages, scope, proposal, busy, activity, queued = [] } = query.data ?? {}
  const { stopped, error } = discussionFeedback(query.data?.error)
  const otherPanel = !!board || taskPanelOpen
  useEffect(() => {
    if (otherPanel || reviewId !== proposal?.id) setReviewId(undefined)
  }, [otherPanel, reviewId, proposal?.id])
  const scroll = useMessageScroll([messages?.length, busy, activity?.total, error, scope?.id, proposal?.id].join('/'))
  const mutation = useMutation({
    mutationFn: async ({ action, body }: Operation) => {
      const input = action === 'messages' || action === 'queue'
        ? { ...await messageBody(body), references: referencesForSend(body) } : body
      return api.discuss(id, action, input)
    },
    onSuccess: async (detail, { action, body }) => {
      if (action === 'messages' || action === 'queue') clearDraft(id, body)
      if (action !== 'preferences') {
        setReviewId(undefined)
        scroll.jump()
      }
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, detail)
      void client.invalidateQueries({ queryKey: ['snapshot'] })
    },
    onError: () => void query.refetch(),
  })
  const edits = useSessionEdits({
    sessionId: id, projectId: query.data?.session.projectId ?? undefined,
    enabled: !!query.data?.session.projectId, messages, stopped, busy: !!busy || mutation.isPending,
    blocked: !!scope || !!proposal || !!queued.length || !!query.data?.browserHandoffId,
    send: text => mutation.mutate({ action: 'messages', body: { text, files: [] } }),
  })
  if (query.isPending) return <Loading label={copy.loadingSession} />
  if (!query.data || !messages) return <ErrorBox error={query.error} retry={() => void query.refetch()} />
  const pending = mutation.isPending || !!busy || edits.saving
  const projectId = query.data.session.projectId
  const submit = (draft: Draft) => {
    if (mutation.isPending || edits.saving || (!draft.text.trim() && !draft.files.length && !draft.paths?.length)) return
    if (!busy || busy === 'chat') mutation.mutate({ action: busy ? 'queue' : 'messages', body: draft })
  }
  const approval = proposal?.workspaceMode !== 'shared' && policy && policy.id === proposal?.id ? policy.approval : 'human'
  const review: ProposalActions | undefined = proposal && scope ? {
    scope, proposal, pending, approval,
    onApproval: approval => setPolicy({ id: proposal.id, approval }),
    confirm: () => mutation.mutate({ action: 'confirm', body: { proposalId: proposal.id, approval } }),
    replan: () => mutation.mutate({ action: 'plan', body: { scopeId: scope.id, draftId: proposal.id } }),
    adjust: () => {
      setReviewId(undefined)
      requestAnimationFrame(() => composer.current?.querySelector('textarea')?.focus())
    },
  } : undefined
  const reviewing = !!review && reviewId === review.proposal.id && !otherPanel
  const closeReview = () => {
    setReviewId(undefined)
    requestAnimationFrame(() => reviewTrigger.current?.focus())
  }
  return <ChatWindow board={board} review={reviewing && review
    ? <ProposalPanel key={review.proposal.id} review={review} error={mutation.error ?? query.error ?? error} close={closeReview} />
    : undefined}>
    <section className="conversation main-conversation" aria-label={copy.chatWindow}>
      <MessageViewport {...scroll.list} commands={{ id, projectId: projectId ?? undefined, planAttempts: edits.planAttempts,
        stopTurn: busy === 'chat' && !mutation.isPending ? () => mutation.mutate({ action: 'cancel', body: {} }) : undefined }}>
        {!messages.length && <h2 className="discussion-empty">{projectId ? copy.mainWelcome : copy.ungroupedWelcome}</h2>}
        <MainHistory session={query.data.session} messages={messages} tasks={tasks} edits={edits.history}
          awaiting={awaiting} openTask={openTask} openLead={openLead} />
        <SessionMemory key={id + messages.length} projectId={projectId} sessionId={id} busy={!!busy} onUpdate={scroll.follow} />
        {review ? <ProposalCard review={review} trigger={reviewTrigger} expanded={reviewing}
          reject={() => mutation.mutate({ action: 'reject', body: { version: review.proposal.id } })}
          open={() => {
            if (reviewing) return closeReview()
            onReviewOpen()
            setReviewId(review.proposal.id)
          }} />
        : scope && <section className="scope-review">
          <details key={scope.id} open>
            <summary><FileText size={16} /><strong>{scope.title}</strong>{scope.tasks && <span>{copy.planSize(scope.tasks.length)}</span>}<ChevronRight size={14} /></summary>
            <div className="scope-content">
              <ScopeSummary goal={scope.goal} criteria={scope.criteria} verification={copy.verificationMode[scope.verification ?? 'web']} />
              {scope.tasks && <PlanScope scope={scope} />}
            </div>
          </details>
          {!busy && <div className="scope-actions">
            <Button size="1" variant="ghost" color="gray" disabled={pending} onClick={() => mutation.mutate({ action: 'reject', body: { version: scope.id } })}>{copy.rejectProposal}</Button>
            <Button size="1" disabled={pending} onClick={() => mutation.mutate({ action: 'plan', body: { scopeId: scope.id } })}>{copy.planScope}</Button>
          </div>}
          {!busy && edits.workspaceMode && <small>{copy.scopeReviewHint[edits.workspaceMode]}</small>}
        </section>}
        {busy && (activity
          ? <EditWorkspace.Provider value={edits.live}><LiveReply id={id} projectId={projectId} activity={activity} busy={busy} /></EditWorkspace.Provider>
          : <ThinkingLabel>{copy.discussionBusy[busy]}</ThinkingLabel>)}
        {edits.summary}
      </MessageViewport>
      <div className="composer-wrap" ref={composer}>
        {scroll.control}
        <WebSources projectId={projectId} sessionId={id} refreshKey={messages.length + String(busy)} />
        <BrowserHandoff id={query.data.browserHandoffId} disabled={pending || queued.length > 0}
          resume={handoffId => mutation.mutate({ action: 'browser-resume', body: { handoffId } })} />
        <ErrorBox error={mutation.error ?? query.error ?? error} />
        {edits.approval}
        <SessionWork key={id} signals={projectId ? localSignals(tasks, awaiting, projectId, id) : []}
          busy={busy ? copy.discussionBusy[busy] : undefined} workers={edits.activeWorkers}
          open={item => item.answerSession ? openLead(item.id) : openTask(item.id, item.tab)} />
        {queued.length > 0 && <div className="queued-messages">
          {queued.map((item, i) => <div key={item.id}>
            <small>{copy.queued}</small>
            <span>{item.text ? <PathMessage text={item.text}>{body => body}</PathMessage> : item.attachments?.map(file => file.name).join(', ')}</span>
            {!busy && i === 0 && <Button size="1" variant="soft" disabled={pending} onClick={() => mutation.mutate({ action: 'queued', body: { queueId: item.id, action: 'resume' } })}>{copy.sendNext}</Button>}
            <IconButton variant="ghost" size="1" disabled={mutation.isPending} aria-label={copy.removeQueued}
              onClick={() => mutation.mutate({ action: 'queued', body: { queueId: item.id, action: 'discard' } })}><X size={14} /></IconButton>
          </div>)}
        </div>}
        <MainComposer privacyScope={{ projectId, sessionId: id }} autoFocus scope={id} onSubmit={submit}
          commands={contextCommands} onCommand={onContext}
          candidates={(kind, q, signal) => api.discussionCandidates(id, kind, q, signal)}
          queue={busy === 'chat'} ungrouped={projectId === null}
          accessControl={edits.accessControl}
          sessionModel={<SessionModel detail={query.data} connections={connections} disabled={pending} openModels={openModels}
            change={preferences => mutation.mutate({ action: 'preferences', body: preferences })} />}
          disabled={mutation.isPending || edits.saving} label={projectId ? copy.mainInput : copy.ungroupedInput} placeholder={proposal ? copy.adjustPlaceholder : projectId ? copy.mainPlaceholder : messages.length ? copy.continueChat : copy.ungroupedInput}
          onStop={busy ? () => mutation.mutate({ action: 'cancel', body: {} }) : undefined} />
        <SessionStatusBar stats={query.data.stats} onContext={showContext} />
        {command && <ContextPanel key={id} command={command} open={onContext}
          data={sessionMetrics(query.data)} busy={pending || !!queued.length}
          compact={signal => api.compact(id, signal)} refresh={() => void query.refetch()}>
          <SessionMemory projectId={projectId} sessionId={id} busy={!!busy} onUpdate={scroll.follow} empty={contextCopy.noMemory} />
        </ContextPanel>}
      </div>
    </section>
  </ChatWindow>
}

const MainHistory = memo(function MainHistory({ session, messages, edits, tasks, awaiting, openTask, openLead }:
  Pick<MainDetail, 'session' | 'messages'> & Pick<MainProps, 'tasks' | 'awaiting' | 'openTask' | 'openLead'> &
  { edits: EditHistory }) {
  const id = session.id
  const rows = conversationRows({ session, messages }, tasks)
  const grouped = new Set(rows.flatMap(row => row.group?.map(item => item.id) ?? []))
  const visibleTasks = new Map(tasks.map(task => [task.id, task]))
  const lastNotice = new Map(messages.filter(item => item.taskId).map(item => [item.taskId, item.id]))
  return rows.map(({ message, group, notices }) => {
    const edit = edits.get(message.id)
    const linkedTask = message.taskId ? visibleTasks.get(message.taskId) : undefined
    const task = linkedTask && lastNotice.get(linkedTask.id) === message.id ? linkedTask : undefined
    const [notice, ...details] = message.taskId ? message.text.split('\n') : []
    return <Fragment key={message.id}>
      {group && <PlanProgressCard tasks={group} notices={notices} awaiting={awaiting} openTask={openTask} openLead={openLead} />}
      {!notices && <article className={'message message-' + message.role}>
        <MessageAttachments files={message.attachments} />
        {message.activity && <EditWorkspace.Provider value={edit?.workspace}>
          <MainActivity activity={message.activity} text={message.taskId ? '' : message.text} label={copy.thought} end={message.createdAt} />
          <InlineMedia scope={{ projectId: session.projectId, sessionId: id }} entries={message.activity.trace} />
        </EditWorkspace.Provider>}
        {message.activity?.preview && <Button type="button" variant="soft" onClick={() => {
          window.dispatchEvent(new CustomEvent('preview-request', { detail: { sessionId: id, ...message.activity?.preview } }))
        }}>{copy.previewActions[message.activity.preview.action]}</Button>}
        {message.taskId ? <>
          <div className="task-previews">
            {linkedTask ? <Button type="button" size="1" variant="ghost" className="task-link" onClick={() => openTask(linkedTask.id)}>
              {notice || copy.taskSections}<ArrowUpRight size={14} /></Button> : <span>{notice}</span>}
            {task && (!grouped.has(task.id) || awaiting.includes(task.id)) && <Button type="button" size="1" variant="ghost" onClick={() => openLead(task.id)}>
              {awaiting.includes(task.id) ? copy.answerTask : copy.openTaskSession}</Button>}
            {task && <PreviewControls projectId={task.projectId} task={task} />}
          </div>
          {task && !grouped.has(task.id) && <TaskChanges task={task} />}
          {details.length > 0 && <MarkdownBody>{details.join('\n')}</MarkdownBody>}
        </> : message.text && <>{!message.activity && (message.role === 'user'
          ? <PathMessage text={message.text}>{body => <MarkdownBody>{body}</MarkdownBody>}</PathMessage>
          : <MarkdownBody reply={message.role === 'assistant'}>{message.text}</MarkdownBody>)}<CopyMessage text={message.text} /></>}
      </article>}
      {edit?.changes}
    </Fragment>
  })
})
