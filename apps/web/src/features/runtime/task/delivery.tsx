import { Button, Dialog, IconButton, TextArea } from '@radix-ui/themes'
import { useEffect, useState } from 'react'
import { useMutation, type UseQueryResult } from '@tanstack/react-query'
import type { Check, Task, TaskMonitorView } from '@agent-devdesk/contracts/engine/contracts.js'
import type {
  DeliveryDetail,
  DeliveryEvidence,
  DeliveryMaterial,
} from '@agent-devdesk/contracts/engine/delivery.js'
import { Lines, Pending, useRead, type Context } from './shared'
import { t } from './zh-CN'
import { X } from 'lucide-react'
import { actionLabel, copy } from '../../../shared/i18n/zh-CN'
import { MarkdownBody } from '../../../shared/ui/ui'
import { ComparePrototype, saveBlob } from '../prototype'
import { p } from '../prototype/zh-CN'
import { ReviewCriteria, ReviewDiff } from '../../task-detail/review-summary'

export function Delivery({ ctx, task, initialRevision }: { ctx: Context; task: Task; initialRevision?: number }) {
  const query = useRead(ctx, 'versions', ctx.api.deliveries)
  const monitor = useRead(ctx, 'monitor', ctx.api.monitor)
  const [selected, setSelected] = useState(initialRevision)
  const revision = selected ?? query.data?.currentRevision ?? query.data?.versions[0]?.revision
  return (
    <>
      {task.result && (
        <section>
          <h4>{t.result}</h4>
          <p>{task.result.summary}</p>
          <small>
            {t.merged} · {task.result.mergeSha}
          </small>
          {task.result.url && (
            <p>
              <ResultLink url={task.result.url} /> · {task.result.previewStatus}
            </p>
          )}
        </section>
      )}
      {query.error || !query.data ? (
        <Pending query={query} />
      ) : revision ? (
        <section>
          <div className="runtime-task-row">
            {query.data.versions.map((v) => (
              <Button
                key={v.revision}
                size="1"
                variant={revision === v.revision ? 'solid' : 'soft'}
                aria-pressed={revision === v.revision}
                onClick={() => setSelected(v.revision)}
              >
                {t.version} {v.revision} · {t.phase[v.phase]}{' '}
                {query.data.currentRevision === v.revision && t.current}
              </Button>
            ))}
          </div>
          <Version key={revision} ctx={ctx} revision={revision} task={task} checks={monitor.data?.delivery.checks} />
        </section>
      ) : (
        <p>{t.empty}</p>
      )}
      <Checks monitor={monitor} />
    </>
  )
}

function Checks({ monitor }: { monitor: UseQueryResult<TaskMonitorView> }) {
  if (monitor.error || !monitor.data) return <Pending query={monitor} />
  const { files, filesComplete, filesNote, checks } = monitor.data.delivery
  return (
    <>
      <details>
        <summary>
          {t.files} · {files.length}
        </summary>
        {!filesComplete && <p>{filesNote || t.partial}</p>}
        {files.map((f) => (
          <p key={f.source + f.path}>
            {f.path} · {f.source}
          </p>
        ))}
      </details>
      <h4>
        {t.checks} · {checks.length}
      </h4>
      {checks.map((check) => (
        <details key={check.id}>
          <summary>
            {check.name} · {check.phase && t.stage[check.phase]} · {t.exit} {check.exitCode}
          </summary>
          <p>
            {t.goal} {check.goalRevision} · {t.version} {check.deliveryRevision ?? '—'} ·{' '}
            {new Date(check.createdAt).toLocaleString()}
          </p>
          <small>
            {check.codeSha} {check.candidateId} {check.instanceId}
          </small>
          <pre>
            {check.command}
            {'\n'}
            {check.output}
          </pre>
        </details>
      ))}
    </>
  )
}

