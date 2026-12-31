import { Button, Dialog, IconButton } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { Download, FileText, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Attachment } from '@agent-devdesk/contracts'
import { api } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'

function size(bytes: number) {
  return bytes < 1024 * 1024 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

export function ImagePreview({ blob, name, inline = false, onLoad, onError }: {
  blob: Blob; name: string; inline?: boolean; onLoad?: () => void; onError?: () => void
}) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    const source = URL.createObjectURL(blob)
    setUrl(source)
    return () => URL.revokeObjectURL(source)
  }, [blob])
  if (!url) return <span className="attachment-image" aria-hidden />
  return <Dialog.Root>
    <Dialog.Trigger>
      <Button type="button" variant="ghost" className={inline ? 'inline-media-open' : 'attachment-image'}
        aria-label={copy.previewAttachment(name)}>
        <img src={url} alt={name} onLoad={onLoad} onError={onError} />
      </Button>
    </Dialog.Trigger>
    <Dialog.Content className="attachment-preview" maxWidth="min(92vw, 1040px)" aria-describedby={undefined}>
      <header>
        <Dialog.Title size="2" m="0">{name}</Dialog.Title>
        {!inline && <IconButton variant="ghost" asChild><a href={url} download={name} aria-label={copy.downloadAttachment(name)}><Download size={17} /></a></IconButton>}
        <Dialog.Close><IconButton type="button" variant="ghost" aria-label={copy.close}><X size={18} /></IconButton></Dialog.Close>
      </header>
      <img src={url} alt={name} />
    </Dialog.Content>
  </Dialog.Root>
}

function FileLabel({ file }: { file: File | Attachment }) {
  const status = 'status' in file ? file.status : undefined
  return <><FileText size={20} /><span><strong>{file.name}</strong><small>{size(file.size)}
    {status === 'stored' && copy.originalOnly}{status === 'excerpt' && copy.excerptOnly}</small></span></>
}

export function DraftAttachments({ files, disabled, remove }: { files: File[]; disabled: boolean; remove: (index: number) => void }) {
  if (!files.length) return null
  return <div className="attachment-list">
    {files.map((file, index) => <div className="attachment-draft" key={file.name + index}>
      {/^image\/(png|jpeg|gif|webp)$/i.test(file.type) || /\.(png|jpe?g|gif|webp)$/i.test(file.name)
        ? <ImagePreview blob={file} name={file.name} />
        : <div className="attachment-file" title={file.name}><FileLabel file={file} /></div>}
      <IconButton type="button" disabled={disabled} className="attachment-remove" aria-label={copy.removeAttachment(file.name)}
        onClick={() => remove(index)}><X size={12} /></IconButton>
    </div>)}
  </div>
}

function SavedAttachment({ file }: { file: Attachment }) {
  const image = file.status === 'image'
  const query = useQuery({
    queryKey: ['attachment', file.id], enabled: image, staleTime: Infinity, gcTime: 30000,
    queryFn: ({ signal }) => api.attachment(file.id, file.mimeType, signal),
  })
  async function download() {
    const { data } = await query.refetch()
    if (!data) return
    const link = document.createElement('a')
    link.href = URL.createObjectURL(data)
    link.download = file.name
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  }
  if (image && query.isPending) return <span className="attachment-image" aria-hidden />
  if (image && query.data) return <ImagePreview name={file.name} blob={query.data} />
  return <Button type="button" variant="ghost" className="attachment-file" loading={query.isFetching}
    onClick={download} title={file.name} aria-label={copy.downloadAttachment(file.name)}>
    {query.isError ? copy.retry : <FileLabel file={file} />}<Download size={14} />
  </Button>
}

export function MessageAttachments({ files }: { files?: Attachment[] }) {
  if (!files?.length) return null
  return <div className="attachment-list">{files.map(file => <SavedAttachment file={file} key={file.id} />)}</div>
}
