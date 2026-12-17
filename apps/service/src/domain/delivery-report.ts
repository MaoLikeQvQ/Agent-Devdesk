import { z } from 'zod'
import { Type } from 'typebox'

const reference = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const description = z.string().trim().min(1).max(2000)
const copy = { title: z.string().trim().min(1).max(200), description }
const fileKinds = ['file', 'document', 'video'] as const
const side = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('screenshot'), checkRef: reference, title: copy.title }),
  z.strictObject({ kind: z.enum(fileKinds), materialRef: reference, title: copy.title }),
])
const checkKinds = ['test', 'command', 'browser', 'screenshot'] as const
const evidence = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(checkKinds), checkRef: reference, ...copy }),
  z.strictObject({ kind: z.enum(fileKinds), materialRef: reference, ...copy }),
  z.strictObject({ kind: z.literal('run'), checkRef: reference, instanceId: reference, ...copy }),
  z.strictObject({ kind: z.literal('comparison'), before: side, after: side, ...copy }),
])

export const deliveryReport = z.strictObject({
  candidateSha: reference, verificationId: reference, summary: z.string().trim().min(1).max(5000),
  usage: description, limitations: z.array(description).max(20), unverified: z.array(description).max(20),
  evidence: z.array(evidence).min(1).max(50),
})

export type DeliveryReport = z.output<typeof deliveryReport>
export type LegacyReport = Pick<DeliveryReport, 'candidateSha' | 'verificationId' | 'summary' | 'limitations'>

const id = Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' })
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' })
const fields = { title: text(200), description: text(2000) }
const strict = { additionalProperties: false }

const files = Type.Union(fileKinds.map(kind => Type.Literal(kind)))
const comparable = Type.Union([
  Type.Object({ kind: Type.Literal('screenshot'), checkRef: id, title: fields.title }, strict),
  Type.Object({ kind: files, materialRef: id, title: fields.title }, strict),
])

export const reportParameters = Type.Object({
  candidateSha: id, verificationId: id, summary: text(5000), usage: text(2000),
  limitations: Type.Array(text(2000), { maxItems: 20 }), unverified: Type.Array(text(2000), { maxItems: 20 }),
  evidence: Type.Array(Type.Union([
    Type.Object({ kind: Type.Union(checkKinds.map(kind => Type.Literal(kind))), checkRef: id, ...fields }, strict),
    Type.Object({ kind: files, materialRef: id, ...fields }, strict),
    Type.Object({ kind: Type.Literal('run'), checkRef: id, instanceId: id, ...fields }, strict),
    Type.Object({ kind: Type.Literal('comparison'), before: comparable, after: comparable, ...fields }, strict),
  ]), { minItems: 1, maxItems: 50 }),
}, strict)
