import type { BrowserStep, RoleId, Status, Task } from '@agent-devdesk/contracts'

export type {
  BoardTask, ChatSession, FileChange, MainDetail, BrowserStep, Check, ModelConnection, ModelPriceLookup, ModelPricing, ModelProtocol as Protocol, ModelSettings as Model, Project, ProjectFolder, ProjectFolderListing, Proposal, Role, RoleId,
  Run, SessionModelContext, SessionStats, Skill, Snapshot, UsageSummary, Status as TaskStatus, Task, TaskDetail as Detail, TaskEvent as Event,
} from '@agent-devdesk/contracts'

export type TaskAction = 'plan' | 'approve' | 'verify' | 'merge' | 'cancel' | 'resume' | 'repair' | 'refresh'

export interface VerificationConfig {
  previewCommand?: string
  testCommand?: string
  browserSteps?: BrowserStep[]
}

export interface FileContent { content: string; version: string }

export function isMerged(task: Task) {
  return task.status === 'delivered' || Boolean(task.mergeSha)
}

export const activeStatuses: Status[] = ['planning', 'implementing', 'verifying', 'archiving', 'cancelling']
export const roleIds: RoleId[] = ['main', 'taskLead', 'worker']
export const roleTools = ['read', 'find', 'grep', 'ls', 'edit', 'write', 'bash'] as const