function Version({ ctx, revision, task, checks }: { ctx: Context; revision: number; task: Task; checks?: Check[] }) {
  const query = useRead(ctx, 'version-' + revision, (signal) => ctx.api.delivery(revision, signal))
  if (query.error || !query.data) return <Pending query={query} />
  const { version: v, current, review, target } = query.data
  const historical = !current || task.goalRevision !== v.goalRevision || !!v.invalidation
  const reviewable = current && review && task.status === 'pending_review' && task.goalRevision === v.goalRevision
  const targetMoved = !!target?.currentSha && target.currentSha !== target.expectedSha
  const phase = v.application?.status === 'applied' ? 'integrated' : 'candidate'
  const matchedChecks = checks?.filter(check => check.phase === phase && check.codeSha === v.candidateSha &&
    check.goalRevision === v.goalRevision && check.deliveryRevision === v.revision)
  const checkKinds = v.verification === 'web' ? ['test', 'browser'] as const : ['test'] as const
  const evidence = v.evidence.map((item) => (
    <Evidence key={item.id} ctx={ctx} revision={revision} item={item} />
  ))
  return (
    <>
      <section className="task-review panel" aria-label={copy.deliveryReview}>
        <h2>{copy.deliveryReview} · {t.phase[v.phase]}</h2>
        <p>{v.summary}</p>
        <dl className="metadata">
          <div><dt>{t.goal}</dt><dd>{v.goalRevision}</dd></div>
          <div><dt>{v.legacyRecovery ? t.legacy : t.candidate}</dt><dd><code>{v.candidateSha}</code></dd></div>
          {target && <>
            <div><dt>{copy.branch}</dt><dd><code>{target.branch}</code></dd></div>
            <div><dt>{copy.baseCommit}</dt><dd><code>{target.expectedSha}</code></dd></div>
            <div><dt>{copy.targetSha}</dt><dd>{target.currentSha ? <code>{target.currentSha}</code> : copy.unavailable}</dd></div>
          </>}
        </dl>
        {historical && <p>{copy.staleCheck}</p>}
        {reviewable && <p>{targetMoved ? copy.targetChangedReview : target?.currentSha ? copy.targetMatches : copy.targetUnreadable}</p>}
        {(v.invalidation?.reason || v.blockedReason || review?.blockedReason) && <p>{v.invalidation?.reason || v.blockedReason || review?.blockedReason}</p>}
        {!v.legacyRecovery && <ul className="task-review-checks">
          {checkKinds.map(kind => {
            const check = matchedChecks?.findLast(item => item.kind === kind)
            const historicalCheck = historical || (phase === 'candidate' && targetMoved)
            return <li key={kind}><span>{t.reviewCheck[kind]}</span><small data-check={historicalCheck || !check ? undefined : check.exitCode === 0}>
              {!checks ? copy.waiting : !check ? copy.checkNotRun : historicalCheck ? copy.staleCheck : check.exitCode === 0 ? copy.checkPassed : copy.checkFailed}
            </small></li>
          })}
        </ul>}
        {task.goalRevision === v.goalRevision && <ReviewCriteria criteria={task.criteria} />}
        {!v.legacyRecovery && <ReviewDiff queryKey={[...ctx.keyParts, 'version-diff', revision]}
          read={signal => ctx.api.deliveryDiff(revision, signal)} />}
      </section>
      {reviewable && <Review ctx={ctx} review={review} revision={revision} target={target} />}
      <h4>{t.usage}</h4>
      <p>{v.usage}</p>
      <Lines title={t.limitations} items={v.limitations} />
      <Lines title={t.unverified} items={v.unverified} />
      <h4>
        {t.evidence} · {v.evidence.length}
      </h4>
      {task.goalRevision === v.goalRevision ? (
        <ComparePrototype project={ctx.project} task={task}>{evidence}</ComparePrototype>
      ) : (
        <>
          {!!task.prototypes?.length && <p>{p.earlier}</p>}
          {evidence}
        </>
      )}
      {v.decision && (
        <p>
          {v.decision.kind === 'approved'
            ? v.decision.source === 'policy'
              ? t.automatic
              : t.approved
            : v.decision.feedback}{' '}
          · {new Date(v.decision.decidedAt).toLocaleString()}
        </p>
      )}
      {v.application && (
        <p>
          {v.application.status === 'applied'
            ? t.merged + ' · ' + v.application.mergeSha
            : v.application.reason}
        </p>
      )}
    </>
  )
}

