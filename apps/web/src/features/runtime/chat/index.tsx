import { useEffect, useState } from 'react'
import { Button } from '@radix-ui/themes'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { ChatSession, ReplyActivity, Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineEvent, EngineProject } from '../../../engine'
import { ErrorBox, Loading, MarkdownBody } from '../../../shared/ui/ui'
import { copy } from '../../../shared/i18n/zh-CN'
import { Composer } from './composer'
import { MessagePreview } from '../prototype'
import { ContextPanel, ContextTrigger, useContextCommand } from '../../session/context-panel'
import { SessionMemory, Records } from '../task/memory-records'
import { ReplyLog, AttachmentItem } from './transcript'
import { referencesForSend } from './references'
import { CopyMessage, MessageViewport, useMessageScroll } from '../../session/message-controls'
import { messageBody } from '../../session/drafts'
import { Answer, MemoryCard, ProposalCard } from './cards'
import { chat } from './zh-CN'
import '../../session/session.css'
import './chat.css'

type Props = {
  project: EngineProject
  snapshot: Snapshot
  sessionId: string
  model?: string
  refresh: () => void
  messageId?: string
  onNew: () => void
  onModel: () => void
  onSession: (id: string) => void
  onTask: (id: string, revision?: number) => void
}

type Listener = (event: EngineEvent) => void
const listeners = new WeakMap<EngineProject, Set<Listener>>()

export function publishChatEvent(project: EngineProject, event: EngineEvent) {
  listeners.get(project)?.forEach(listener => listener(event))
}

function useReply(project: EngineProject, id: string) {
  const [activity, setActivity] = useState<ReplyActivity>()
  const [stream, setStream] = useState({ id: '', text: '' })
  useEffect(() => {
    const handlers = listeners.get(project) ?? new Set<Listener>()
    listeners.set(project, handlers)
    const handle: Listener = event => {
      if (event.type === 'reply_activity' && event.data.sessionId === id) setActivity(event.data)
      if (event.type !== 'delta' || event.data.sessionId !== id) return
      const delta = event.data
      const segment = delta.segment?.id ?? delta.actorId
      setStream(current => ({
        id: segment,
        text: delta.snapshot || current.id !== segment ? delta.text : current.text + delta.text,
      }))
    }
    handlers.add(handle)
    return () => { handlers.delete(handle) }
  }, [project, id])
  return { activity, stream }
}

export function RuntimeChat(props: Props) {
  const session = props.snapshot.sessions.find(item => item.id === props.sessionId)
  return session ? <Conversation key={JSON.stringify([props.project.id, props.project.runtimeId, session.id])} {...props} session={session} /> : null
}

