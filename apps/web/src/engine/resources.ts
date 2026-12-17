import type { Role } from '@agent-devdesk/contracts/engine/contracts.js'
import type {
  AgentResourcesView, ProjectInstructionsView, RoleResourcesView, RoleSkillInput, RoleInstructionInput,
  DiscoveredSkillsView, GlobalSkillSummary, GlobalSkillDetail, GlobalSkillLoadInput, GlobalSkillLoadResult,
  ProjectSkillDetail, ProjectSkillSummary, SkillCreateInput, SkillImportInput, SkillFileView,
  FileCreateInput, FileSaveInput, TargetDeleteInput, SkillDeleteInput, ResourceMutationResult,
} from '@agent-devdesk/contracts/engine/agent-resources.js'
import type { ModelSettings, ModelSave, ModelTest, ModelAssignments } from '@agent-devdesk/contracts/engine/model-settings.js'
import type { MemoryCreate, MemoryUpdate, MemorySearch, MemorySummary, MemoryEntry, MemoryProposal,
  MemoryRecords, MemorySnapshot } from '@agent-devdesk/contracts/engine/memory.js'
import { query, segment, type Scope } from './transport'

export function models({ read, write }: Scope) {
  return {
    settings: (signal?: AbortSignal) => read<ModelSettings>('/model-settings', signal),
    assign: (input: ModelAssignments) => write<ModelSettings>('/model-settings', input),
    save: (input: ModelSave) => write<ModelSettings>('/models', input),
    test: (input: ModelTest, signal?: AbortSignal) =>
      write<{ success: true; message: string }>('/models/test', input, 'POST', signal),
  }
}

function skills<Summary, Detail>({ read, write }: Scope, prefix: string, importPath: string) {
  const skill = (id: string) => prefix + '/' + segment(id)
  return {
    detail: (id: string, signal?: AbortSignal) => read<Detail>(skill(id), signal),
    file: (id: string, path: string, signal?: AbortSignal) => read<SkillFileView>(skill(id) + '/file' + query({ path }), signal),
    create: (input: SkillCreateInput) => write<Summary>(prefix, input),
    import: (input: SkillImportInput) => write<Summary>(importPath, input),
    createFile: (id: string, input: FileCreateInput) => write<SkillFileView>(skill(id) + '/files', input),
    saveFile: (id: string, input: FileSaveInput) => write<SkillFileView>(skill(id) + '/file', input),
    deleteTarget: (id: string, input: TargetDeleteInput) => write<ResourceMutationResult>(skill(id) + '/delete', input),
    deleteSkill: (id: string, input: SkillDeleteInput) => write<ResourceMutationResult>(skill(id) + '/delete-skill', input),
  }
}

export function globalSkills(scope: Scope) {
  return {
    ...skills<GlobalSkillSummary, GlobalSkillDetail>(scope, '/skills', '/skills/import'),
    importBundled: (name: string) => scope.write<GlobalSkillSummary>('/skills/bundled', { name }),
    list: (signal?: AbortSignal) => scope.read<{ skills: GlobalSkillSummary[] }>('/skills', signal),
    discovered: (signal?: AbortSignal) => scope.read<DiscoveredSkillsView>('/skills/discovered', signal),
    load: (input: GlobalSkillLoadInput) => scope.write<GlobalSkillLoadResult>('/skills/discovered', input),
    refresh: () => scope.write<DiscoveredSkillsView>('/skills/refresh', {}),
  }
}

export function projectResources(scope: Scope) {
  const rolePath = (role: Role) => '/agent-resources/roles/' + segment(role)
  return {
    ...skills<ProjectSkillSummary, ProjectSkillDetail>(scope, '/agent-resources/skills', '/agent-resources/import'),
    list: (signal?: AbortSignal) => scope.read<AgentResourcesView>('/agent-resources', signal),
    refresh: () => scope.write<AgentResourcesView>('/agent-resources/refresh', {}),
    projectInstructions: (signal?: AbortSignal) =>
      scope.read<ProjectInstructionsView>('/agent-resources/project-instructions', signal),
    setRoleSkill: (role: Role, input: RoleSkillInput) => scope.write<RoleResourcesView>(rolePath(role) + '/skills', input),
    setInstruction: (role: Role, input: RoleInstructionInput) =>
      scope.write<RoleResourcesView>(rolePath(role) + '/instructions', input),
  }
}

export function memory({ read, write }: Scope) {
  const proposals = (session: string) => '/sessions/' + segment(session) + '/memory-proposals'
  return {
    search: (input: MemorySearch, signal?: AbortSignal) => read<MemorySummary[]>('/memory' + query(input), signal),
    get: (id: string, signal?: AbortSignal) => read<MemoryEntry>('/memory/' + segment(id), signal),
    create: (input: MemoryCreate) => write<MemoryEntry>('/memory', input),
    update: (id: string, input: MemoryUpdate) => write<MemoryEntry>('/memory/' + segment(id), input, 'PUT'),
    delete: (id: string, expectedVersion: number) => write<void>('/memory/' + segment(id), { expectedVersion }, 'DELETE'),
    proposals: (session: string, signal?: AbortSignal) => read<MemoryProposal[]>(proposals(session), signal),
    decide: (session: string, id: string, accept: boolean) =>
      write<{ entry: MemoryEntry | null }>(proposals(session) + '/' + segment(id) + '/decision', { accept }),
    sessionRecords: (id: string, signal?: AbortSignal) => read<MemoryRecords>('/sessions/' + segment(id) + '/memory', signal),
    taskRecords: (id: string, signal?: AbortSignal) => read<MemoryRecords>('/tasks/' + segment(id) + '/memory?view=records', signal),
    taskSnapshots: (id: string, signal?: AbortSignal) => read<MemorySnapshot[]>('/tasks/' + segment(id) + '/memory', signal),
  }
}
