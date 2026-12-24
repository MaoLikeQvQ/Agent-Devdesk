import type { LocalCommandDetail } from '@agent-devdesk/contracts/engine/trace.js'
import type { AttachmentUpload, ExternalReview, ExternalReviewInput, RequestLogEntry, RequestLogSnapshot, ChatCandidate, FileDiff, MainLive, Task, TaskTrashRequest, TrashedTask } from '@agent-devdesk/contracts'
import { createEngineApi } from '../../engine'
import { desktop, type Connection } from '../platform/desktop'
import { copy } from '../i18n/zh-CN'
import { firstSnapshotMs, serviceStartupMs, withinStartupBudget, WorkbenchStartupError } from './startup-connection'
import type { Detail, Event, FileChange, FileContent, Model, ModelConnection, ModelPriceLookup, ModelPricing, MainDetail, ChatSession, Project, ProjectFolder, ProjectFolderListing, Role, Snapshot, Skill, TaskAction, VerificationConfig } from './types'

type ModelInput<T> = Omit<T, 'hasKey' | 'pricing'> & { apiKey?: string; pricing?: ModelPricing | null }

let connection: Promise<Connection> | undefined

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message) }
}

function getConnection() {
  if (!desktop.available()) return undefined
  if (!connection) {
    const pending = desktop.connection().catch((error: unknown) => {
      if (connection === pending) connection = undefined
      throw new Error(typeof error === 'string' ? error : copy.startupConnectionFailed)
    })
    connection = pending
  }
  return connection
}

export async function request(path: string, init: RequestInit = {}) {
  const endpoint = await getConnection()
  const headers = new Headers(init.headers)
  if (endpoint) headers.set('Authorization', 'Bearer ' + endpoint.token)
  if (init.body) headers.set('Content-Type', 'application/json')

  try {
    return await fetch((endpoint?.url ?? '') + path, { ...init, headers })
  } catch (error) {
    if (init.signal?.aborted) throw error
    throw new ApiError(0, copy.networkError)
  }
}

async function checked(response: Response) {
  if (response.ok) return response
  const fallback = copy.httpError(response.status)
  let message = fallback
  let code: string | undefined
  try {
    const body: unknown = await response.json()
    if (body && typeof body === 'object') {
      if ('code' in body && typeof body.code === 'string') code = body.code
      if ('error' in body && typeof body.error === 'string' && !('message' in body)) message = body.error
      if ('message' in body && typeof body.message === 'string') message = body.message
    }
  } catch {
    // The status remains actionable when the response has no JSON body.
  }
  throw new ApiError(response.status, message, code)
}

export async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await checked(await request(path, init))
  if (response.status === 204) return undefined as T
  return response.json().catch(() => { throw new Error(copy.dataError) })
}

async function startupSnapshot(signal: AbortSignal, loading: () => void): Promise<Snapshot> {
  if (desktop.available()) {
    try {
      await withinStartupBudget(signal, serviceStartupMs,
        new WorkbenchStartupError('connection', copy.startupConnectionTimeout), async () => getConnection())
    } catch (error) {
      signal.throwIfAborted()
      throw new WorkbenchStartupError('connection', error instanceof Error ? error.message : copy.startupConnectionFailed)
    }
  }
  signal.throwIfAborted()
  loading()
  try {
    return await withinStartupBudget(signal, firstSnapshotMs,
      new WorkbenchStartupError('snapshot', copy.startupSnapshotTimeout), async requestSignal => {
        const snapshot = await json<Snapshot>('/api/snapshot', { signal: requestSignal, cache: 'no-store' })
        if (!Array.isArray(snapshot?.projects) || !Array.isArray(snapshot.sessions) || !Array.isArray(snapshot.tasks))
          throw new Error(copy.dataError)
        return snapshot
      })
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof WorkbenchStartupError) throw error
    const reason = error instanceof ApiError && error.status ? copy.startupSnapshotStatus(error.status) : copy.startupSnapshotFailed
    throw new WorkbenchStartupError('snapshot', reason)
  }
}

export const send = <T>(path: string, body: unknown, method = 'POST') => json<T>(path, { method, body: JSON.stringify(body) })
const taskPath = (id: string) => '/api/tasks/' + encodeURIComponent(id)
const projectPath = (id: string) => '/api/projects/' + encodeURIComponent(id)
const rolePath = (projectId?: string) => projectId ? projectPath(projectId) + '/roles' : '/api/roles'

