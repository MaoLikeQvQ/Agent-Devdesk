import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@radix-ui/themes'
import { json } from '../../shared/api/client'
import { copy, displayCheck } from '../../shared/i18n/zh-CN'
import type { Detail } from '../../shared/api/types'
import { approvalCheck, goalCriteria, reviewRows } from './review-model'
import { reviewText as text } from './review-zh-CN'
import { ErrorBox, Loading } from '../../shared/ui/ui'

export function ReviewDiff({ queryKey, read }: {
  queryKey: (string | number)[]
  read: (signal: AbortSignal) => Promise<{ diff: string; truncated?: boolean }>
}) {
  const [open, setOpen] = useState(false)
  const query = useQuery({ queryKey, queryFn: ({ signal }) => read(signal), enabled: open, retry: false })
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{copy.candidateDiff}</summary>
    {open && <>
      {query.isPending && <Loading />}
      <ErrorBox error={query.error} retry={() => void query.refetch()} />
      {query.data?.truncated && <p>{copy.candidateDiffTruncated}</p>}
      {query.data && (query.data.diff.trim() ? <pre>{query.data.diff}</pre> : <p>{copy.emptyDiff}</p>)}
    </>}
  </details>
}

export function ReviewCriteria({ criteria }: { criteria: string[] }) {
  return <details className="review-criteria">
    <summary>{copy.confirmedCriteria}{criteria.length > 0 && ` · ${criteria.length} · ${copy.noCriterionEvidence}`}</summary>
    {!!criteria.length && <p>{text.scope}</p>}
    {criteria.length ? <ul className="task-review-checks">{criteria.map((item, index) => <li key={index}>
      <span>{item}</span><small>{copy.noCriterionEvidence}</small>
    </li>)}</ul> : <p>{copy.noCriteriaRecorded}</p>}
  </details>
}

export function ReviewRisks({ limitations, unverified }: { limitations: string[]; unverified: string[] }) {
  return <>
    {unverified.length > 0 && <div className="review-risk"><strong>{copy.evidencePending} · {unverified.length}</strong>
      <ul>{unverified.map((item, i) => <li key={i}>{item}</li>)}</ul></div>}
    {limitations.length > 0 && <div className="review-risk"><strong>{copy.evidenceLimits} · {limitations.length}</strong>
      <ul>{limitations.map((item, i) => <li key={i}>{item}</li>)}</ul></div>}
  </>
}

export function TaskReviewSummary({ detail, target, moved, openChecks }: {
  detail: Detail
  target?: string
  moved?: boolean
  openChecks?: () => void
}) {
  const { task, checks } = detail
  const shared = task.workspaceMode === 'shared'
  const recovering = task.status === 'failed' || task.status === 'interrupted'
  const candidateSha = task.candidateSha
  const rows = reviewRows(task, checks)
  const report = rows.find(row => row.kind === 'review')?.check
  const approved = checks.findLast(check => check.kind === 'review' && approvalCheck(task, check))?.delivery
  const criteria = goalCriteria(task.goal)
  const ready = task.status === 'ready' && (!task.plan || task.plan.integration)
  const delivery = report?.success ? report.delivery : undefined
  const step = task.mergeSha ? copy.recoveryMerged :
    task.archivePath && candidateSha ? copy.recoveryVerify : task.resumeAt === 'plan' ? copy.recoveryPlan :
    task.resumeAt === 'implement' ? (shared ? copy.sharedRecovery : copy.recoveryImplement) : undefined
  const checksMissing = !task.testCommand || (task.verification !== 'non_application' && (!task.previewCommand ||
    !task.browserSteps?.some(item => item.kind === 'text' || item.kind === 'exactText' || item.kind === 'visible')))

  return <section className="task-review panel" aria-label={recovering ? copy.recovery : copy.deliveryReview}>
    <h2>{recovering ? copy.recovery : copy.deliveryReview}</h2>
    {detail.rechecking && <p role="status">{text.rechecking}</p>}
    {moved && <p>{copy.targetChangedReview}</p>}
    {!moved && report?.success && <p>{delivery?.summary ?? report.output}</p>}
    {!moved && delivery && <ReviewRisks {...delivery} />}
    {!recovering && !moved && !report?.success && <p>{text.missing}</p>}
    {shared && <p>{copy.sharedDelivery}</p>}
    {ready && !shared && !moved && <p>{!target ? copy.targetUnreadable : rows.some(row => !row.check?.success)
      ? text.incomplete : task.deliveryPolicy?.approval === 'auto' ? text.pendingAuto : text.pending}</p>}
    {recovering && <>
      {!task.mergeSha && task.worktree && <p>{copy.recoveryExistingWork}</p>}
      {task.progress && task.progress.total > 0 && <p>{copy.recoveryChecklist(task.progress.complete, task.progress.total)}</p>}
      {!moved && step && <p>{step}</p>}
      {!task.mergeSha && checksMissing && <p>{copy.recoveryChecksAutomatic}</p>}
    </>}
    {candidateSha && <ul className="task-review-checks review-results">
      {rows.map(({ kind, check }) => <li key={kind}><span>{displayCheck(kind)}</span><small data-check={moved ? undefined : check?.success}>
        {check ? moved ? copy.staleCheck : check.success ? copy.checkPassed : copy.checkFailed : copy.checkNotRun}
      </small></li>)}
    </ul>}
    {approved && <details><summary>{text.approvedReport}</summary><p>{approved.summary}</p><ReviewRisks {...approved} /></details>}
    {(!recovering || criteria.length > 0) && <ReviewCriteria criteria={criteria} />}
    {!shared && candidateSha && task.worktree && !task.mergeSha && <ReviewDiff key={candidateSha} queryKey={['candidate-diff', task.id, candidateSha]}
      read={signal => json(`/api/tasks/${encodeURIComponent(task.id)}/diff?candidateSha=${encodeURIComponent(candidateSha)}`, { signal })} />}
    {candidateSha && <details><summary>{text.identity} · {task.targetBranch && `${task.targetBranch} · `}<code>{candidateSha.slice(0, 10)}</code></summary>
      <dl className="metadata">
        <div><dt>{shared ? copy.sharedSnapshot : task.mergeSha ? copy.finalCommit : copy.candidateCommit}</dt><dd><code>{task.mergeSha ?? candidateSha}</code></dd></div>
        {task.targetBranch && <div><dt>{copy.branch}</dt><dd><code>{task.targetBranch}</code></dd></div>}
        {!shared && !task.mergeSha && <div><dt>{copy.targetSha}</dt><dd>{target ? <code>{target}</code> : copy.unavailable}</dd></div>}
      </dl></details>}
    {openChecks && <div><Button variant="soft" size="1" onClick={openChecks}>{copy.viewCheckDetails}</Button></div>}
  </section>
}
