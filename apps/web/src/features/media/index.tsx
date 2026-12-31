import { useEffect, useRef, useState } from 'react'
import { Button, Dialog, IconButton } from '@radix-ui/themes'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Images, LoaderCircle, X } from 'lucide-react'
import type { MediaJob, MediaScope } from '@agent-devdesk/contracts'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading } from '../../shared/ui/ui'
import { media, mediaScopeKey, mediaSessionQuery } from './api'
import { SessionAssets } from './files'
import { Job } from './jobs'
import { MediaSettings, SessionModel } from './settings'
import { mediaText as t } from './zh-CN'
import './media.css'

export { MediaSettings }
type View = 'history' | 'assets' | 'settings'
const views: [View, string][] = [['history', t.history], ['assets', t.assets], ['settings', t.settings]]

export function SessionMedia({ scope }: { scope: MediaScope }) {
  return <SessionMediaDialog key={JSON.stringify(mediaScopeKey(scope))} scope={scope} />
}

function SessionMediaDialog({ scope }: { scope: MediaScope }) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<View>('history')
  const [shown, show] = useState(6)
  const lastPending = useRef<string | undefined>(undefined)
  const activity = useQuery({
    queryKey: [...mediaScopeKey(scope), 'activity'], queryFn: ({ signal }) => media.activity(scope, signal),
    refetchInterval: 3000, gcTime: 0, retry: false,
  })
  const session = useQuery({
    ...mediaSessionQuery(scope), enabled: open,
    refetchInterval: query => query.state.data?.jobs.some(job => job.status === 'running' || job.status === 'pending') ? 1000 : false,
  })
  const state = activity.data
  const pending = state?.pending
  const running = !!state?.running
  const busy = !!session.data?.jobs.some(job => job.status === 'pending' || job.status === 'running')
  const latest = state?.latest
  const displayed = session.data?.jobs[0]?.id
  useEffect(() => {
    if (pending && lastPending.current !== pending) {
      lastPending.current = pending
      setView('history')
      setOpen(true)
    }
    // Local GIFs can finish between activity polls without ever awaiting approval.
    if (open && latest && latest !== displayed) void session.refetch({ cancelRefetch: false })
  }, [pending, open, latest, displayed, session.refetch])
  function refresh() {
    void activity.refetch()
    void session.refetch()
  }
  function confirmed(job: MediaJob) {
    lastPending.current = job.id
    client.setQueryData(mediaSessionQuery(scope).queryKey, current => current && ({
      ...current, jobs: current.jobs.map(item => item.id === job.id && item.status === 'pending' ? job : item),
    }))
    setOpen(false)
  }
  return <Dialog.Root open={open} onOpenChange={next => {
    if (next) setView('history')
    setOpen(next)
  }}>
    <Dialog.Trigger>
      <IconButton type="button" size="1" variant="ghost" color={pending ? 'amber' : 'gray'}
        title={pending ? t.attention : t.title} aria-label={pending ? t.attention : t.title} className="media-trigger">
        {running ? <LoaderCircle className="spinner" size={16} /> : <Images size={16} />}
        {pending && <span aria-hidden="true" />}
      </IconButton>
    </Dialog.Trigger>
    <Dialog.Content className="modal media-dialog" aria-describedby={undefined}>
      <div className="modal-heading">
        <Dialog.Title>{t.title}</Dialog.Title>
        <Dialog.Close><IconButton type="button" variant="ghost" aria-label={copy.close}><X size={18} /></IconButton></Dialog.Close>
      </div>
      <div className="media-row media-tabs">
        {views.map(([id, name]) => <Button key={id} type="button" size="2" variant={view === id ? 'soft' : 'ghost'}
          aria-pressed={view === id} onClick={() => setView(id)}>{name}</Button>)}
      </div>
      <div className="media-body">
        <ErrorBox error={session.error} retry={refresh} />
        {session.isLoading && <Loading />}
        {view === 'settings' && <div className="media-stack">
          {session.data && <SessionModel scope={scope} session={session.data} busy={busy} refresh={refresh} />}
          <MediaSettings embedded />
        </div>}
        {session.data && <>
          {view === 'assets' && <SessionAssets scope={scope} assets={session.data.assets} busy={busy} refresh={refresh} />}
          {view === 'history' && <div className="media-stack">
            {!session.data.jobs.length && <p>{t.empty}</p>}
            {session.data.jobs.slice(0, shown).map(job => <Job key={job.id} job={job} scope={scope}
              assets={session.data.assets} busy={busy} refresh={refresh} onConfirmed={confirmed} />)}
            {session.data.jobs.length > shown && <Button type="button" className="media-fit" size="1" variant="soft"
              onClick={() => show(value => value + 6)}>{t.more}</Button>}
          </div>}
        </>}
      </div>
    </Dialog.Content>
  </Dialog.Root>
}
