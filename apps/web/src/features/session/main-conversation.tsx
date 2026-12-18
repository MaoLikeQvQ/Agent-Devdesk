import { Button, Checkbox, IconButton, Text } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, ChevronDown, ChevronRight, FileText, X } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../shared/api/client'
import type { MainDetail, ModelConnection, Task } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading, MarkdownBody, Modal } from '../../shared/ui/ui'
import { messageBody, useDraft, type Draft } from './drafts'
import { MessageAttachments } from './attachments'
import { MainActivity } from './activity'
import { SessionAccessMode, useSessionApprovalMode } from './access-mode'
import { SessionModel } from './session-model'
import { ContextPanel, useContextCommand, sessionMetrics } from './context-panel'
import { contextCopy } from './context-zh-CN'
import { SessionStatusBar } from './session-status-bar'
import { SuggestedPrompt } from '../runtime/chat/suggested-prompt'
import { contextCommands, referencesForSend } from '../runtime/chat/references'
import { SessionMemory } from '../resources/session-memory'
import { PreviewControls } from '../previews/PreviewControls'
import { CopyMessage, MessageViewport, useMessageScroll } from './message-controls'

type Operation = { action: 'messages' | 'queue'; body: Draft } |
  { action: Exclude<Parameters<typeof api.discuss>[1], 'messages' | 'queue'>; body: object }

