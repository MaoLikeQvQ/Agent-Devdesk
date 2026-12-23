import { z } from 'zod'
import type { MemoryEntry, MemoryProposal } from '../resources.js'
import { roleSchema } from './contracts.js'
import { memoryTypeSchema, type MemoryEntry as EngineMemory } from './memory.js'
import type { KnowledgeHit } from './knowledge.js'

export const workspaceMemorySchema = z.strictObject({
  projectId: z.string().uuid().nullable(), target: roleSchema,
  id: z.string().uuid().optional(), version: z.number().int().nonnegative(),
  createdAt: z.string().optional(), updatedAt: z.string().optional(),
  title: z.string().trim().min(1).max(500), content: z.string().max(50000),
  category: memoryTypeSchema, enabled: z.boolean(),
})

export const memoryFileLimit = 16 * 1024 * 1024
const exported = workspaceMemorySchema.extend({
  id: z.string().uuid(), version: z.number().int().positive(),
  createdAt: z.iso.datetime().optional(), updatedAt: z.iso.datetime().optional(),
})
// Older downloads were produced exclusively from the main assistant. They
// always carried projectId, including an explicit null for global entries.
const legacy = workspaceMemorySchema.omit({ id: true, version: true, createdAt: true, updatedAt: true })
  .extend({ target: roleSchema.default('main') })
const rows = z.array(legacy).min(1)
export const memoryExportSchema = z.strictObject({
  format: z.literal('devdesk-workspace-memory-v2'), exportedAt: z.iso.datetime(), memories: z.array(exported).min(1),
})
export const memoryImportSchema = z.union([
  memoryExportSchema,
  z.strictObject({ exportedAt: z.iso.datetime().optional(), memories: rows }),
  rows.transform(memories => ({ memories })),
])
export type MemoryExport = z.infer<typeof memoryExportSchema>
export type MemoryImport = z.infer<typeof memoryImportSchema>
export type MemoryImportResult = { imported: number; skipped: number }

export type ManagedMemory = { key: string; owner: string; ownerId: string } & (
  | { family: 'workspace'; entry: MemoryEntry; usageCount: number; lastUsedAt?: string }
  | { family: 'memory'; entry: EngineMemory }
  | { family: 'knowledge'; projectId?: string | null; entry: KnowledgeHit }
)
export const memoryOverviewPageSize = 20
export const memoryOverviewQuery = z.strictObject({
  q: z.string().trim().max(500),
  after: z.strictObject({ key: z.string().max(512), updatedAt: z.string().max(100) }).optional(),
})
export type MemoryCursor = NonNullable<z.infer<typeof memoryOverviewQuery>['after']>
export type MemoryOverview = {
  items: ManagedMemory[]
  next?: MemoryCursor
  failures: number
  proposals: MemoryProposal[]
}

const existing = z.strictObject({
  ownerId: z.string().min(1).max(160), id: z.string().regex(/^M-[0-9a-f-]{36}$/),
  expectedVersion: z.number().int().positive(),
})
export const managedMemoryMutation = z.discriminatedUnion('action', [
  existing.extend({ action: z.literal('remove') }),
  existing.extend({ action: z.literal('edit'), title: workspaceMemorySchema.shape.title, content: workspaceMemorySchema.shape.content }),
])
export type ManagedMemoryMutation = z.infer<typeof managedMemoryMutation>
