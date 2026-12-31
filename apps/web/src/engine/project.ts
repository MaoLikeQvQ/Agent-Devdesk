import type { LocalCommandDetail } from '@agent-devdesk/contracts/engine/trace.js'
import type { FileChange, FileDiff, ReplyFilePreview } from '@agent-devdesk/contracts'
import type { SessionContext, CompactionReceipt } from '@agent-devdesk/contracts/engine/session-context.js'
import { teamUpdates } from './team'
import { MessageAlerts, projectInbox, type AlertDelivery } from './inbox'
import { createTaskElapsedClock } from './task-elapsed'
import * as board from './board'
import * as history from './chat-history'
import type {
  ChatSession, Message, Task, TaskView, TaskMonitorView, TaskSkillUsage, Snapshot, EvolutionView,
  MainSettings, TaskLeadSettings, ThinkingLevel, MessageCenterPage, messageInput, createSessionInput,
  confirmInput, answerInput,
} from '@agent-devdesk/contracts/engine/contracts.js'
import type { ProjectModelUsage } from '@agent-devdesk/contracts/engine/model-usage.js'
import type { ChangeDirectory, ChangeFile } from '@agent-devdesk/contracts/engine/change-reader.js'
import type { TaskTeamSummary, WorkerExecutionDetail } from '@agent-devdesk/contracts/engine/worker-observability.js'
import type { VisualPreview } from '@agent-devdesk/contracts/engine/visual-preview.js'
import type { PrototypeInfo } from '@agent-devdesk/contracts/engine/prototype.js'
import type {
  DeliveryList, DeliveryDetail, DeliveryDecisionInput, DeliveryRequestInput, DeliveryOperationAccepted,
} from '@agent-devdesk/contracts/engine/delivery.js'
import { query, segment, type Scope } from './transport'
import { sessionEdits } from './session-edits'
import { memory, models, projectResources } from './resources'
import { knowledge } from './knowledge'
import { streamEvents, type EngineEvent } from './events'

type Accepted = { accepted: true }
type PreviewTicket = { url: string; expiresAt: number }
type Confirmation = Task | (Accepted & ({ taskId: string } | { rejected: true }))
type FileEntry = { name: string; path: string; kind: 'directory' | 'file'; gitIgnored?: boolean }
type Candidate = import('@agent-devdesk/contracts').ChatCandidate


function sessionClient({ read, write, raw }: Scope, id: string, runtimeId: string) {
  const path = '/sessions/' + segment(id)
  const proposal = (proposalId: string) => path + '/proposals/' + segment(proposalId)
  return {
    rename: (name: string) => write<ChatSession>(path + '/name', { name }, 'PUT'),
    setArchived: (archived: boolean) => write<ChatSession>(path + '/archive', { archived }, 'PUT'),
    messages: (signal?: AbortSignal) => read<Message[]>(path + '/messages', signal),
    localCommand: async (traceId: string, signal: AbortSignal, view?: 'progress' | 'live', attempt = false): Promise<LocalCommandDetail> => {
      const params = query({ view, runtimeId: attempt ? runtimeId : undefined })
      const response = await raw(path + '/commands/' + segment(traceId) + params, { signal, cache: 'no-store', redirect: 'error' })
      return response.json()
    },
    edits: sessionEdits({ read, write, raw }, id, runtimeId),
    resumeBrowser: (handoffId: string) => write<Accepted>(path + '/browser-resume', { handoffId }),
    send: (input: typeof messageInput._input) => write<Accepted & { message?: Message }>(path + '/messages', input),
    answer: (input: typeof answerInput._input) => write<Accepted & { message: Message }>(path + '/answers', input),
    confirm: (input: typeof confirmInput._input) => write<Confirmation>(path + '/confirm', input),
    stop: () => write<Accepted>(path + '/stop', {}),
    context: (signal: AbortSignal) => read<SessionContext>(path + '/context', signal),
    compact: (signal: AbortSignal) => write<CompactionReceipt>(path + '/compact', {}, 'POST', signal),
    candidates: (kind: 'file' | 'skill', q: string, signal?: AbortSignal) =>
      read<Candidate[]>(path + '/candidates' + query({ kind, q }), signal),
    attachment: (attachmentId: string, signal?: AbortSignal) =>
      raw(path + '/attachments/' + segment(attachmentId), { signal }),
    renderPreview: (messageId: string, revision: number, variantId: string, signal?: AbortSignal) =>
      write<PreviewTicket>(path + '/previews/' + segment(messageId) + '/render', { revision, variantId }, 'POST', signal),
    preview: (messageId: string, signal?: AbortSignal) =>
      read<VisualPreview>(path + '/previews/' + segment(messageId), signal),
    change: (proposalId: string, signal?: AbortSignal) =>
      read<ChangeDirectory>(proposal(proposalId) + '/change', signal),
    changeFile: (proposalId: string, path: string, signal?: AbortSignal) =>
      read<ChangeFile>(proposal(proposalId) + '/file' + query({ path }), signal),
  }
}

