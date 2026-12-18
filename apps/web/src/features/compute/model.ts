import type { ComputeSettings, ComputeState } from '@agent-devdesk/contracts'
import { computeCopy as t } from './zh-CN'

export function toggleItem(items: string[], id: string) {
  return items.includes(id) ? items.filter(item => item !== id) : [...items, id]
}

export function updateAccess(projects: ComputeSettings['projects'], projectId: string, peers: string[] | 'all' | null) {
  const other = projects.filter(project => project.projectId !== projectId)
  return peers === null ? other : [...other, { projectId, peers }]
}

export function validate(settings: ComputeSettings) {
  if (!settings.name.trim() || settings.name.trim().length > 64 || /\p{C}/u.test(settings.name.trim())) return t.nameError
  const { maxConcurrency, reservePercent, dailyRequests } = settings
  if (![maxConcurrency, reservePercent, dailyRequests].every(Number.isInteger)
      || maxConcurrency < 1 || maxConcurrency > 32 || reservePercent < 0 || reservePercent > 100
      || dailyRequests < 0 || dailyRequests > 1000000) return t.numberError
  if (settings.consume && settings.strategy === 'manual' && !settings.manualResource) return t.invalidChoice
}

// Connection edits rotate resource IDs. Never reassign the old grant by model name.
export function savedSettings(settings: ComputeSettings, local: ComputeState['local']) {
  const ids = new Set(local.map(resource => resource.id))
  return { ...settings, sharedIds: settings.sharedIds.filter(id => ids.has(id)) }
}

export function peerName(state: ComputeState, id: string) {
  return state.transport.peers.find(peer => peer.id === id)?.name ?? id.slice(0, 10)
}
