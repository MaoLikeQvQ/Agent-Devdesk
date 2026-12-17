import { Button, Dialog, IconButton } from '@radix-ui/themes'
import { ExternalLink, Maximize2, X } from 'lucide-react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { Message, Proposal, Task } from '@agent-devdesk/contracts/engine/contracts.js'
import type { PrototypeReference } from '@agent-devdesk/contracts/engine/prototype.js'
import type { EngineProject } from '../../../engine'
import { Choice, ErrorBox, Loading } from '../../../shared/ui/ui'
import { copy } from '../../../shared/i18n/zh-CN'
import { p } from './zh-CN'
import { previewFragment } from './navigation'
import './reader.css'

type Option = {
  id: string
  label: string
  description?: string
  prototype?: PrototypeReference
  review?: { sessionId: string; name: string }
  inline?: { sessionId: string; messageId: string; revision: number; format: string }
}
type ViewerProps = { project: EngineProject; options: Option[]; title: string; initial?: string }

function prototypeClient(project: EngineProject, option: Option) {
  if (option.review) return project.prototype('reviews', option.review.sessionId, option.review.name)
  if (!option.prototype) return
  const [owner, id, , name] = option.prototype.path.split('/')
  if (owner === 'sessions' || owner === 'tasks') return project.prototype(owner, id, name)
}