function taskClient({ read, write, raw }: Scope, id: string, team: ReturnType<typeof teamUpdates>) {
  const path = '/tasks/' + segment(id)
  const delivery = (revision: number) => path + '/deliveries/' + revision
  return {
    detail: (signal?: AbortSignal) => read<TaskView>(path, signal),
    changes: (signal?: AbortSignal) => read<FileChange[]>(path + '/changes', signal),
    fileDiff: (file: string, signal?: AbortSignal) => read<FileDiff>(path + '/file-diff' + query({ path: file }), signal),
    change: (signal?: AbortSignal) => read<ChangeDirectory>(path + '/change', signal),
    changeFile: (file: string, version: string, signal?: AbortSignal) =>
      read<ChangeFile>(path + '/change/file' + query({ path: file, version }), signal),
    pause: () => write<Accepted>(path + '/pause', {}),
    resume: () => write<Accepted & { taskId: string }>(path + '/resume', {}),
    delete: () => write<Task>(path + '/delete', {}),
    restore: () => write<Task>(path + '/restore', {}),
    purge: (confirmed: true) => write<{ taskId: string; purged: true }>(path + '/purge', { confirmed }),
    monitor: (signal?: AbortSignal) => read<TaskMonitorView>(path + '/monitor', signal),
    team: (signal?: AbortSignal) => read<TaskTeamSummary>(path + '/monitor/team', signal).then(team.merge),
    watchTeam: (notify: (summary: TaskTeamSummary) => void, onError: (error: unknown) => void) =>
      team.watch(id, signal => read<TaskTeamSummary>(path + '/monitor/team', signal), notify, onError),
    workerOutput: (workerId: string) => team.output(id, workerId),
    execution: (executionId: string, signal?: AbortSignal) =>
      read<WorkerExecutionDetail>(path + '/monitor/executions/' + segment(executionId), signal),
    skillUsage: (signal?: AbortSignal) => read<TaskSkillUsage>(path + '/skill-usage', signal),
    report: (checkId: string, signal?: AbortSignal) => raw(path + '/reports/' + segment(checkId), { signal }),
    deliveries: (signal?: AbortSignal) => read<DeliveryList>(path + '/deliveries', signal),
    delivery: (revision: number, signal?: AbortSignal) => read<DeliveryDetail>(delivery(revision), signal),
    deliveryDiff: (revision: number, signal?: AbortSignal) => read<{ diff: string; truncated?: boolean }>(delivery(revision) + '/diff', signal),
    evidence: (revision: number, evidenceId: string, download = false, signal?: AbortSignal) =>
      raw(delivery(revision) + '/evidence/' + segment(evidenceId) + (download ? '?download=1' : ''), { signal }),
    decideDelivery: (revision: number, input: DeliveryDecisionInput) =>
      write<DeliveryOperationAccepted>(delivery(revision) + '/decision', input),
    requestDelivery: (revision: number, input: DeliveryRequestInput) =>
      write<DeliveryOperationAccepted>(delivery(revision) + '/request', input),
  }
}

function prototypeClient({ read, write, raw }: Scope, owner: 'sessions' | 'tasks' | 'reviews', id: string, name: string) {
  const path = '/prototypes/' + [owner, id, name].map(segment).join('/')
  const filePath = (file: string) => file.split('/').map(segment).join('/')
  return {
    render: (signal?: AbortSignal) => write<PreviewTicket>(path + '/render', {}, 'POST', signal),
    info: (signal?: AbortSignal) => read<PrototypeInfo>(path + '/info', signal),
    source: (file: string, signal?: AbortSignal) => read<{ text: string }>(path + '/source/' + filePath(file), signal),
    file: (file: string, signal?: AbortSignal) => raw(path + '/files/' + filePath(file), { signal }),
    archive: (signal?: AbortSignal) => raw(path + '/archive', { signal }),
  }
}