function Review({
  ctx,
  revision,
  review,
  target,
}: {
  ctx: Context
  revision: number
  review: NonNullable<DeliveryDetail['review']>
  target?: DeliveryDetail['target']
}) {
  const [text, setText] = useState('')
  const [confirm, setConfirm] = useState(false)
  const token = review.decisionToken
  const action = useMutation({
    mutationFn: (submit: () => Promise<unknown>) => submit(),
    onSuccess: () => {
      setText('')
      setConfirm(false)
    },
    onSettled: ctx.reload,
  })
  const content = text.trim()
  const targetMoved = !!target?.currentSha && target.currentSha !== target.expectedSha
  const canApprove = review.canApprove && (!target || !!target.currentSha && !targetMoved)
  return (
    <section>
      {(review.canRequest || review.canRequestChanges) && (
        <TextArea
          aria-label={t.feedback}
          placeholder={t.feedback}
          maxLength={50000}
          value={text}
          disabled={action.isPending}
          onChange={(e) => {
            setText(e.target.value)
            setConfirm(false)
            action.reset()
          }}
        />
      )}
      <div className="runtime-task-row">
        {review.canRequest && (
          <>
            <Button
              variant="soft"
              disabled={action.isPending || !content}
              onClick={() =>
                action.mutate(() => ctx.api.requestDelivery(revision, { kind: 'message', content }))
              }
            >
              {t.message}
            </Button>
            <Button
              variant="soft"
              disabled={action.isPending || !!content}
              onClick={() => action.mutate(() => ctx.api.requestDelivery(revision, { kind: 'run' }))}
            >
              {t.run}
            </Button>
          </>
        )}
        {review.canRequestChanges && token && (
          <Button
            variant="soft"
            disabled={action.isPending || !content}
            onClick={() =>
              action.mutate(() =>
                ctx.api.decideDelivery(revision, {
                  decision: 'request_changes',
                  feedback: content,
                  decisionToken: token,
                }),
              )
            }
          >
            {t.changes}
          </Button>
        )}
        {targetMoved && review.canRequestChanges && token && (
          <Button disabled={action.isPending || !!content} onClick={() => action.mutate(() => ctx.api.decideDelivery(revision, {
            decision: 'request_changes', decisionToken: token, feedback: t.refreshCandidateFeedback,
          }))}>{actionLabel.refresh}</Button>
        )}
        {canApprove &&
          token &&
          (confirm ? (
            <>
              <Button
                disabled={action.isPending}
                onClick={() =>
                  action.mutate(() =>
                    ctx.api.decideDelivery(revision, { decision: 'approve', decisionToken: token }),
                  )
                }
              >
                {t.confirm} · {revision}
              </Button>
              <Button variant="soft" disabled={action.isPending} onClick={() => setConfirm(false)}>
                {t.cancel}
              </Button>
            </>
          ) : (
            <Button disabled={action.isPending || !!content} onClick={() => setConfirm(true)}>
              {t.approve}
            </Button>
          ))}
      </div>
      {action.error && <p role="alert">{action.error.message}</p>}
      {action.isSuccess && <p role="status">{t.sent}</p>}
    </section>
  )
}

