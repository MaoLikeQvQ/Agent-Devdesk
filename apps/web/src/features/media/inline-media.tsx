import { useQuery } from '@tanstack/react-query'
import { LoaderCircle } from 'lucide-react'
import { useInView } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import type { MediaAsset, MediaScope } from '@agent-devdesk/contracts'
import type { SessionTrace } from '@agent-devdesk/contracts/engine/trace.js'
import { ImagePreview } from '../session/attachments'
import { latestTraces } from '../session/trace-groups'
import { mediaSessionQuery } from './api'
import { useMediaFile } from './files'
import { mediaText as t } from './zh-CN'

const generators = new Set(['generate_image', 'edit_image', 'generate_gif'])

export function InlineMedia({ scope, entries, live = false }: {
  scope: MediaScope; entries?: SessionTrace[]; live?: boolean
}) {
  if (!entries?.some(entry => entry.kind === 'tool' && (entry.mediaAssetId || (live && generators.has(entry.name))))) return null
  const ids = new Set<string>()
  let running = false
  for (const entry of latestTraces(entries)) {
    if (entry.kind !== 'tool') continue
    if (entry.status === 'completed' && entry.mediaAssetId) ids.add(entry.mediaAssetId)
    if (live && entry.status === 'running' && generators.has(entry.name)) running = true
  }
  return <>
    {Array.from(ids, id => <InlineResult key={id} scope={scope} id={id} />)}
    {running && <MediaProgress scope={scope} />}
  </>
}

function ImageLoading({ label }: { label: string }) {
  return <div className="inline-media-progress" role="status">
    <LoaderCircle className="spinner" size={23} aria-hidden />
    <span>{label}</span>
  </div>
}

function MediaProgress({ scope }: { scope: MediaScope }) {
  const { data: job } = useQuery({
    ...mediaSessionQuery(scope), staleTime: 0, refetchInterval: 1000,
    select: session => session.jobs.find(job => job.status === 'pending' || job.status === 'running'),
  })
  if (!job) return <ImageLoading label={t.preparing} />
  if (job.status === 'pending') return <ImageLoading label={t.status.pending} />
  const count = job.requestedCount > 1 ? ' · ' + t.usage(job.completedCount, job.requestedCount) : ''
  return <ImageLoading label={t.working[job.request.kind] + count} />
}

function InlineResult({ scope, id }: { scope: MediaScope; id: string }) {
  // Read the same session record as the panel. Deleted results must disappear
  // from old replies without substituting another image from the same turn.
  const { data, isError, isFetchedAfterMount, refetch } = useQuery({
    ...mediaSessionQuery(scope), staleTime: 0,
    select: session => session.jobs.find(job => job.status === 'succeeded' && job.asset?.id === id)?.asset
      ?? (session.jobs.some(job => job.status === 'running' || job.status === 'pending') ? 'busy' as const : null),
  })
  // 完成事件可能赶上生成中的最后一次轮询。只补查一次，已删除的历史图不反复请求。
  const [checked, setChecked] = useState(false)
  useEffect(() => {
    if (checked || !isFetchedAfterMount || isError) return
    if (data === 'busy') void refetch({ cancelRefetch: false }).then(() => setChecked(true))
    else setChecked(true)
  }, [checked, data, isError, isFetchedAfterMount, refetch])
  if (isError) return <small role="status">{t.fileError}</small>
  if (!data || data === 'busy') return checked ? null : <ImageLoading label={t.loading} />
  return <InlineImage scope={scope} file={data} />
}

function InlineImage({ scope, file }: { scope: MediaScope; file: MediaAsset }) {
  const container = useRef<HTMLDivElement>(null)
  const visible = useInView(container, { once: true, margin: '240px' })
  const query = useMediaFile(scope, file.id, visible)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  if (query.isError || state === 'failed') return <small role="status">{t.fileError}</small>
  const ratio = file.width && file.height ? file.width / file.height : 1
  return <div ref={container} className="inline-media" aria-busy={state === 'loading'}
    style={{ aspectRatio: ratio, width: file.width, maxWidth: `min(100%, 520px, ${ratio * 60}vh)` }}>
    {query.data && <ImagePreview inline blob={query.data} name={file.mimeType === 'image/gif' ? t.gifResult : t.imageResult}
      onLoad={() => setState('ready')} onError={() => setState('failed')} />}
    {state === 'loading' && <ImageLoading label={t.loading} />}
  </div>
}