export function saveBlob(blob: Blob, name: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

type Navigation = { fragment: string; onView: (fragment: string) => void; onClose?: () => void }

function Frame({ src, title, onClose, retry, onView }: {
  src: string; title: string; retry: () => void
} & Pick<Navigation, 'onClose' | 'onView'>) {
  const ref = useRef<HTMLIFrameElement>(null)
  // Updating the detached link must not reload the frame that reported the change.
  const [initialSrc] = useState(src)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  useEffect(() => {
    if (status !== 'loading') return
    const timer = window.setTimeout(() => setStatus('error'), 12000)
    return () => window.clearTimeout(timer)
  }, [status])
  useLayoutEffect(() => {
    function receive(event: MessageEvent) {
      if (!ref.current || event.source !== ref.current.contentWindow || event.origin !== 'null') return
      const type = event.data?.type
      if (type === 'pidone-preview-escape') onClose?.()
      if (type === 'pidone-preview-view') {
        const fragment = previewFragment(event.data.view)
        if (fragment !== undefined) onView(fragment)
      }
      if (type !== 'pidone-preview-ready' && type !== 'pidone-preview-error') return
      setStatus(current => current === 'loading' ? (type === 'pidone-preview-ready' ? 'ready' : 'error') : current)
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [onClose, onView])
  return <>
    {status === 'loading' && <Loading label={p.loading} />}
    {status === 'error' ? <ErrorBox error={p.failed} retry={retry} /> :
      <iframe ref={ref} src={initialSrc} title={title} inert={status === 'loading'}
        sandbox="allow-scripts" referrerPolicy="no-referrer" />}
  </>
}

function Source({ project, option, refresh }: { project: EngineProject; option: Option; refresh: number }) {
  const [file, setFile] = useState('index.html')
  const client = prototypeClient(project, option)
  const key = ['prototype-source', project.id, project.runtimeId, option.id, option.review, option.inline, option.prototype?.path, refresh]
  const info = useQuery({
    queryKey: [...key, 'list'], enabled: !!client, gcTime: 0, retry: false,
    queryFn: ({ signal }) => client!.info(signal),
  })
  const files = info.data?.files.filter(path => /\.(html|css|js|svg)$/i.test(path))
  const selected = files?.includes(file) ? file : 'index.html'
  const source = useQuery({
    queryKey: [...key, selected], gcTime: 0, retry: false, enabled: !client || info.isSuccess,
    queryFn: async ({ signal }) => {
      if (client) return (await client.source(selected, signal)).text
      if (!option.inline) throw new Error(p.missing)
      const { sessionId, messageId, revision } = option.inline
      const data = await project.session(sessionId).preview(messageId, signal)
      const item = data.variants.find(entry => entry.id === option.id)
      if (!item || data.revision !== revision) throw new Error(p.changed)
      return item.content
    },
  })
  return <>
    {files && <div className="prototype-toolbar">
      <Choice label={p.file} options={files.map(path => [path, path])} value={selected} onChange={setFile} />
      <small>{info.data && new Date(info.data.updatedAt).toLocaleString()}</small>
    </div>}
    <ErrorBox error={info.error || source.error} />
    {!info.error && source.isPending && <Loading />}
    {source.isSuccess && <pre tabIndex={0}>{source.data}</pre>}
  </>
}

function Rendering({ project, option, onClose, refresh, retry, fragment, onView }: {
  project: EngineProject; option: Option; refresh: number; retry: () => void
} & Navigation) {
  const client = prototypeClient(project, option)
  const [expired, setExpired] = useState(false)
  const ticket = useQuery({
    queryKey: ['prototype-render', project.id, project.runtimeId, option.id, option.review, option.inline,
      option.prototype?.path, refresh],
    queryFn: async ({ signal }) => {
      if (client) return client.render(signal)
      if (!option.inline) throw new Error(p.missing)
      const { sessionId, messageId, revision } = option.inline
      return project.session(sessionId).renderPreview(messageId, revision, option.id, signal)
    },
    retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const data = ticket.data
  useEffect(() => {
    if (!data) return
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, data.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [data])
  if (ticket.error) return <ErrorBox error={ticket.error} retry={retry} />
  if (!data) return <Loading label={p.loading} />
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\/index\.html$/.test(data.url) ||
      new URL(data.url).origin === location.origin) return <ErrorBox error={p.invalid} />
  return <>
    {expired ? <small role="status">{p.expired}</small> :
      <a className="prototype-external" href={data.url + fragment} target="_blank" rel="noopener noreferrer">
        <ExternalLink size={14} />{p.separate}
      </a>}
    <Frame key={data.url} title={option.label} src={data.url + fragment} onView={onView} onClose={onClose} retry={retry} />
  </>
}

function Reader({ project, option, ...navigation }: { project: EngineProject; option: Option } & Navigation) {
  const [source, setSource] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const client = prototypeClient(project, option)
  const download = useMutation({
    mutationFn: async () => {
      if (!client || !option.prototype) throw new Error(p.missing)
      const response = await client.archive()
      saveBlob(await response.blob(), option.prototype.path.split('/')[3] + '.zip')
    },
  })
  const canRead = client || option.inline?.format === 'html' || option.inline?.format === 'svg'
  function retry() {
    download.reset()
    setRefresh(value => value + 1)
  }
  return <div className="prototype-reader">
    {option.description && <span>{option.description}</span>}
    {option.prototype && <code>{option.prototype.path}</code>}
    <div className="prototype-toolbar">
      {canRead && <>
        <Button size="1" variant={source ? 'soft' : 'solid'} aria-pressed={!source} onClick={() => setSource(false)}>{p.render}</Button>
        <Button size="1" variant={source ? 'solid' : 'soft'} aria-pressed={source} onClick={() => setSource(true)}>{p.source}</Button>
      </>}
      <Button size="1" variant="outline" onClick={retry}>{p.refresh}</Button>
      {client && <Button size="1" variant="outline" disabled={download.isPending} onClick={() => download.mutate()}>{p.zip}</Button>}
    </div>
    <ErrorBox error={download.error} />
    {source ? <Source project={project} option={option} refresh={refresh} /> :
      <Rendering key={refresh} project={project} option={option} {...navigation} refresh={refresh} retry={retry} />}
  </div>
}

function Viewer({ project, options, title, initial }: ViewerProps) {
  const [id, select] = useState(initial)
  const [fragment, setFragment] = useState('')
  const [open, expand] = useState(false)
  const active = options.find(option => option.id === id) ?? options[0]
  if (!active) return null
  const variants = options.length > 1 && <div className="prototype-toolbar" role="group" aria-label={p.variants}>
    {options.map(option => <Button key={option.id} size="1" variant={active.id === option.id ? 'solid' : 'soft'}
      aria-pressed={active.id === option.id} onClick={() => {
        if (active.id !== option.id) setFragment('')
        select(option.id)
      }}>{option.label}</Button>)}
  </div>
  return <div className="prototype-viewer">
    <Dialog.Root open={open} onOpenChange={expand}>
      <div className="prototype-toolbar">
        {variants}
        <Dialog.Trigger><Button variant="soft" size="1"><Maximize2 size={14} />{p.expand}</Button></Dialog.Trigger>
      </div>
      {!open && <Reader key={active.id} project={project} option={active} fragment={fragment} onView={setFragment} />}
      <Dialog.Content className="prototype-wide" maxWidth="96vw" aria-describedby={undefined}>
        <div className="prototype-heading">
          <Dialog.Title mb="0">{title}</Dialog.Title>
          <Dialog.Close><IconButton variant="ghost" aria-label={copy.close}><X size={18} /></IconButton></Dialog.Close>
        </div>
        {variants}
        <Reader key={active.id} project={project} option={active} fragment={fragment} onView={setFragment} onClose={() => expand(false)} />
      </Dialog.Content>
    </Dialog.Root>
  </div>
}

export function MessagePreview({ project, message }: { project: EngineProject; message: Message }) {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, show] = useState(false)
  const preview = message.preview
  useEffect(() => {
    if (!ref.current || visible) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) show(true)
    }, { rootMargin: '200px' })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [visible, preview])
  if (!preview) return null
  const options = preview.variants.map(option => ({
    ...option,
    inline: { messageId: message.id, sessionId: message.sessionId, revision: preview.revision, format: option.format },
  }))
  return <div ref={ref} className="prototype-message">
    {visible && <Viewer key={preview.revision} project={project} initial={preview.defaultVariantId}
      options={options} title={preview.title} />}
  </div>
}

function References({ project, title, options }: ViewerProps) {
  const [open, setOpen] = useState(false)
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{title} · {options.map(item => item.label).join('、')}</summary>
    {open && <Viewer project={project} title={title} options={options} />}
  </details>
}

function references(items: PrototypeReference[]) {
  return items.map(item => ({ id: item.path, label: item.title, prototype: item }))
}

export function ProposalPrototypes({ project, proposal, sessionId }: {
  project: EngineProject; proposal: Proposal; sessionId: string
}) {
  if (!proposal.prototypes?.length) return null
  const options = references(proposal.prototypes).map((item, index) => ({
    ...item, review: proposal.review ? { sessionId, name: proposal.id + '-' + index } : undefined,
  }))
  return <References project={project} title={p.proposal} options={options} />
}

export function TaskPrototypes({ project, task }: { project: EngineProject; task: Task }) {
  return task.prototypes?.length
    ? <References project={project} title={p.adopted} options={references(task.prototypes)} />
    : null
}

export function ComparePrototype({ project, task, children }: {
  project: EngineProject; task: Task; children: ReactNode
}) {
  const [compare, setCompare] = useState(false)
  return <>
    {task.prototypes?.length ? <Button size="1" variant={compare ? 'solid' : 'soft'} aria-pressed={compare}
      onClick={() => setCompare(!compare)}>{p.compare}</Button> : null}
    <div className={compare ? 'prototype-compare' : undefined}>
      {compare && task.prototypes?.length && <div>
        <h4>{p.adopted}</h4>
        <Viewer project={project} title={p.adopted} options={references(task.prototypes)} />
      </div>}
      <div>{children}</div>
    </div>
  </>
}
