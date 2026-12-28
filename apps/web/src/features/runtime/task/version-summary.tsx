import type { UseQueryResult } from '@tanstack/react-query'
import type { DeliveryDetail, Task, TaskMonitorView } from '@agent-devdesk/contracts/engine/contracts.js'
import { copy } from '../../../shared/i18n/zh-CN'
import { ReviewCriteria, ReviewDiff, ReviewRisks } from '../../task-detail/review-summary'
import { reviewText as text } from '../../task-detail/review-zh-CN'
import { versionChecks } from './review-model'
import type { Context } from './shared'
import { t } from './zh-CN'

export function VersionSummary({ ctx, task, detail, current, monitor }: {
  ctx: Context; task: Task; detail: DeliveryDetail; current: boolean; monitor: UseQueryResult<TaskMonitorView>
}) {
  const { version: v, target, review } = detail
  const moved = !!target?.currentSha && target.currentSha !== target.expectedSha
  const integrated = v.application?.status === 'applied'
  const stale = !current || (!integrated && moved)
  const pending = current && task.status === 'pending_review' && v.phase === 'pending_review'
  const reason = v.invalidation?.reason || v.blockedReason || review?.blockedReason
  const rows = monitor.isSuccess ? versionChecks(v, monitor.data) : undefined
  const files = monitor.isSuccess && monitor.data.taskId === task.id && monitor.data.delivery.goalRevision === v.goalRevision
    ? monitor.data.delivery : undefined
  return <section className="task-review panel" aria-label={copy.deliveryReview}>
    <h2>{copy.deliveryReview} · {t.version} {v.revision} · {t.phase[v.phase]}</h2>
    {stale && <p>{copy.staleCheck} · {text.historical}</p>}
    <p>{v.summary}</p>
    {reason && <p className="review-risk">{reason}</p>}
    <ReviewRisks {...v} />
    {!v.legacyRecovery && !stale && <>
      <strong>{integrated ? copy.mergedEvidence : copy.currentEvidence}</strong>
      {rows ? <ul className="task-review-checks review-results">
        {rows.map(({ kind, check }) => <li key={kind}><span>{t.reviewCheck[kind]}</span>
          <small data-check={check && check.exitCode === 0}>
            {!check ? copy.checkNotRun : check.exitCode === 0 ? copy.checkPassed : copy.checkFailed}
          </small></li>)}
      </ul> : <p>{monitor.isPending ? t.loading : text.noProjection}</p>}
    </>}
    {!stale && files && <details><summary>{text.changes} · {files.files.length}{!files.filesComplete && ` · ${text.filesPartial}`}</summary>
      {!files.filesComplete && <p>{files.filesNote || t.partial}</p>}
      {files.files.map(file => <p key={file.path}>{file.path} · {file.source}</p>)}
    </details>}
    {!v.legacyRecovery && <ReviewDiff queryKey={[...ctx.keyParts, 'version-diff', v.revision]}
      read={signal => ctx.api.deliveryDiff(v.revision, signal)} />}
    {task.goalRevision === v.goalRevision && <ReviewCriteria criteria={task.criteria} />}
    <details><summary>{text.identity} · {target && `${target.branch} · `}<code>{v.candidateSha.slice(0, 10)}</code></summary>
      <dl className="metadata">
        <div><dt>{t.goal}</dt><dd>{v.goalRevision}</dd></div>
        <div><dt>{v.legacyRecovery ? t.legacy : t.candidate}</dt><dd><code>{v.candidateSha}</code></dd></div>
        {target && <>
          <div><dt>{copy.branch}</dt><dd><code>{target.branch}</code></dd></div>
          <div><dt>{copy.baseCommit}</dt><dd><code>{target.expectedSha}</code></dd></div>
          <div><dt>{copy.targetSha}</dt><dd>{target.currentSha ? <code>{target.currentSha}</code> : copy.unavailable}</dd></div>
        </>}
      </dl>
    </details>
    {pending && <p>{moved ? copy.targetChangedReview : target && !target.currentSha ? copy.targetUnreadable :
      review?.canApprove && review.decisionToken ? text.awaiting : !reason && text.unavailable}</p>}
  </section>
}
