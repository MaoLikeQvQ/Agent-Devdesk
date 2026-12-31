import { create } from 'zustand'
import { restoringKnowledge } from '../runtime/views/navigation'

type View = 'workspace' | 'skills' | 'knowledge' | 'requestLogs' | 'settings'
export type TaskTab = 'plan' | 'execution' | 'code' | 'acceptance' | 'archive'
export type SettingsTab = 'model' | 'external' | 'requestLogs' | 'compute' | 'globalRoles' | 'projectSettings' | 'memory' | 'harness' | 'skills' | 'archived' | 'trash' | 'runtime' | 'appearance' | 'updates'

interface WorkbenchState {
  view: View
  settingsTab: SettingsTab
  knowledgeScope?: string | null
  projectId: string | null
  sessionId: string | null
  taskRecordId?: string
  detail: { id: string; tab?: TaskTab } | null
  trashTaskId?: string
  recentOpen: boolean
  panelOpen: boolean
  set: (state: Partial<WorkbenchState>) => void
  selectProject: (projectId: string | null) => void
  selectSession: (sessionId: string | null, projectId?: string | null) => void
  openTaskRecord: (id: string, projectId: string) => void
  openTask: (id: string, tab?: TaskTab) => void
}

export const useUi = create<WorkbenchState>((set) => ({
  view: restoringKnowledge() && !new URL(location.href).searchParams.get('project') ? 'knowledge' : 'workspace',
  settingsTab: 'model',
  projectId: null,
  sessionId: null,
  detail: null,
  recentOpen: true,
  panelOpen: false,
  set,
  selectProject: (projectId) => set({ projectId, knowledgeScope: undefined, view: 'workspace', sessionId: null, taskRecordId: undefined, detail: null, panelOpen: false }),
  selectSession: (sessionId, projectId) => set((state) => ({
    sessionId, taskRecordId: undefined,
    knowledgeScope: undefined,
    projectId: projectId === undefined ? state.projectId : projectId,
    detail: null,
    view: 'workspace',
    panelOpen: false,
  })),
  openTaskRecord: (taskRecordId, projectId) => set({ taskRecordId, projectId, sessionId: null,
    view: 'workspace', knowledgeScope: undefined, detail: null, panelOpen: false }),
  openTask: (id, tab) => set({ view: 'workspace', detail: { id, tab }, panelOpen: true }),
}))