export function fileReader({ read }: Scope, prefix = '/project') {
  return {
    files: (path = '', signal?: AbortSignal) => read<{ entries: FileEntry[] }>(prefix + '/files' + query({ path }), signal),
    search: (q: string, signal?: AbortSignal) =>
      read<{ entries: Pick<FileEntry, 'name' | 'path'>[]; limited: boolean }>(prefix + '/search' + query({ q }), signal),
    file: (path: string, signal?: AbortSignal) => read<{ text: string }>(prefix + '/file' + query({ path }), signal),
    previewFile: (path: string, signal?: AbortSignal) => read<ReplyFilePreview>(prefix + '/preview' + query({ path }), signal),
  }
}

export function projectClient(scope: Scope, id: string, runtimeId: string) {
  const { read, write, raw } = scope
  const team = teamUpdates()
  const clock = createTaskElapsedClock()
  let alerts: MessageAlerts | undefined
  let sessions: ChatSession[] = []
  let subscription: AbortController | undefined
  return {
    id, runtimeId, board, history, clock, inbox: projectInbox(id),
    currentTeam: team.current,
    enableAlerts(snapshot: Snapshot, deliver: AlertDelivery) {
      alerts = new MessageAlerts(deliver, snapshot.lastSeq)
      alerts.setEnabled(true)
      sessions = snapshot.sessions
    },
    disableAlerts() { alerts?.setEnabled(false) },
    snapshot: async (signal?: AbortSignal) => {
      const latest = await read<Snapshot>('/snapshot', signal)
      sessions = latest.sessions
      return latest
    },
    subscribe: async (signal: AbortSignal, after: number, onEvent: (event: EngineEvent) => void) => {
      subscription?.abort()
      const current = subscription = new AbortController()
      const combined = AbortSignal.any([current.signal, signal])
      clock.setConnected(true)
      try {
        return await streamEvents(raw, runtimeId, combined, after, event => {
          if (current !== subscription) return
          if (event.type === 'active-workers' || event.type === 'worker-output') team.activity(event)
          if (event.type === 'change') {
            team.receive(event.data)
            alerts?.handle(event.data, sessions.find(s => s.id === event.data.sessionId))
          }
          onEvent(event)
        })
      } finally {
        if (current === subscription) {
          subscription = undefined
          clock.setConnected(false)
        }
      }
    },
    evolution: (signal?: AbortSignal) => read<EvolutionView>('/evolution', signal),
    modelUsage: (signal?: AbortSignal) => read<ProjectModelUsage>('/model-usage', signal),
    models: models(scope),
    resources: projectResources(scope),
    memory: memory(scope),
    knowledge: knowledge(scope),
    ...fileReader(scope),
    messageCenter: (cursor?: string, signal?: AbortSignal) => read<MessageCenterPage>('/message-center' + query({ cursor }), signal),
    mainSettings: (signal?: AbortSignal) => read<MainSettings>('/main/settings', signal),
    setMainThinking: (thinkingLevel: ThinkingLevel) => write<MainSettings>('/main/settings', { thinkingLevel }),
    taskLeadSettings: (signal?: AbortSignal) => read<TaskLeadSettings>('/tasklead/settings', signal),
    setTaskLeadThinking: (thinkingLevel: ThinkingLevel) => write<TaskLeadSettings>('/tasklead/settings', { thinkingLevel }, 'PUT'),
    createSession: (input: typeof createSessionInput._input = {}) => write<ChatSession>('/sessions', input),
    session: (id: string) => sessionClient(scope, id, runtimeId),
    task: (id: string) => taskClient(scope, id, team),
    prototype: (owner: 'sessions' | 'tasks' | 'reviews', id: string, name: string) => prototypeClient(scope, owner, id, name),
    trash: (signal?: AbortSignal) => read<Task[]>('/tasks/trash', signal),
    exportTasks: (taskIds: string[], signal?: AbortSignal) =>
      raw('/tasks/export', { method: 'POST', body: JSON.stringify({ taskIds }), signal }),
  }
}
