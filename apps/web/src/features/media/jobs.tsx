import { useState } from 'react'
import { Button } from '@radix-ui/themes'
import { useMutation } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import type { MediaAsset, MediaJob, MediaRequest, MediaScope } from '@agent-devdesk/contracts'
import { ErrorBox } from '../../shared/ui/ui'
import { media } from './api'
import { MediaPreview } from './files'
import { mediaText as t } from './zh-CN'

interface Props {
  job: MediaJob
  scope: MediaScope
  assets: MediaAsset[]
  busy: boolean
  refresh: () => void
  onConfirmed: (job: MediaJob) => void
}

function Description({ input, assets }: { input: MediaRequest; assets: MediaAsset[] }) {
  if (input.kind !== 'gif') return <p className="media-prompt">{input.prompt}</p>
  return <ol className="media-script">
    {input.frames.map((frame, index) => <li key={index}>
      <span>{'prompt' in frame ? frame.prompt : assets.find(item => item.id === frame.assetId)?.name ?? t.missingAsset}</span>
      <small>{frame.durationMs} ms</small>
    </li>)}
  </ol>
}

export function Job({ job, scope, assets, busy, refresh, onConfirmed }: Props) {
  const [removing, setRemoving] = useState(false)
  const action = useMutation({
    mutationFn: (type: 'confirm' | 'cancel' | 'remove') => type === 'remove'
      ? media.remove(scope, job.id, 'job') : media.action(scope, job.id, type),
    onSuccess: (updated, type) => {
      if (type === 'confirm' && 'status' in updated && updated.status === 'running' && updated.id === job.id) onConfirmed(updated)
    },
    onSettled: refresh,
  })
  const { status, request: input, model } = job
  const reference = input.kind === 'edit' ? assets.find(item => item.id === input.assetId) : undefined
  const pending = status === 'pending'
  const running = status === 'running'
  const description = <Description input={input} assets={assets} />
  return <article className="media-stack media-job" data-status={status}>
    <div className="media-row">
      <strong>{pending ? t.pendingTitle : t.kinds[input.kind]}</strong>
      <span className="media-job-status" role="status">
        {running && <LoaderCircle className="spinner" size={14} />}{t.status[status]}
      </span>
      <small>{t.source[job.initiatedBy]} · {new Date(job.createdAt).toLocaleString()}</small>
    </div>
    {model && <div className="media-model-info">
      <strong>{[model.name !== model.modelId && model.name, model.modelId, input.aspectRatio, input.size].filter(Boolean).join(' · ')}</strong>
      <small>{t.apis[model.api]} · {model.baseUrl}</small>
    </div>}
    {pending ? <>
      <p>{t.billing(job.requestedCount)}</p>
      {reference && <><p>{t.privacy}</p><MediaPreview scope={scope} file={reference} reference /></>}
      {description}
    </> : !running && <details><summary>{input.kind === 'edit' ? t.editPrompt : t.prompt}</summary>{description}</details>}
    {running && job.requestedCount > 0 && <p>{t.usage(job.completedCount, job.requestedCount)} · {t.stopNotice}</p>}
    {job.asset && <MediaPreview scope={scope} file={job.asset} />}
    {job.error && <p role="alert">{job.error}</p>}
    {!pending && !running && <small>{!job.requestedCount ? t.local : !job.sentCount ? t.notSent
      : [t.sent(job.sentCount), job.costUsd !== undefined && job.sentCount === job.completedCount
        ? t.cost(job.costUsd) : t.unknownCost].join(' · ')}</small>}
    <div className="media-row">
      {(pending || running) ? <>
        {pending && <Button type="button" loading={action.isPending && action.variables === 'confirm'}
          disabled={action.isPending || (input.kind === 'edit' && !reference)} onClick={() => action.mutate('confirm')}>{t.confirm}</Button>}
        <Button type="button" variant="soft" color="gray" loading={action.isPending && action.variables === 'cancel'}
          disabled={action.isPending} onClick={() => action.mutate('cancel')}>{pending ? t.cancel : t.stop}</Button>
      </> : removing ? <>
        <Button type="button" size="1" variant="soft" color="gray" onClick={() => setRemoving(false)}>{t.cancel}</Button>
        <Button type="button" size="1" color="red" loading={action.isPending} disabled={busy}
          onClick={() => action.mutate('remove')}>{t.confirmRemove}</Button>
      </> : <>
        <Button type="button" size="1" variant="outline" color="gray" disabled={busy}
          onClick={() => setRemoving(true)}>{t.deleteRecord}</Button>
      </>}
    </div>
    <ErrorBox error={action.error} />
  </article>
}
