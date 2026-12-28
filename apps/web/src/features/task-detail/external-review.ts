import type { ExternalReview, ExternalReviewInput, Task } from '@agent-devdesk/contracts'
import type { Detail } from '../../shared/api/types'

export function canInspectReview({ task, proposal, question, deliveryStage, rechecking, runs }: Detail) {
  return task.workspaceMode === 'shared' && !task.plan && !task.archivePath && !task.mergeSha && !task.mergeIntent &&
    !!task.worktree && !!task.changeId && task.resumeAt !== 'plan' &&
    (task.status === 'failed' || task.status === 'interrupted') &&
    !!proposal?.approvedAt && proposal.revision === task.revision && !question && !deliveryStage && !rechecking &&
    !task.team?.workers.some(worker => worker.status === 'queued' || worker.status === 'running') &&
    !runs.some(run => run.status === 'running')
}

export function reviewMatches(task: Task, review: ExternalReview) {
  return review.revision === task.revision && review.goalVersion === (task.goalVersion ?? 1) &&
    review.updatedAt === task.updatedAt && (!review.baseSha || review.baseSha === task.baseSha)
}

export function reviewInput(task: Task, review?: ExternalReview): ExternalReviewInput | undefined {
  if (!review?.eligible || !review.snapshot || !reviewMatches(task, review)) return
  const { revision, goalVersion, updatedAt, snapshot } = review
  return { revision, goalVersion, updatedAt, snapshot, confirmed: true }
}

export function sameReview(task: Task, approved: Task, input: ExternalReviewInput, current?: ExternalReviewInput) {
  return task.id === approved.id && task.projectId === approved.projectId && task.worktree === approved.worktree &&
    task.baseSha === approved.baseSha && task.targetBranch === approved.targetBranch && task.verification === approved.verification &&
    task.testCommand === approved.testCommand && task.previewCommand === approved.previewCommand &&
    JSON.stringify(task.browserSteps) === JSON.stringify(approved.browserSteps) &&
    current?.snapshot === input.snapshot && current.revision === input.revision &&
    current.goalVersion === input.goalVersion && current.updatedAt === input.updatedAt
}

// A newer commit may be eligible for verification while still blocking development.
export function reviewActions(review?: ExternalReview) {
  const advanced = !!review?.headSha && !!review.baseSha && review.headSha !== review.baseSha
  return { advanced, allowResume: !!review && !review.blocked && !advanced }
}

export function currentCheck(task: Task, check: Detail['checks'][number]) {
  return !!check.sha && check.sha === task.candidateSha && !!task.verificationId &&
    check.verificationId === task.verificationId && check.revision === task.revision
}