export function MainConversation({ id, tasks, openTask, openLead, awaiting, connections, openModels }: {
  id: string
  tasks: Task[]
  openLead: (id: string) => void
  awaiting: string[]
  openTask: (id: string) => void
  connections: ModelConnection[]
  openModels: () => void
}) {
  const client = useQueryClient()
  const [command, onContext] = useContextCommand()
  const queryKey = ['discussion', id]
  const query = useQuery({ queryKey, queryFn: ({ signal }) => api.discussion(id, signal),
    refetchInterval: query => query.state.data?.busy ? 500 : 6000 })
  const { draft, save, setFiles, clear } = useDraft(id)
  const [approvalMode, setApprovalMode] = useSessionApprovalMode(id)
  const [review, setReview] = useState<string>()
  const { messages, scope, proposal, busy, activity, error, queued = [] } = query.data ?? {}
  const scroll = useMessageScroll([messages?.length, busy, activity?.total, activity?.stream?.length, error, scope?.id, proposal?.id].join('/'))
  const mutation = useMutation({
    mutationFn: async ({ action, body }: Operation) => {
      const input = action === 'messages' || action === 'queue'
        ? { ...await messageBody(body), references: referencesForSend(body) } : body
      return api.discuss(id, action, input)
    },
    onSuccess: async (detail, { action, body }) => {
      if (action === 'messages' || action === 'queue') clear(body)
      setReview(undefined)
      if (action !== 'preferences') scroll.jump()
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, detail)
      void client.invalidateQueries({ queryKey: ['snapshot'] })
    },
    onError: () => void query.refetch(),
  })
  if (query.isPending) return <Loading label={copy.loadingSession} />
  if (!query.data || !messages) return <ErrorBox error={query.error} retry={() => void query.refetch()} />
  const pending = mutation.isPending || !!busy
  const projectId = query.data.session.projectId
  const submit = () => {
    if (mutation.isPending || (!draft.text.trim() && !draft.files.length)) return
    if (!busy || busy === 'chat') mutation.mutate({ action: busy ? 'queue' : 'messages', body: draft })
  }
  const lastNotice = new Map(messages.filter(item => item.taskId).map(item => [item.taskId, item.id]))
  return <section className="conversation main-conversation" aria-label={copy.chatWindow}>
    <MessageViewport {...scroll.list}>
      {!messages.length && <h2 className="discussion-empty">{projectId ? copy.mainWelcome : copy.ungroupedWelcome}</h2>}
      {messages.map(message => {
        const task = message.taskId && lastNotice.get(message.taskId) === message.id
          ? tasks.find(task => task.id === message.taskId) : undefined
        const [notice, ...details] = message.taskId ? message.text.split('\n') : []
        return <article className={'message message-' + message.role} key={message.id}>
          <MessageAttachments files={message.attachments} />
          {message.activity && <MainActivity activity={message.activity} label={copy.thought} end={message.createdAt} />}
          {message.activity?.preview && <Button type="button" variant="soft" onClick={() => {
            window.dispatchEvent(new CustomEvent('preview-request', { detail: { sessionId: id, ...message.activity?.preview } }))
          }}>{copy.previewActions[message.activity.preview.action]}</Button>}
          {message.taskId ? <>
            <div className="task-previews">
              <Button type="button" size="1" variant="ghost" className="task-link" onClick={() => openTask(message.taskId!)}>
                {notice || copy.taskSections}<ArrowUpRight size={14} /></Button>
              {task && <Button type="button" size="1" variant="ghost" onClick={() => openLead(task.id)}>
                {awaiting.includes(task.id) ? copy.answerTask : copy.taskChat}</Button>}
              {task && <PreviewControls projectId={task.projectId} task={task} />}
            </div>
            {details.length > 0 && <MarkdownBody>{details.join('\n')}</MarkdownBody>}
          </> : message.text && <><MarkdownBody>{message.text}</MarkdownBody><CopyMessage text={message.text} /></>}
        </article>
      })}
      {projectId && <SessionMemory key={id + messages.length} projectId={projectId} sessionId={id} busy={!!busy} onUpdate={scroll.follow} />}
      {scope && <section className="scope-review">
        <details key={scope.id}>
          <summary><FileText size={16} /><strong>{scope.title}</strong><span>{copy.criteriaCount(scope.criteria.length)}</span><ChevronRight size={14} /></summary>
          <div className="scope-content">
            <MarkdownBody>{scope.goal}</MarkdownBody>
            <ul>{scope.criteria.map((text, index) => <li key={index}>{text}</li>)}</ul>
            {proposal && <MarkdownBody>{proposal.summary}</MarkdownBody>}
          </div>
        </details>
        {!busy && <div className="scope-actions">
          <Button size="1" variant="ghost" color="gray" disabled={pending} onClick={() => mutation.mutate({ action: 'reject', body: { version: (proposal ?? scope).id } })}>{copy.rejectProposal}</Button>
          {proposal ? <Button size="1" disabled={pending} onClick={() => setReview(proposal.id)}>{copy.viewProposal}</Button>
            : <Button size="1" disabled={pending} onClick={() => mutation.mutate({ action: 'plan', body: { scopeId: scope.id } })}>{copy.planScope}</Button>}
        </div>}
        {proposal && !busy && <small>{copy.reviseScope}</small>}
      </section>}
      {busy && (activity ? <article className="message message-stream">
        <MainActivity activity={activity} label={activity.stream ? copy.streamInProgress : copy.discussionBusy[busy]} />
        {activity.stream && <MarkdownBody>{activity.stream}</MarkdownBody>}
      </article> : <Loading label={copy.discussionBusy[busy]} />)}
    </MessageViewport>
    <div className="composer-wrap">
      {scroll.control}
      <ErrorBox error={mutation.error ?? query.error ?? error} />
      {queued.length > 0 && <div className="queued-messages">
        {queued.map((item, i) => <div key={item.id}>
          <small>{copy.queued}</small>
          <span>{item.text || item.attachments?.map(file => file.name).join(', ')}</span>
          {!busy && i === 0 && <Button size="1" variant="soft" disabled={pending} onClick={() => mutation.mutate({ action: 'queued', body: { queueId: item.id, action: 'resume' } })}>{copy.sendNext}</Button>}
          <IconButton variant="ghost" size="1" disabled={mutation.isPending} aria-label={copy.removeQueued}
            onClick={() => mutation.mutate({ action: 'queued', body: { queueId: item.id, action: 'discard' } })}><X size={14} /></IconButton>
        </div>)}
      </div>}
      <SuggestedPrompt autoFocus draft={draft} save={save} clear={clear} scope={id} onFilesChange={setFiles} onSubmit={submit}
        commands={contextCommands} onCommand={onContext}
        candidates={(kind, q, signal) => api.discussionCandidates(id, kind, q, signal)}
        queue={busy === 'chat'} ungrouped={projectId === null}
        accessControl={<SessionAccessMode value={approvalMode} onChange={setApprovalMode} disabled={pending} />}
        sessionModel={<SessionModel detail={query.data} connections={connections} disabled={pending} openModels={openModels}
          change={preferences => mutation.mutate({ action: 'preferences', body: preferences })} />}
        disabled={mutation.isPending} label={projectId ? copy.mainInput : copy.ungroupedInput} placeholder={projectId ? copy.mainPlaceholder : messages.length ? copy.continueChat : copy.ungroupedInput}
        onStop={busy ? () => mutation.mutate({ action: 'cancel', body: {} }) : undefined} />
      <SessionStatusBar stats={query.data.stats} onContext={() => onContext('context')} />
      {command && <ContextPanel key={id} command={command} open={onContext}
        data={sessionMetrics(query.data)} busy={pending || !!queued.length}
        compact={signal => api.compact(id, signal)} refresh={() => void query.refetch()}>
        {projectId ? <SessionMemory projectId={projectId} sessionId={id} busy={!!busy} onUpdate={scroll.follow} empty={contextCopy.noMemory} />
          : <p>{contextCopy.noProject}</p>}
      </ContextPanel>}
    </div>
    {proposal && scope && review === proposal.id && <ProposalReview title={scope.title} proposal={proposal} pending={pending} error={mutation.error}
      defaultManual={approvalMode !== 'full'}
      replan={() => mutation.mutate({ action: 'plan', body: { scopeId: scope.id, draftId: proposal.id } })}
      close={() => setReview(undefined)} confirm={(approval) => mutation.mutate({ action: 'confirm', body: { proposalId: proposal.id, approval } })} />}
  </section>
}

