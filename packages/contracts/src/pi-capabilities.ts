import { z } from 'zod'

export const piRoles = ['main', 'taskLead', 'worker'] as const
export type PiRole = typeof piRoles[number]
const roles = z.array(z.enum(piRoles)).max(piRoles.length).refine(items => new Set(items).size === items.length)
export const piScopeSchema = z.strictObject({
  projectId: z.string().min(1).max(128).nullable(),
  sessionId: z.string().min(1).max(128),
  runtimeId: z.string().min(1).max(128).optional(),
})
export type PiScope = z.infer<typeof piScopeSchema>
export const piControlsSchema = z.strictObject({
  cacheWarming: z.enum(['off', 'streaming', 'idle']),
  webRoles: roles,
  codeRoles: roles,
  media: z.boolean(),
})
export type PiControls = z.infer<typeof piControlsSchema>

export const mcpName = z.string().regex(/^[a-z][a-z0-9_]{0,29}$/, '名称需以小写字母开头，只能包含小写字母、数字和下划线')
const line = z.string().trim().min(1).max(2048).regex(/^[^\x00-\x1f\x7f]+$/)
export const piServerSchema = z.strictObject({
  name: mcpName,
  transport: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('stdio'), command: line, args: z.array(line).max(32) }),
    z.strictObject({ type: z.literal('http'), url: line, auth: z.enum(['none', 'bearer', 'oauth']) }),
  ]),
  roles,
  exposure: z.enum(['direct', 'deferred', 'hidden']),
  resources: z.boolean(),
  tools: z.array(line).max(128),
})
export type PiServer = z.infer<typeof piServerSchema>
export type PiServerView = PiServer & {
  signedIn: boolean
  state: 'disabled' | 'offline' | 'ready' | 'error' | 'authorizing'
  message?: string
  version?: string
  catalog: { name: string; description: string; readOnly: boolean }[]
  resourceCount: number
  templateCount: number
}

export type PiUsage = {
  sessionId: string
  tool: string
  provider: string
  model?: string
  durationMs: number
  costUsd?: number
  status: 'ok' | 'error' | 'cancelled'
}
export type PiUsageEntry = PiUsage & { at: string; role: PiRole }
export type PiToolInfo = {
  name: string
  source: 'Pi' | 'Devdesk' | 'MCP' | 'Web' | 'Media'
  version: string
  state: 'active' | 'deferred' | 'blocked'
  reason?: string
}
export type PiUsageSummary = {
  usage: PiUsageEntry[]
  total: { count: number; costUsd: number; unpriced: number }
}
export type PiInventory = { tools: PiToolInfo[]; capturedAt?: string }
export type PiSnapshot = PiUsageSummary & PiInventory & {
  revision: number
  controls: PiControls
  servers: PiServerView[]
  recentRoles?: Partial<Record<Exclude<PiRole, 'main'>, PiInventory>>
  projectUsage?: PiUsageSummary
}
