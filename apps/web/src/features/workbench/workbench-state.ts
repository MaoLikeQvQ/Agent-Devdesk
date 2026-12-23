import { create } from 'zustand'

type View = 'workspace' | 'skills' | 'knowledge' | 'requestLogs' | 'settings'
export type TaskTab = 'plan' | 'execution' | 'code' | 'acceptance' | 'archive'
export type SettingsTab = 'model' | 'external' | 'requestLogs' | 'compute' | 'globalRoles' | 'projectSettings' | 'memory' | 'harness' | 'skills' | 'archived' | 'trash' | 'runtime' | 'appearance'

interface WorkbenchState {
  view: View
  settingsTab: SettingsTab
  knowledgeScope?: string | null
  projectId: string | null
  sessionId: string | null
  detail: { id: string; tab: TaskTab } | null
  trashTaskId?: string
  recentOpen: boolean
  panelOpen: boolean
  set: (state: Partial<WorkbenchState>) => void
  selectProject: (projectId: string | null) => void
  selectSession: (sessionId: string | null, projectId?: string | null) => void
  openTask: (id: string, tab?: TaskTab) => void
}

export const useUi = create<WorkbenchState>((set) => ({
  view: 'workspace',
  settingsTab: 'model',
  projectId: null,
  sessionId: null,
  detail: null,
  recentOpen: true,
  panelOpen: false,
  set,
  selectProject: (projectId) => set({ projectId, knowledgeScope: undefined, view: 'workspace', sessionId: null, detail: null, panelOpen: false }),
  selectSession: (sessionId, projectId) => set((state) => ({
    sessionId,
    knowledgeScope: undefined,
    projectId: projectId === undefined ? state.projectId : projectId,
    detail: null,
    view: 'workspace',
    panelOpen: false,
  })),
  openTask: (id, tab = 'plan') => set({ view: 'workspace', detail: { id, tab }, panelOpen: true }),
}))
