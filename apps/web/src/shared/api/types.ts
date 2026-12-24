import type { BrowserStep, RoleId, Status, Task } from '@agent-devdesk/contracts'

export type {
  BoardTask, ChatSession, FileChange, MainDetail, BrowserStep, Check, ModelConnection, ModelPriceLookup, ModelPricing, ModelProtocol as Protocol, ModelSettings as Model, Project, ProjectFolder, ProjectFolderListing, Proposal, Role, RoleId,
  Run, SessionModelContext, SessionStats, Skill, Snapshot, UsageSummary, Status as TaskStatus, Task, TaskDetail as Detail, TaskEvent as Event,
} from '@agent-devdesk/contracts'

export type TaskAction = 'plan' | 'approve' | 'verify' | 'merge' | 'cancel' | 'resume' | 'repair' | 'refresh' | 'migrateShared'

export interface VerificationConfig {
  previewCommand?: string
  testCommand?: string
  browserSteps?: BrowserStep[]
}

export interface FileContent { content: string; version: string }

export function canMigrateProposal(task: Task) {
  return task.workspaceMode !== 'shared' && (task.status === 'failed' || task.status === 'interrupted') &&
    !!task.originMainSessionId && !!task.worktree && !!task.changeId && !task.plan && !task.team &&
    task.progress?.complete === 0 && !task.archivePath &&
    !task.candidateSha && !task.mergeSha && !task.mergeIntent
}

export function isMerged(task: Task) {
  return task.status === 'delivered' || Boolean(task.mergeSha)
}

export const activeStatuses: Status[] = ['planning', 'implementing', 'verifying', 'archiving', 'cancelling']
export const roleIds: RoleId[] = ['main', 'taskLead', 'worker']
export const roleTools = ['read', 'find', 'grep', 'ls', 'edit', 'write', 'bash'] as const
