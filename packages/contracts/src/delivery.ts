export type DeliveryMaterial = {
  id: string
  title: string
  codeSha: string
  size: number
  mimeType: string
  digest: string
} & (
  | { kind: 'file' | 'document' | 'video'; materialRef: string; path: string; blob: string }
  | { kind: 'screenshot'; checkRef: string; screenshot: string }
)

export type DeliveryEvidence = {
  id: string
  title: string
  description: string
} & (
  | DeliveryMaterial
  | { kind: 'test' | 'command' | 'browser'; checkRef: string }
  | { kind: 'run'; checkRef: string; instanceId: string; verifiedAt: string }
  | { kind: 'comparison'; before: DeliveryMaterial; after: DeliveryMaterial }
)

export type DeliveryVersion = {
  taskId: string
  revision: number
  goalVersion: number
  candidateSha: string
  verificationId: string
  submittedAt: string
  summary: string
  usage: string
  limitations: string[]
  unverified: string[]
  evidence: DeliveryEvidence[]
}
