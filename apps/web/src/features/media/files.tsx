import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@radix-ui/themes'
import { Download } from 'lucide-react'
import type { MediaAsset, MediaScope } from '@agent-devdesk/contracts'
import { ErrorBox, Loading } from '../../shared/ui/ui'
import { ImagePreview } from '../session/attachments'
import { media, mediaScopeKey } from './api'
import { mediaText as t } from './zh-CN'

function useMediaFile(scope: MediaScope, id: string) {
  const [url, setUrl] = useState('')
  const query = useQuery({
    queryKey: [...mediaScopeKey(scope), 'file', id], queryFn: ({ signal }) => media.file(scope, id, signal),
    retry: false, staleTime: Infinity, gcTime: 0,
  })
  useEffect(() => {
    if (!query.data) { setUrl(''); return }
    const url = URL.createObjectURL(query.data)
    setUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [query.data])
  return { query, url }
}

export function Thumbnail({ scope, file }: { scope: MediaScope; file: MediaAsset }) {
  const { query, url } = useMediaFile(scope, file.id)
  return query.isError ? <small>{t.fileError}</small> : url ? <img src={url} alt="" /> : null
}

export function MediaPreview({ scope, file, reference }: { scope: MediaScope; file: MediaAsset; reference?: boolean }) {
  const { query, url } = useMediaFile(scope, file.id)
  if (query.isPending) return <Loading />
  if (!query.data) return <ErrorBox error={query.error} retry={() => void query.refetch()} />
  return <div className="media-result">
    <ImagePreview name={file.name} blob={query.data} />
    <div>
      <strong>{file.name}</strong>
      <small>{file.width && file.height && file.width + ' × ' + file.height + ' · '}{Math.ceil(file.size / 1024)} KiB</small>
      {file.frames && <small>{t.frames(file.frames, file.durationMs ?? 0, file.loop ?? 0)}</small>}
      {url && !reference && file.source === 'result' && <Button type="button" asChild size="1" variant="soft">
        <a href={url} download={file.name}><Download size={14} />{t.download}</a>
      </Button>}
    </div>
  </div>
}
