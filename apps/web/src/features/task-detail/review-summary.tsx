import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@radix-ui/themes'
import { json } from '../../shared/api/client'
import { copy, displayCheck } from '../../shared/i18n/zh-CN'
import type { Check, Detail } from '../../shared/api/types'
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
  return <details>
    <summary>{copy.confirmedCriteria}{criteria.length > 0 && ` · ${criteria.length}`}</summary>
    {criteria.length ? <ul className="task-review-checks">{criteria.map((item, index) => <li key={index}>
      <span>{item}</span><small>{copy.noCriterionEvidence}</small>
    </li>)}</ul> : <p>{copy.noCriteriaRecorded}</p>}
  </details>
}

export function TaskReviewSummary({ detail, target, moved, openChecks }: {
  detail: Detail
  target?: string
  moved?: boolean
  openChecks: () => void
}) {
  const { task, checks } = detail
  const shared = task.workspaceMode === 'shared'
  const recovering = task.status === 'failed' || task.status === 'interrupted'
  const candidateSha = task.candidateSha
  const kinds: Check['kind'][] = task.verification === 'non_application' ? ['test', 'review'] : ['test', 'browser', 'review']
  const currentChecks = checks.filter(check => candidateSha && check.sha === candidateSha &&
    task.verificationId && check.verificationId === task.verificationId && check.revision === task.revision)
  const report = currentChecks.findLast(check => check.kind === 'review')
  const criteria = task.goal.split('\n\n验收条件\n').at(1)?.trim().split(/(?:^|\n)- /).filter(Boolean) ?? []
  const step = moved ? copy.targetChangedReview : task.mergeSha ? copy.recoveryMerged :
    task.archivePath && candidateSha ? copy.recoveryVerify : task.resumeAt === 'plan' ? copy.recoveryPlan :
    task.resumeAt === 'implement' ? (shared ? copy.sharedRecovery : copy.recoveryImplement) : undefined
  const checksMissing = !task.testCommand || (task.verification !== 'non_application' && (!task.previewCommand ||
    !task.browserSteps?.some(item => item.kind === 'text' || item.kind === 'exactText' || item.kind === 'visible')))

  return <section className="task-review panel" aria-label={recovering ? copy.recovery : copy.deliveryReview}>
    <h2>{recovering ? copy.recovery : copy.deliveryReview}</h2>
    {candidateSha && <dl className="metadata">
      <div><dt>{shared ? copy.sharedSnapshot : task.mergeSha ? copy.finalCommit : copy.candidateCommit}</dt><dd><code>{task.mergeSha ?? candidateSha}</code></dd></div>
      {task.targetBranch && <div><dt>{copy.branch}</dt><dd><code>{task.targetBranch}</code></dd></div>}
      {!shared && !task.mergeSha && <div><dt>{copy.targetSha}</dt><dd>{target ? <code>{target}</code> : copy.unavailable}</dd></div>}
    </dl>}
    {!shared && !recovering && candidateSha && <p>{moved ? copy.targetChangedReview : target ? copy.targetMatches : copy.targetUnreadable}</p>}
    {recovering && <>
      {!task.mergeSha && task.worktree && <p>{copy.recoveryExistingWork}</p>}
      {task.progress && task.progress.total > 0 && <p>{copy.recoveryChecklist(task.progress.complete, task.progress.total)}</p>}
      {step && <p>{step}</p>}
      {!task.mergeSha && checksMissing && <p>{copy.recoveryChecksAutomatic}</p>}
    </>}
    {report?.success && <p>{report.delivery?.summary ?? report.output}</p>}
    {candidateSha && <ul className="task-review-checks">
      {kinds.map(kind => {
        const check = currentChecks.findLast(item => item.kind === kind)
        return <li key={kind}><span>{displayCheck(kind)}</span><small data-check={moved ? undefined : check?.success}>
          {check ? moved ? copy.staleCheck : check.success ? copy.checkPassed : copy.checkFailed : copy.checkNotRun}
        </small></li>
      })}
    </ul>}
    {!recovering && <ReviewCriteria criteria={criteria} />}
    {!shared && candidateSha && task.worktree && <ReviewDiff key={candidateSha} queryKey={['candidate-diff', task.id, candidateSha]}
      read={signal => json(`/api/tasks/${encodeURIComponent(task.id)}/diff?candidateSha=${encodeURIComponent(candidateSha)}`, { signal })} />}
    <div><Button variant="soft" size="1" onClick={openChecks}>{copy.viewCheckDetails}</Button></div>
  </section>
}
