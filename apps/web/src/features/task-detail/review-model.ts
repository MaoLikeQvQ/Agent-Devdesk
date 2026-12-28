import type { Check, Task } from '../../shared/api/types'
import { currentCheck } from './external-review'

// The original workbench serializes the confirmed list in discussions.goalOf.
// Do not treat an earlier heading in the user's goal as the appended list.
export function goalCriteria(goal: string) {
  const text = goal.replaceAll('\r\n', '\n')
  const marker = '\n\n验收条件\n- '
  const start = text.lastIndexOf(marker)
  return start < 0 ? [] : text.slice(start + marker.length).split('\n- ').map(item => item.trim()).filter(Boolean)
}

export function approvalCheck(task: Task, check: Check) {
  const approval = task.mergeApproval
  const v = check.delivery
  return !!approval && !!task.mergeSha && check.taskId === task.id && check.sha === approval.candidateSha &&
    (!v || (v.taskId === check.taskId && v.goalVersion === approval.goalVersion && v.revision === check.revision &&
      v.candidateSha === check.sha && v.verificationId === approval.verificationId)) &&
    approval.candidateSha === task.candidateSha && approval.revision === task.revision && check.revision === task.revision &&
    approval.goalVersion === (task.goalVersion ?? 1) && check.verificationId === approval.verificationId
}

export function reviewCheck(task: Task, check: Check) {
  if (check.taskId !== task.id || !currentCheck(task, check)) return false
  // A merge retains the approved candidate batch until the independent recheck succeeds.
  if (task.mergeSha && task.deliveryPolicy && (!task.mergeApproval || task.mergeSha !== check.sha ||
    task.verificationId === task.mergeApproval.verificationId)) return false
  const v = check.delivery
  return !v || (v.taskId === task.id && v.goalVersion === (task.goalVersion ?? 1) && v.revision === task.revision &&
    v.candidateSha === task.candidateSha && v.verificationId === task.verificationId)
}

export function reviewRows(task: Task, checks: Check[]) {
  const kinds: Check['kind'][] = task.verification === 'non_application' ? ['test', 'review'] : ['test', 'browser', 'review']
  return kinds.map(kind => {
    const latest = checks.findLast(check => check.kind === kind && check.taskId === task.id && currentCheck(task, check))
    return { kind, check: latest && reviewCheck(task, latest) ? latest : undefined }
  })
}
