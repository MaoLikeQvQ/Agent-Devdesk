import { WebSources } from '../../web-access'
import { InlineMedia } from '../../media/inline-media'
import { SessionWork } from '../../session/session-work'
import { engineSignals } from '../../session/work-signals'
import { workText } from '../../session/work-signals-zh-CN'
import { Fragment, memo, useEffect, useMemo, useState } from 'react'
import { Button } from '@radix-ui/themes'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { ChatSession, Message, ReplyActivity, Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineEvent, EngineProject } from '../../../engine'
import { ErrorBox, Loading, MarkdownBody } from '../../../shared/ui/ui'
import { copy } from '../../../shared/i18n/zh-CN'
import { Composer } from './composer'
import { MessagePreview } from '../prototype'
import { ContextPanel, ContextTrigger, useContextCommand } from '../../session/context-panel'
import { SessionMemory, Records } from '../task/memory-records'
import { EditWorkspace, TaskChanges, TaskWorkspace } from '../../session/task-changes'
import { useSessionEdits } from '../../session/session-edits'
import { SessionActivity } from '../../session/session-trace'
import { replyPositions } from './reply-timeline'
import { ThinkingLabel } from '../../session/activity-disclosure'
import { ReplyLog, AttachmentItem } from './transcript'
import { replyBuffer, type LiveReplyState } from './reply-buffer'
import { referencesForSend } from './references'
import { BrowserHandoff } from '../../session/browser-handoff'
import { CopyMessage, MessageViewport, useMessageScroll } from '../../session/message-controls'
import { messageBody } from '../../session/drafts'
import { PathMessage } from '../../session/path-tags'
import { Answer, MemoryCard, ProposalCard } from './cards'
import { chat } from './zh-CN'
import '../../session/session.css'
import './chat.css'

