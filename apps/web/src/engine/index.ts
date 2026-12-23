import type { LocalAnswer } from '@agent-devdesk/contracts/engine/knowledge.js'
import type { ModelSettings } from '@agent-devdesk/contracts/engine/model-settings.js'
import type { ProjectDirectories, ProjectSummary } from '@agent-devdesk/contracts/engine/projects.js'
import { query, scope, segment, type CheckedRequest } from './transport'
import { globalSkills, models } from './resources'
import { fileReader, projectClient } from './project'
import { sessionEdits } from './session-edits'
import { knowledge } from './knowledge'

export type { EngineEvent } from './events'
export type EngineProject = ReturnType<typeof projectClient>

const root = '/api/v2'
const projectPath = (id: string) => '/projects/' + segment(id)

export function createEngineApi(request: CheckedRequest) {
  const service = scope(request, root)
  const { read, write, raw } = service
  return {
    models: models(service),
    askLocal: async (q: string, signal: AbortSignal): Promise<LocalAnswer> => {
      const response = await request('/api/knowledge/ask-local', {
        method: 'POST', body: JSON.stringify({ q: q.trim() }), signal, cache: 'no-store', redirect: 'error',
      })
      return response.json()
    },
    workspaceKnowledge: (projectId: string | null) =>
      knowledge(scope(request, '/api/workspace-knowledge/' + segment(projectId ?? 'ungrouped'))),
    importWorkspaceModel: (input: { connectionId?: string; expectedRevision: number }) =>
      write<ModelSettings>('/models/from-workspace', input),
    skills: globalSkills(service),
    projects: (signal?: AbortSignal) => read<ProjectSummary[]>('/projects', signal),
    directories: (path?: string, signal?: AbortSignal) =>
      read<ProjectDirectories>('/project-directories' + query({ path }), signal),
    add: (path: string) => write<ProjectSummary>('/projects', { path }),
    status: (id: string, signal?: AbortSignal) => read<ProjectSummary>(projectPath(id), signal),
    start: (id: string) => write<ProjectSummary>(projectPath(id) + '/start', {}),
    stop: (id: string, confirmed = false) => write<ProjectSummary>(projectPath(id) + '/stop', { confirmed }),
    remove: (id: string, confirmed: true) => write<void>(projectPath(id) + '/remove', { confirmed }),
    workspaceFiles: (id: string) => fileReader(scope(request, '/api' + projectPath(id)), '/browse'),
    workspaceEdits: (id: string) => sessionEdits(scope(request, '/api'), id),
    openFromWorkspace: (id: string) => scope(request, '/api').write<ProjectSummary>(projectPath(id) + '/engine', {}),
    project({ id, runtimeId, status }: ProjectSummary) {
      if (status !== 'running' || !runtimeId) throw new Error('Project runtime not started')
      return projectClient(scope(request, root + projectPath(id)), id, runtimeId)
    },
    logTail: async (signal?: AbortSignal) => {
      const response = await raw('/logs/tail', { signal })
      return { text: await response.text(), incomplete: response.headers.get('X-Log-Capture-Incomplete') === '1' }
    },
    exportLogs: (signal?: AbortSignal) => raw('/logs/export', { signal }),
    checkLogExport: (signal?: AbortSignal) => raw('/logs/export', { method: 'HEAD', signal }),
  }
}

export { readTaskElapsed, elapsedClock, isTaskElapsedRunning } from './task-elapsed'
export { alertSummary } from './inbox'
