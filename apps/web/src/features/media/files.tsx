import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Button, IconButton } from '@radix-ui/themes'
import { Download, Trash2, Upload } from 'lucide-react'
import type { MediaAsset, MediaScope } from '@agent-devdesk/contracts'
import { ErrorBox, Loading } from '../../shared/ui/ui'
import { ImagePreview } from '../session/attachments'
import { media, mediaScopeKey } from './api'
import { mediaText as t } from './zh-CN'

export function useMediaFile(scope: MediaScope, id: string, enabled = true) {
  return useQuery({
    queryKey: [...mediaScopeKey(scope), 'file', id], queryFn: ({ signal }) => media.file(scope, id, signal),
    enabled, retry: false, staleTime: Infinity, gcTime: 0,
  })
}

function Thumbnail({ scope, file }: { scope: MediaScope; file: MediaAsset }) {
  const query = useMediaFile(scope, file.id)
  return query.isError ? <small>{t.fileError}</small> : query.data ? <ImagePreview blob={query.data} name={file.name} /> : null
}

export function SessionAssets({ scope, assets, busy, refresh }: {
  scope: MediaScope; assets: MediaAsset[]; busy: boolean; refresh: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [shown, show] = useState(8)
  const [removing, setRemoving] = useState<string>()
  const upload = useMutation({
    mutationFn: async (files: File[]) => {
      for (const file of files) await media.upload(scope, file)
    },
    onSettled: refresh,
    gcTime: 0,
  })
  const remove = useMutation({
    mutationFn: (id: string) => media.remove(scope, id, 'upload'),
    onSuccess: () => setRemoving(undefined),
    onSettled: refresh,
  })
  return <div className="media-stack">
    <div className="media-row">
      <input ref={input} type="file" hidden accept="image/png,image/jpeg,image/webp" multiple
        onChange={e => {
          if (e.target.files?.length) upload.mutate(Array.from(e.target.files))
          e.target.value = ''
        }} />
      <Button type="button" variant="soft" size="1" loading={upload.isPending} onClick={() => input.current?.click()}>
        <Upload size={14} />{t.upload}
      </Button>
      <small>{t.fileLimit}</small>
    </div>
    <small>{t.assetHint}</small>
    <ErrorBox error={upload.error ?? remove.error} />
    <div className="media-gallery">
      {assets.slice(0, shown).map(asset => <div className="media-tile" key={asset.id}>
        <Thumbnail scope={scope} file={asset} />
        <span title={asset.name}>{asset.name}</span>
        {asset.source === 'upload' && <IconButton type="button" size="1" variant="solid" color="gray"
          aria-label={t.removeImage(asset.name)} disabled={busy || remove.isPending} onClick={() => setRemoving(asset.id)}>
          <Trash2 size={13} />
        </IconButton>}
        {removing === asset.id && <div className="media-row">
          <Button size="1" type="button" variant="soft" color="red" disabled={busy} loading={remove.isPending}
            onClick={() => remove.mutate(asset.id)}>{t.confirmRemove}</Button>
          <Button size="1" type="button" variant="soft" onClick={() => setRemoving(undefined)}>{t.cancel}</Button>
        </div>}
      </div>)}
    </div>
    {assets.length > shown && <Button type="button" size="1" variant="soft" className="media-fit"
      onClick={() => show(n => n + 8)}>{t.more}</Button>}
  </div>
}

export function MediaPreview({ scope, file, reference }: { scope: MediaScope; file: MediaAsset; reference?: boolean }) {
  const query = useMediaFile(scope, file.id)
  const [url, setUrl] = useState('')
  const download = !reference && file.source === 'result' ? query.data : undefined
  useEffect(() => {
    if (!download) { setUrl(''); return }
    const url = URL.createObjectURL(download)
    setUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [download])
  if (query.isPending) return <Loading />
  if (!query.data) return <ErrorBox error={query.error} retry={() => void query.refetch()} />
  return <div className="media-result">
    <ImagePreview name={file.name} blob={query.data} />
    <div>
      <strong>{file.name}</strong>
      <small>{file.width && file.height && file.width + ' × ' + file.height + ' · '}{Math.ceil(file.size / 1024)} KiB</small>
      {file.frames && <small>{t.frames(file.frames, file.durationMs ?? 0, file.loop ?? 0)}</small>}
      {url && <Button type="button" asChild size="1" variant="soft">
        <a href={url} download={file.name}><Download size={14} />{t.download}</a>
      </Button>}
    </div>
  </div>
}
