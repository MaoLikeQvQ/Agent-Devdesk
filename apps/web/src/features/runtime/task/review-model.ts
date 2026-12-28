import type { DeliveryDetail, DeliveryVersion, Task, TaskMonitorView } from '@agent-devdesk/contracts/engine/contracts.js'

export function currentVersion(task: Task, revision: number, currentRevision: number | null, detail: DeliveryDetail) {
  const v = detail.version
  return detail.current && !v.invalidation && v.phase !== 'invalidated' && task.id === v.taskId &&
    task.goalRevision === v.goalRevision && revision === v.revision && currentRevision === revision &&
    task.deliverySummary?.revision === revision && task.deliverySummary.phase === v.phase
}

// Only use IDs selected by the service for this exact candidate and phase.
// Missing projection, unsynchronized merge or a mismatched monitor are not a pass.
export function versionChecks(v: DeliveryVersion, monitor?: TaskMonitorView) {
  const delivery = monitor?.delivery
  const candidate = delivery?.candidate
  if (!delivery || monitor?.taskId !== v.taskId || delivery.goalRevision !== v.goalRevision || !candidate ||
    candidate.revision !== v.revision || candidate.sha !== v.candidateSha || candidate.phase !== v.phase ||
    candidate.application?.status !== v.application?.status || v.application?.status === 'unknown') return
  const applied = v.application?.status === 'applied' ? v.application : null
  if (applied && (!v.synchronization || !candidate.synchronization || candidate.application?.status !== 'applied' ||
    candidate.application.mergeSha !== applied.mergeSha)) return
  const phase = applied ? 'integrated' : 'candidate'
  const refs = candidate.latestChecks[phase]
  const kinds = v.verification === 'web' ? ['test', 'browser'] as const : ['test'] as const
  return kinds.map(kind => {
    const check = delivery.checks.find(item => item.id === refs[kind] && item.taskId === v.taskId &&
      item.kind === kind && item.phase === phase && item.codeSha === (applied?.mergeSha ?? v.candidateSha) &&
      item.goalRevision === v.goalRevision && item.deliveryRevision === v.revision)
    return { kind, check }
  })
}