function Conversation({ project, snapshot, sessionId, refresh, onTask, session, messageId, model, onSession, onNew, onModel }: Props & { session: ChatSession }) {
  const client = project.session(sessionId)
  const [command, onContext] = useContextCommand()
  const main = session.target === 'main'
  const role = main ? 'Main' : 'TaskLead'
  const busy = snapshot.busySessionIds.includes(sessionId)
  const running = !!session.taskId && snapshot.tasks.some(task => task.id === session.taskId && task.status === 'running')
  const draftKey = 'runtime/' + project.id + '/' + sessionId
  const { activity, stream } = useReply(project, sessionId)
  const context = useQuery({
    queryKey: ['session-context', project.runtimeId, draftKey, busy, session.updatedAt],
    queryFn: ({ signal }) => client.context(signal),
    refetchInterval: busy ? 5000 : false,
    gcTime: 0,
  })
  const records = useQuery({
    queryKey: ['context-memory', project.runtimeId, draftKey],
    queryFn: ({ signal }) => session.taskId ? project.memory.taskRecords(session.taskId, signal) : project.memory.sessionRecords(sessionId, signal),
    enabled: command === 'memory',
    gcTime: 0,
  })
  const history = useQuery({
    queryKey: ['engine-messages', project.runtimeId, draftKey],
    queryFn: ({ signal }) => client.messages(signal),
  })
  const memory = useQuery({
    queryKey: ['engine-memory-proposals', project.runtimeId, draftKey],
    enabled: main,
    queryFn: ({ signal }) => project.memory.proposals(sessionId, signal),
  })
  const { refetch: reload } = history
  const { refetch: reloadMemory } = memory
  // 结束信号可能早于历史消息。等本次刷新完成再撤下流式正文，避免列表临时缩短。
  const [keepReply, setKeepReply] = useState(busy)
  useEffect(() => {
    let current = true
    if (busy) setKeepReply(true)
    void reload().then(() => {
      if (current && !busy) setKeepReply(false)
    })
    if (main) void reloadMemory()
    return () => { current = false }
  }, [snapshot.lastSeq, session.updatedAt, busy, main, reload, reloadMemory])

  const action = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSettled: () => {
      refresh()
      void reload()
      if (main) void reloadMemory()
    },
  })
  const pending = action.isPending
  const run = (operation: () => Promise<unknown>) => {
    if (!pending) action.mutate(operation)
  }
  const messages = project.history.orderChatHistory(history.data ?? [])
  const taskLinks = new Map(messages.filter(item => item.taskId).map(item => [item.taskId, item.id]))
  const proposals = memory.data?.filter(item => item.status === 'pending') ?? []
  const live = (busy || keepReply) && !!stream.text && !messages.some(message => message.id === stream.id) &&
    (!activity?.segment || activity.segment.id === stream.id)
  const found = !!messageId && messages.some(item => item.id === messageId)
  const scroll = useMessageScroll(
    [messages.length, stream.text.length, busy, live, proposals.length, session.pendingQuestionId].join('/'),
    found ? 'runtime-message-' + messageId : undefined,
  )
  return <section className="conversation runtime-chat" aria-label={chat.receiver(role)}>
    <MessageViewport {...scroll.list}>
      {main && <SessionMemory project={project} sessionId={sessionId} />}
      {history.isPending ? <Loading label={copy.loadingSession} /> : main && !messages.length && !history.error &&
        <h2 className="discussion-empty">{copy.mainWelcome}</h2>}
      <ErrorBox error={history.error} retry={() => void reload()} />
      {messages.map(message => {
        const proposal = message.role === 'assistant' && message.proposal
        const progress = message.replyActivity
        return <article id={'runtime-message-' + message.id} className={'message message-' + message.role} key={message.id}>
          {message.role !== 'user' && <header>{message.role === 'system' ? chat.system : role}</header>}
          {progress && <ReplyLog activity={progress} />}
          {message.content && <><MarkdownBody>{message.content}</MarkdownBody><CopyMessage text={message.content} /></>}
          {!!message.attachments.length && <div className="attachment-list">
            {message.attachments.map(file => <AttachmentItem project={project} file={file} key={file.id} />)}
          </div>}
          {message.preview && <MessagePreview project={project} message={message} />}
          {message.question && session.pendingQuestionId !== message.id && message.question.description &&
            <MarkdownBody>{message.question.description}</MarkdownBody>}
          {message.question && session.pendingQuestionId === message.id && <fieldset disabled={pending}>
            <Answer question={message.question} draftKey={draftKey + '/' + message.id}
              answer={(optionIds, text, reset) => run(async () => {
                await client.answer({ questionId: message.id, optionIds, text })
                reset()
              })} />
          </fieldset>}
          {proposal && <fieldset disabled={pending}>
            <ProposalCard project={project} sessionId={sessionId} proposal={proposal}
              pending={session.pendingProposal?.id === proposal.id}
              decide={(decision, approval) => run(() => client.confirm({ proposalId: proposal.id, action: decision, approval }))} />
          </fieldset>}
          {main && message.taskId && (message.reviewAttention || taskLinks.get(message.taskId) === message.id) &&
            <div><Button variant="soft" size="1" onClick={() => onTask(message.taskId!, message.reviewAttention?.revision)}>
              {message.reviewAttention ? chat.review(message.reviewAttention.revision) : chat.task}
            </Button></div>}
        </article>
      })}
      {(busy || live) && <article className="message">
        <header role="status">{role}{busy && ' · ' + chat.busy}</header>
        {busy && activity?.status === 'running' && <ReplyLog activity={activity} />}
        {live && <MarkdownBody>{stream.text}</MarkdownBody>}
      </article>}
      <ErrorBox error={memory.error} retry={() => void reloadMemory()} />
      {proposals.map(item => <fieldset key={item.id} disabled={pending}>
        <MemoryCard proposal={item} decide={accept => run(() => project.memory.decide(sessionId, item.id, accept))} />
      </fieldset>)}
    </MessageViewport>
    <div className="composer-wrap">
      {scroll.control}
      <ErrorBox error={action.error} />
      <Composer onContext={onContext} project={project} snapshot={snapshot} draftKey={draftKey} session={session} model={model}
        running={running} pending={pending} onSession={onSession} onNew={onNew} onModel={onModel}
        onStop={busy || running ? () => run(client.stop) : undefined}
        send={(draft, clear) => run(async () => {
          const body = await messageBody(draft)
          await client.send({
            content: body.text, references: referencesForSend(draft),
            attachments: body.attachments.map((file, i) => ({ ...file, mimeType: draft.files[i].type })),
          })
          clear()
        })} />
      <ContextTrigger data={context.data} open={onContext} />
      {command && <ContextPanel command={command} open={onContext} data={context.data} error={context.error}
        busy={pending || busy || running} compact={client.compact} refresh={() => { void context.refetch(); refresh() }}>
        {records.error ? <ErrorBox error={records.error} retry={() => void records.refetch()} />
          : records.data ? <Records data={records.data} /> : <Loading label={copy.loading} />}
      </ContextPanel>}
    </div>
  </section>
}