function ProposalReview({ title, proposal, pending, error, defaultManual, confirm, replan, close }: {
  title: string; proposal: NonNullable<MainDetail['proposal']>; pending: boolean; error: unknown; defaultManual: boolean
  replan: () => void
  confirm: (approval: 'auto' | 'human') => void; close: () => void
}) {
  const target = proposal.baseSha ? proposal.targetBranch : undefined
  const [manual, setManual] = useState(defaultManual)
  return <Modal title={title} onClose={close}>
    <form className="form-stack proposal-review" onSubmit={event => {
      event.preventDefault()
      if (!target) return
      if (!pending) confirm(manual ? 'human' : 'auto')
    }}>
      {target ? <code>{copy.branch} · {proposal.targetBranch} · {proposal.baseSha?.slice(0, 8)}</code> : <Text size="2">{copy.missingTarget}</Text>}
      {proposal.files.map(file => <details key={file.path} className="form-details" open={file.path === 'proposal.md' || file.path === 'tasks.md'}>
        <summary>{file.path}<ChevronDown size={15} /></summary>
        {file.path.endsWith('.md') ? <MarkdownBody>{file.content}</MarkdownBody> : <pre>{file.content}</pre>}
      </details>)}
      {target && <>
        <small>{copy.verificationMode[proposal.verification ?? 'web']} · {copy.agentVerificationSetup}</small>
        <Text as="label" size="2" weight="medium">
          <Checkbox mr="2" checked={manual} disabled={pending} onCheckedChange={value => setManual(value === true)} />
          {copy.manualApproval}
        </Text>
        <Text size="2" aria-live="polite">{(manual ? copy.manualApprovalHint : copy.autoApprovalHint)(target)}</Text>
      </>}
      <ErrorBox error={error} />
      <div className="dialog-actions">
        <Button type="button" color="gray" variant="soft" onClick={close}>{copy.cancel}</Button>
        {target ? <Button type="submit" disabled={pending}>{manual ? copy.createExecute : copy.automaticExecute}</Button>
          : <Button type="button" disabled={pending} onClick={replan}>{copy.replanFromGit}</Button>}
      </div>
    </form>
  </Modal>
}