type Props = {
  project: EngineProject
  snapshot: Snapshot
  sessionId: string
  model?: string | null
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

// 工具状态更新时跳过历史正文，包括用户路径解析与复制控件。
const SavedBody = memo(function SavedBody({ role, text }: { role: Message['role']; text: string }) {
  return <>{role === 'user'
    ? <PathMessage text={text}>{body => <MarkdownBody>{body}</MarkdownBody>}</PathMessage>
    : <MarkdownBody reply={role === 'assistant'}>{text}</MarkdownBody>}<CopyMessage text={text} /></>
})

type ReplyUpdates = { activity?: ReplyActivity; messages: Message[] }

function LiveReply({ project, sessionId, role, busy, keepReply, saved, onActivity }: {
  onActivity: React.Dispatch<React.SetStateAction<ReplyUpdates>>
  project: EngineProject
  sessionId: string
  role: string
  busy: boolean
  keepReply: boolean
  saved: ReadonlySet<string>
}) {
  const [{ activity, id, text, writing }, setReply] = useState<LiveReplyState>({ id: '', text: '' })
  useEffect(() => {
    const handlers = listeners.get(project) ?? new Set<Listener>()
    listeners.set(project, handlers)
    const buffer = replyBuffer(sessionId, setReply)
    // Update history only on tool or message boundaries. Token deltas stay
    // in this child so the surrounding transcript does not render per token.
    const receive = (event: EngineEvent) => {
      if (buffer.receive(event) === false || event.type !== 'reply_activity' || event.data.sessionId !== sessionId) return
      const activity = event.data
      onActivity(current => {
        const previous = current.activity?.id === activity.id ? current.messages : []
        const messages = activity.message ? project.history.mergeChatHistory(previous, [activity.message]) : previous
        return { activity, messages }
      })
    }
    handlers.add(receive)
    return () => {
      handlers.delete(receive)
      buffer.cancel()
    }
  }, [project, sessionId, onActivity])
  const live = (busy || keepReply) && !!text && !saved.has(id) &&
    (!activity?.segment || activity.segment.id === id)
  const positioned = activity?.firstMessageId && saved.has(activity.firstMessageId)
  if (busy && positioned && !live && activity.status === 'running') {
    const latest = activity.events.at(-1)?.kind
    if (latest === 'model_waiting') return <ThinkingLabel>{chat.progress.model_waiting}</ThinkingLabel>
    if (latest === 'tool_end' || latest === 'tool_error' || latest === 'model_recovered')
      return <ThinkingLabel>{copy.discussionBusy.chat}</ThinkingLabel>
    return null
  }
  if ((!busy || positioned || (activity && activity.status !== 'running')) && !live) return null
  return <article className="message">
    <header>{role}</header>
    {busy && !positioned && (activity?.status === 'running' ? <ReplyLog key={activity.id} project={project} activity={activity} writing={live && writing} />
      : !live && !activity && <ThinkingLabel>{copy.discussionBusy.chat}</ThinkingLabel>)}
    {live && <MarkdownBody reply key={id} streaming>{text}</MarkdownBody>}
  </article>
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
  const task = snapshot.tasks.find(item => item.id === session.taskId)
  const workspace = useMemo(() => task ? { task, project } : null, [task, project])
  const running = task?.status === 'running'
  const draftKey = 'runtime/' + project.id + '/' + sessionId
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
  const [updates, setUpdates] = useState<ReplyUpdates>({ messages: [] })
  const { messages, taskLinks, saved } = useMemo(() => {
    const rows = updates.messages.length
      ? project.history.mergeChatHistory(updates.messages, history.data ?? []) : history.data ?? []
    const messages = project.history.orderChatHistory(rows)
    const taskLinks = new Map(messages.filter(item => item.taskId).map(item => [item.taskId, item.id]))
    return { messages, taskLinks, saved: new Set(messages.map(item => item.id)) }
  }, [project, history.data, updates.messages])
  const positions = useMemo(() => replyPositions(messages, updates.activity), [messages, updates.activity])
  const edits = useSessionEdits({
    sessionId, project, enabled: main, messages, busy: busy || pending,
    blocked: !!session.pendingQuestionId || !!session.pendingProposal || !!snapshot.browserHandoffs?.[sessionId],
    send: content => run(() => client.send({ content, references: [], attachments: [] })),
  })
  const proposals = memory.data?.filter(item => item.status === 'pending') ?? []
  const found = !!messageId && saved.has(messageId)
  const scroll = useMessageScroll(
    [messages.length, busy, keepReply, proposals.length, session.pendingQuestionId].join('/'),
    found ? 'runtime-message-' + messageId : undefined,
  )
  return <section className="conversation runtime-chat" aria-label={main ? chat.receiver(role) : copy.taskMessages}>
    {!main && (busy || running) && <div className="session-tools">
      <Button size="1" variant="ghost" color="red" disabled={pending} onClick={() => run(client.stop)}>
        {running ? chat.pause : copy.stopConsult}
      </Button>
    </div>}
    <TaskWorkspace.Provider value={workspace}>
      <MessageViewport {...scroll.list} commands={{ id: sessionId, project, planAttempts: edits.planAttempts,
        stopTurn: main && busy && !pending ? () => run(client.stop) : undefined }}>
        {main && <SessionMemory project={project} sessionId={sessionId} />}
        {history.isPending ? <Loading label={copy.loadingSession} /> : main && !messages.length && !history.error &&
          <h2 className="discussion-empty">{copy.mainWelcome}</h2>}
        <ErrorBox error={history.error} retry={() => void reload()} />
        {messages.map(message => {
          const edit = edits.history.get(message.id)
          const proposal = message.role === 'assistant' && message.proposal
          const progress = positions.before.get(message.id)
          const after = positions.after.get(message.id)
          const linked = main && message.taskId && taskLinks.get(message.taskId) === message.id
            ? snapshot.tasks.find(item => item.id === message.taskId) : undefined
          return <Fragment key={message.id}>
            <article id={'runtime-message-' + message.id} className={'message message-' + message.role}>
              {message.role !== 'user' && <header>{message.role === 'system' ? chat.system : role}</header>}
              {progress && <EditWorkspace.Provider value={edits.history.get(progress.owner)?.workspace ?? (progress.status === 'running' ? edits.live : undefined)}>
                <ReplyLog project={project} activity={progress} />
              </EditWorkspace.Provider>}
              {message.content && <SavedBody role={message.role} text={message.content} />}
              {after && <EditWorkspace.Provider value={edits.history.get(after.owner)?.workspace ?? (after.live ? edits.live : undefined)}>
                <SessionActivity entries={after.entries} live={after.live} />
                {main && <InlineMedia scope={{ projectId: project.id, runtimeId: project.runtimeId, sessionId }}
                  entries={after.entries} live={after.live} />}
              </EditWorkspace.Provider>}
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
              {linked && <TaskChanges task={linked} project={project} />}
            </article>
            {edit?.changes}
          </Fragment>
        })}
        <EditWorkspace.Provider value={edits.live}>
          <LiveReply project={project} sessionId={sessionId} role={role} busy={busy}
            keepReply={keepReply} saved={saved} onActivity={setUpdates} />
        </EditWorkspace.Provider>
        {edits.summary}
        <ErrorBox error={memory.error} retry={() => void reloadMemory()} />
        {proposals.map(item => <fieldset key={item.id} disabled={pending}>
          <MemoryCard proposal={item} decide={accept => run(() => project.memory.decide(sessionId, item.id, accept))} />
        </fieldset>)}
        {task && <TaskChanges task={task} project={project} />}
      </MessageViewport>
    </TaskWorkspace.Provider>
    <div className="composer-wrap">
      {scroll.control}
      <WebSources projectId={project.id} sessionId={sessionId} refreshKey={session.updatedAt + String(busy)} />
      <BrowserHandoff id={snapshot.browserHandoffs?.[sessionId]} disabled={pending || busy}
        resume={handoffId => run(() => client.resumeBrowser(handoffId))} />
      <ErrorBox error={action.error} />
      {edits.approval}
      {main && <SessionWork signals={engineSignals(snapshot, sessionId)} workers={edits.activeWorkers}
        busy={busy ? workText.busy : undefined}
        open={item => item.answerSession ? onSession(item.answerSession) : onTask(item.id, item.revision)} />}
      {main && <Composer onContext={onContext} project={project} snapshot={snapshot} draftKey={draftKey} session={session} model={model}
        pending={pending || edits.saving} accessControl={edits.accessControl} onSession={onSession} onNew={onNew} onModel={onModel}
        onStop={busy ? () => run(client.stop) : undefined}
        send={(draft, clear) => run(async () => {
          const body = await messageBody(draft)
          await client.send({
            content: body.text, references: referencesForSend(draft),
            attachments: body.attachments.map((file, i) => ({ ...file, mimeType: draft.files[i].type })),
          })
          clear()
        })} />}
      <ContextTrigger data={context.data} open={onContext} />
      {command && <ContextPanel command={command} open={onContext} data={context.data} error={context.error}
        busy={pending || busy || running} compact={client.compact} refresh={() => { void context.refetch(); refresh() }}>
        {records.error ? <ErrorBox error={records.error} retry={() => void records.refetch()} />
          : records.data ? <Records data={records.data} /> : <Loading label={copy.loading} />}
      </ContextPanel>}
    </div>
  </section>
}
