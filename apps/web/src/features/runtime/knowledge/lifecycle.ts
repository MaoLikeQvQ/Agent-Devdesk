import type { KnowledgeHit } from '@agent-devdesk/contracts/engine/knowledge.js'

export function isTaskCheck(item: KnowledgeHit) {
  return item.kind === 'case' && item.source.kind === 'task' &&
    !!item.source.taskId && !!item.source.attemptId?.startsWith('check:')
}

export function canPublishExperience(item: KnowledgeHit) {
  return isTaskCheck(item) && item.status === 'active' && (item.outcome === 'success' || item.outcome === 'failure')
}

export function isExpired(item: KnowledgeHit) {
  return !!item.expiresAt && Date.parse(item.expiresAt) <= Date.now()
}

// datetime-local accepts the local clock value without a zone offset.
export function localTime(iso?: string) {
  if (!iso) return ''
  const date = new Date(iso)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

export function parseSchedule(review: string, expiry: string, now = Date.now()) {
  const fromLocal = (value: string) => {
    if (!value) return null
    const time = Date.parse(value)
    if (!Number.isFinite(time) || time <= now) return undefined
    const iso = new Date(time).toISOString()
    return localTime(iso) === value ? iso : undefined
  }
  const reviewAt = fromLocal(review)
  const expiresAt = fromLocal(expiry)
  if (reviewAt === undefined || expiresAt === undefined || (reviewAt && expiresAt && reviewAt >= expiresAt)) return
  return { reviewAt, expiresAt }
}
