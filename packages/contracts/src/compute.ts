import { z } from 'zod'

const id = z.string().min(1).max(160)
const ids = z.array(id).max(500)
export const computeSettingsSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\p{C}]+$/u),
  share: z.boolean(),
  consume: z.boolean(),
  sharedIds: ids,
  maxConcurrency: z.number().int().min(1).max(32),
  reservePercent: z.number().int().min(0).max(100),
  dailyRequests: z.number().int().min(0).max(1000000),
  pauseWhenBusy: z.boolean(),
  strategy: z.enum(['local', 'idle', 'cost', 'manual']),
  manualResource: id.nullable(),
  fallbackOnLimit: z.boolean(),
  fallbackOnFailure: z.boolean(),
  allowModelChange: z.boolean(),
  fallbackModels: ids,
  projects: z.array(z.strictObject({ projectId: id, peers: z.union([z.literal('all'), ids]) })).max(500),
})
export type ComputeSettings = z.infer<typeof computeSettingsSchema>
export type ClientInfo = {
  id: 'codex' | 'claude' | 'antigravity'
  installed: boolean
  version?: string
  status: 'ready' | 'unknown' | 'signedOut' | 'unavailable'
  models: string[]
  quotas: { label: string; remainingPercent: number | null; resetAt: string | null; remaining?: number }[]
  note?: string
}
type Device = { id: string; name: string; address: string }
export interface ComputeTransportState {
  enabled: boolean
  id: string
  name: string
  addresses: string[]
  discovered: Device[]
  peers: (Device & { online: boolean })[]
  pending: (Device & { code: string; incoming: boolean; confirmed: boolean; expiresAt: number })[]
}
export const computeResourceSchema = z.strictObject({
  id,
  modelId: z.string().min(1).max(200),
  protocol: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']),
  source: z.enum(['workspace', 'engine']),
  status: z.enum([
    'available',
    'busy',
    'limited',
    'exhausted',
    'cooldown',
    'probing',
    'unauthorized',
    'disabled',
    'offline',
  ]),
  cooldownUntil: z.number().int().nonnegative().max(8.64e15).nullable(),
  remainingPercent: z.number().min(0).max(100).nullable(),
  active: z.number().int().nonnegative(),
  max: z.number().int().positive(),
  price: z.number().nonnegative().nullable(),
  contextWindow: z.number().positive().nullable(),
})
export type ComputeResource = z.infer<typeof computeResourceSchema>
export type ComputeRemote = ComputeResource & { peerId: string; key: string }
export interface ComputeState {
  revision: number
  settings: ComputeSettings
  transport: ComputeTransportState
  local: (ComputeResource & { name: string })[]
  remote: ComputeRemote[]
  projects: { id: string; name: string }[]
  clients: ClientInfo[]
  usedToday: number
  usage: {
    at: number
    direction: 'provide' | 'consume'
    peerId: string
    modelId: string
    status: number
    durationMs: number
  }[]
  warning?: string
}
export const computeActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('save'),
    revision: z.number().int().nonnegative(),
    settings: computeSettingsSchema,
  }),
  z.strictObject({ action: z.literal('pair'), address: z.string().trim().min(1).max(256) }),
  ...(['confirm', 'reject', 'revoke'] as const).map((action) =>
    z.strictObject({ action: z.literal(action), peerId: id }),
  ),
  z.strictObject({ action: z.literal('probe') }),
  z.strictObject({ action: z.literal('refresh') }),
  z.strictObject({ action: z.literal('reset'), resourceId: id }),
])
export type ComputeAction = z.infer<typeof computeActionSchema>