function Evidence({ ctx, revision, item }: { ctx: Context; revision: number; item: DeliveryEvidence }) {
  const [open, setOpen] = useState(false)
  const download = useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      const response = await ctx.api.evidence(revision, id, true)
      saveBlob(await response.blob(), name)
    },
  })
  function material(id: string, m: DeliveryMaterial) {
    return (
      <>
        {open && m.available && m.view !== 'download' && (
          <Preview key={id} ctx={ctx} revision={revision} id={id} material={m} />
        )}
        <Button
          size="1"
          variant="soft"
          disabled={!m.available || download.isPending}
          onClick={() => download.mutate({ id, name: m.name })}
        >
          {m.available ? t.download : t.unavailable} · {m.name}
        </Button>
      </>
    )
  }
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        {item.title} · {t.stage[item.phase]}
      </summary>
      <p>{item.description}</p>
      {'check' in item && (
        <>
          <p>
            {t.exit} {item.check.exitCode} {item.check.truncated && t.truncated}
          </p>
          <pre>
            {item.check.command}
            {'\n'}
            {item.check.output}
          </pre>
        </>
      )}
      {item.kind === 'run' && (
        <p>
          {item.url && <><ResultLink url={item.url} /> · </>}{item.instanceId} · {item.verifiedAt}
        </p>
      )}
      {'material' in item && material(item.id, item.material)}
      {item.kind === 'comparison' &&
        (['before', 'after'] as const).map((key) => (
          <section key={key}>
            <p>
              {t[key]} · {item[key].title} · {item[key].codeSha}
            </p>
            {material(item[key].evidenceId, item[key].material)}
          </section>
        ))}
      {download.error && <p role="alert">{download.error.message}</p>}
    </details>
  )
}

function ResultLink({ url }: { url: string }) {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return <>{url}</>
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
    return <>{url}</>
  return <a className="runtime-result-link" href={parsed.href} target="_blank" rel="noopener noreferrer"
    title={p.open}>{url}</a>
}

function Preview({ ctx, revision, id, material }: {
  ctx: Context; revision: number; id: string; material: DeliveryMaterial
}) {
  // Keep each reader attached to its frozen evidence, independent of the live event cursor.
  const frozen = { ...ctx, keyParts: ['evidence', ...ctx.keyParts] }
  const query = useRead(frozen, 'preview-' + revision + '-' + id, async (signal) => {
    const response = await ctx.api.evidence(revision, id, false, signal)
    if (material.view === 'document') return response.text()
    return response.blob()
  })
  if (query.error || query.data === undefined) return <Pending query={query} />
  if (typeof query.data === 'string') return <DocumentView name={material.name} text={query.data} />
  return <MediaView material={material} blob={query.data} />
}

function DocumentView({ name, text }: { name: string; text: string }) {
  const markdown = /\.(md|markdown)$/i.test(name)
  const [render, setRender] = useState(markdown)
  return <>
    {markdown && <Button size="1" variant="outline" onClick={() => setRender(!render)}>
      {render ? p.text : p.markdown}
    </Button>}
    <div className="runtime-evidence-doc" tabIndex={0} aria-label={name}>
      {render ? <MarkdownBody>{text}</MarkdownBody> : <pre>{text}</pre>}
    </div>
  </>
}

function MediaView({ material, blob }: { material: DeliveryMaterial; blob: Blob }) {
  const [url, setUrl] = useState('')
  const [actual, setActual] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => {
    const src = URL.createObjectURL(blob)
    setError(false)
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [blob])
  if (!url) return null
  if (error) return <p role="alert">{p.mediaFailed}</p>
  return <div className="runtime-media">
    {material.view === 'video' ?
      <video controls preload="metadata" src={url} aria-label={material.name} onError={() => setError(true)} /> :
      <Dialog.Root>
        <Dialog.Trigger>
          <button type="button" className="image-trigger" aria-label={p.zoom + ' · ' + material.name}>
            <img alt={material.name} src={url} onError={() => setError(true)} />
          </button>
        </Dialog.Trigger>
        <Dialog.Content maxWidth="94vw" aria-describedby={undefined}>
          <div className="prototype-heading">
            <Dialog.Title mb="0">{material.name}</Dialog.Title>
            <Button size="1" variant="outline" onClick={() => setActual(!actual)}>{actual ? p.fit : p.actualSize}</Button>
            <Dialog.Close><IconButton variant="ghost" aria-label={copy.close}><X size={18} /></IconButton></Dialog.Close>
          </div>
          <div className="runtime-image-stage" tabIndex={0} data-actual={actual}>
            <img alt={material.name} src={url} />
          </div>
        </Dialog.Content>
      </Dialog.Root>}
  </div>
}