export const api = {
  engine: createEngineApi((path, init) => request(path, init).then(checked)),
  modelPrice: (modelId: string, hostname: string, signal: AbortSignal) =>
    json<ModelPriceLookup>('/api/settings/model-price', { method: 'POST', body: JSON.stringify({ modelId, hostname }), signal }),
  localCommand: (owner: 'tasks' | 'sessions', id: string, traceId: string, signal: AbortSignal) =>
    json<LocalCommandDetail>('/api/' + owner + '/' + encodeURIComponent(id) + '/commands/' + encodeURIComponent(traceId),
      { signal, cache: 'no-store', redirect: 'error' }),
  requestLogs: (summary: boolean, signal: AbortSignal) =>
    json<RequestLogSnapshot>('/api/request-logs' + (summary ? '?summary=true' : ''), { signal, cache: 'no-store', redirect: 'error' }),
  requestLogDetail: (id: string, signal: AbortSignal) =>
    json<RequestLogEntry>('/api/request-logs/' + encodeURIComponent(id), { signal, cache: 'no-store', redirect: 'error' }),
  setRequestLogs: (enabled: boolean) => send<RequestLogSnapshot>('/api/request-logs', { enabled }, 'PUT'),
  snapshot: (signal?: AbortSignal) => json<Snapshot>('/api/snapshot', { signal }),
  startupSnapshot,
  resetConnection: () => { connection = undefined },
  taskTrash: (signal?: AbortSignal) => json<TrashedTask[]>('/api/task-trash', { signal }),
  updateTaskTrash: (projectId: string, request: TaskTrashRequest) =>
    send<{ ok: true }>(projectPath(projectId) + '/task-trash', request),
  task: (id: string, signal?: AbortSignal) => json<Detail>(taskPath(id), { signal }),
  projectFolders: (path?: string, signal?: AbortSignal) =>
    json<ProjectFolderListing>('/api/project-folders' + (path ? '?' + new URLSearchParams({ path }) : ''), { signal }),
  inspectProjectFolder: (path: string) => send<ProjectFolder>('/api/project-folders/inspect', { path }),
  createProject: (path: string, name?: string) => send<Project | { project: Project }>('/api/projects', { path, name }),
  removeProject: (projectId: string) => send<{ ok: true }>(projectPath(projectId) + '/remove', {}),
  createSession: (projectId: string | null) => send<ChatSession>(projectId === null ? '/api/sessions' : projectPath(projectId) + '/sessions', {}),
  setSessionArchived: (id: string, archived: boolean) =>
    send<ChatSession>('/api/sessions/' + encodeURIComponent(id) + '/archive', { archived }, 'PUT'),
  renameSession: ({ id, nameVersion = 0 }: ChatSession, name: string) =>
    send<ChatSession>('/api/sessions/' + encodeURIComponent(id) + '/name', { name, nameVersion }, 'PUT'),
  compact: (id: string, signal: AbortSignal) =>
    json<import('@agent-devdesk/contracts/engine/session-context.js').CompactionReceipt>('/api/sessions/' + encodeURIComponent(id) + '/compact', { method: 'POST', body: '{}', signal }),
  discussionCandidates: (id: string, kind: 'file' | 'skill', q: string, signal: AbortSignal) =>
    json<ChatCandidate[]>('/api/sessions/' + encodeURIComponent(id) + '/candidates?' + new URLSearchParams({ kind, q }), { signal }),
  discussion: (id: string, signal?: AbortSignal) => json<MainDetail>('/api/sessions/' + encodeURIComponent(id), { signal }),
  discuss: (id: string, action: 'messages' | 'browser-resume' | 'queue' | 'queued' | 'plan' | 'confirm' | 'reject' | 'cancel' | 'preferences', body: object) =>
    send<MainDetail>('/api/sessions/' + encodeURIComponent(id) + '/' + action, body),
  action: (id: string, input: { name: TaskAction; goalVersion: number; revision?: number; candidateSha?: string; verificationId?: string; targetSha?: string }) => {
    const { name, ...version } = input
    if (name === 'migrateShared') return send<Task>(taskPath(id) + '/migrate-shared', {
      revision: input.revision, goalVersion: input.goalVersion,
    })
    return send<unknown>(taskPath(id) + '/actions', { action: name, ...version })
  },
  undoShared: (task: Task, path: string, undoVersion: string) => send<Task>(taskPath(task.id) + '/undo-shared', {
    revision: task.revision, goalVersion: task.goalVersion ?? 1, path, undoVersion,
  }),
  requestChanges: (task: Task, feedback: string, source: 'workbench' | 'task_chat') =>
    send<Task>(taskPath(task.id) + '/request-changes', {
      source, feedback, goalVersion: task.goalVersion ?? 1, revision: task.revision,
      candidateSha: task.candidateSha, verificationId: task.verificationId,
    }),
  externalReview: (id: string, signal: AbortSignal) => json<ExternalReview>(taskPath(id) + '/external-review', { signal, cache: 'no-store' }),
  startExternalReview: (id: string, input: ExternalReviewInput) => send<Task>(taskPath(id) + '/external-review', input),
  delivery: (id: string, signal: AbortSignal) => json<{ targetSha: string; candidateSha?: string; moved: boolean }>(taskPath(id) + '/delivery', { signal }),
  changeGoal: (task: Task, goal: string) => send<Task>(taskPath(task.id) + '/goal', {
    goal, version: task.goalVersion ?? 1, revision: task.revision, updatedAt: task.updatedAt, candidateSha: task.candidateSha ?? null,
  }),
  cancelWorker: (task: Task, workerId: string, round: number) => send<Task>(taskPath(task.id) + '/workers/cancel', { workerId, round, goalVersion: task.goalVersion ?? 1 }),
  taskConfig: (task: Task, payload: VerificationConfig) => send<unknown>(taskPath(task.id) + '/config', { ...payload, goalVersion: task.goalVersion ?? 1 }, 'PUT'),
  installChromium: () => send<unknown>('/api/setup/chromium', {}),
  cancelConsultation: (task: Task) => send<Task>(taskPath(task.id) + '/questions/cancel', { goalVersion: task.goalVersion ?? 1 }),
  message: (id: string, message: { text: string; attachments: AttachmentUpload[]; questionId?: string; questionOnly?: boolean; goalVersion?: number }) =>
    send<unknown>(taskPath(id) + '/messages', message),
  attachment: async (id: string, mimeType: string, signal: AbortSignal) => {
    const response = await checked(await request('/api/attachments/' + encodeURIComponent(id), { signal }))
    return new Blob([await response.arrayBuffer()], { type: mimeType })
  },
  files: (id: string, signal?: AbortSignal) => json<{ files: string[] }>(taskPath(id) + '/files', { signal }),
  file: (id: string, path: string, signal?: AbortSignal) => json<FileContent>(taskPath(id) + '/file?' + new URLSearchParams({ path }), { signal }),
  saveFile: (task: Task, path: string, content: string, version: string) => send<FileContent>(taskPath(task.id) + '/file', { path, content, version, goalVersion: task.goalVersion ?? 1 }, 'PUT'),
  changes: (id: string, signal?: AbortSignal) => json<FileChange[]>(taskPath(id) + '/changes', { signal }),
  fileDiff: (id: string, path: string, signal?: AbortSignal) => json<FileDiff>(taskPath(id) + '/file-diff?' + new URLSearchParams({ path }), { signal }),
  diff: (id: string, signal?: AbortSignal) => json<{ diff: string }>(taskPath(id) + '/diff', { signal }),
  roles: (projectId?: string, signal?: AbortSignal) => json<Role[] | { roles: Role[]; sources?: Partial<Record<Role['id'], string>> }>(rolePath(projectId), { signal }),
  saveRoles: (roles: Role[], projectId?: string) => send<unknown>(rolePath(projectId), { roles }, 'PUT'),
  addSkill: (path: string) => send<Skill>('/api/skills', { path }),
  setDefaultConnection: (connectionId: string | null) => send<{ connectionId: string | null }>('/api/settings/default-connection', { connectionId }, 'PUT'),
  testModelConnection: (model: ModelInput<Model> & { connectionId?: string }) => send<{ ok: true }>('/api/settings/test-connection', model),
  fetchModelList: (input: { connectionId?: string; baseUrl?: string; modelsUrl?: string; apiKey?: string }) =>
    send<unknown>('/api/settings/fetch-models', input),
  saveModel: (model: ModelInput<Model>) => send<unknown>('/api/settings/model', model, 'PUT'),
  saveConnection: (model: ModelInput<Omit<ModelConnection, 'id'>>, id?: string) =>
    send<ModelConnection>(id ? '/api/settings/connections/' + encodeURIComponent(id) : '/api/settings/connections', model, id ? 'PUT' : 'POST'),
  evidence: async (href: string, signal: AbortSignal) => {
    const endpoint = await connection
    const target = new URL(href, endpoint?.url ?? window.location.origin)
    if (target.origin !== (endpoint?.url ?? window.location.origin) || !target.pathname.startsWith('/api/')) {
      throw new Error(copy.screenshotError)
    }
    const response = await checked(await request(target.pathname + target.search, { signal }))
    return response.blob()
  },
  pickDirectory: desktop.pickDirectory,
  desktop: desktop.available,
}

export async function subscribe(signal: AbortSignal, after: number, onEvent: (event: Event | null) => void, onMain: (event: MainLive) => void) {
  const path = after ? '/api/events?after=' + after : '/api/events'
  const response = await checked(await request(path, { signal, headers: { Accept: 'text/event-stream' } }))
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  if (!reader) return
  let chunk = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      chunk += value.replace(/\r\n/g, '\n')
      let boundary = chunk.indexOf('\n\n')
      while (boundary >= 0) {
        const data = chunk.slice(0, boundary).split('\n')
          .filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (data) {
          try {
            const event: Event | MainLive = JSON.parse(data)
            if (event && 'sessionId' in event) onMain(event)
            else if (event && typeof event.seq === 'number') onEvent(event)
          } catch { onEvent(null) }
        }
        chunk = chunk.slice(boundary + 2)
        boundary = chunk.indexOf('\n\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
}
