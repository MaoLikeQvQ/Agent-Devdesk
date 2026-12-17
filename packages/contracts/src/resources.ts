export type AgentTarget = 'main' | 'taskLead' | 'worker'
export type MemoryEntry = {
  id: string
  projectId: string | null
  target: AgentTarget
  createdAt?: string
  updatedAt?: string
  title: string
  content: string
  category: 'fact' | 'decision' | 'preference' | 'procedure'
  enabled: boolean
  version: number
}
export type AgentHarness = {
  projectId: string | null
  target: AgentTarget
  instructions: string
  globalMemory: boolean
  projectMemory: boolean
  inheritSkills: boolean
  skillIds: string[]
  delegatedSkillIds: string[]
  version: number
}
export type ResourceUse = {
  projectId: string
  target: AgentTarget
  runId: string
  taskId?: string
  sessionId?: string
  createdAt: string
  name: string
  resourceId: string
  source: 'memoryIndex' | 'memoryCollection' | 'memory' | 'read' | 'delegated' | 'reference' | 'harness'
  memory?: MemoryEntry
  summary?: Omit<MemoryEntry, 'content'>
  collection?: 'loaded' | 'empty' | 'failed' | 'unconfirmed'
  omitted?: boolean
  available?: boolean
  lastAt?: string
  callId?: string
  messageId?: string
  version?: number
  file?: string
}
export type SkillFile = { path: string; content: string | null; version: string }
export type SkillDirectory = { version: string; files: string[] }

export type MemoryProposal = {
  id: string
  projectId: string
  target: AgentTarget
  runId: string
  taskId?: string
  sessionId?: string
  createdAt: string
  operation: 'create' | 'update' | 'delete'
  before: MemoryEntry | null
  after: Omit<MemoryEntry, 'id' | 'version'> | null
  status: 'pending' | 'accepted' | 'rejected'
  reviewedAt?: string
  expiresAt?: string
}
