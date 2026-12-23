import { useEffect, useRef, useState } from 'react'
import { Button, Dialog, IconButton } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { ImagePlus, LoaderCircle, X } from 'lucide-react'
import type { MediaRequest, MediaScope } from '@agent-devdesk/contracts'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading } from '../../shared/ui/ui'
import { media, mediaScopeKey } from './api'
import { CreateMedia } from './create'
import { Job } from './jobs'
import { MediaSettings } from './settings'
import { mediaText as t } from './zh-CN'
import './media.css'

export { MediaSettings }
type View = 'new' | 'history' | 'settings'
const views: [View, string][] = [['new', t.new], ['history', t.history], ['settings', t.settings]]

export function SessionMedia({ scope }: { scope: MediaScope }) {
  return <SessionMediaDialog key={JSON.stringify(mediaScopeKey(scope))} scope={scope} />
}

function SessionMediaDialog({ scope }: { scope: MediaScope }) {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<View>('new')
  const [draft, setDraft] = useState<{ key: number; input?: MediaRequest }>({ key: 0 })
  const [shown, show] = useState(6)
  const lastPending = useRef<string | undefined>(undefined)
  const activity = useQuery({
    queryKey: [...mediaScopeKey(scope), 'activity'], queryFn: ({ signal }) => media.activity(scope, signal),
    refetchInterval: 3000, gcTime: 0, retry: false,
  })
  const session = useQuery({
    queryKey: [...mediaScopeKey(scope), 'session'], queryFn: ({ signal }) => media.session(scope, signal),
    enabled: open, gcTime: 0, retry: false,
    refetchInterval: query => query.state.data?.jobs.some(job => job.status === 'running' || job.status === 'pending') ? 1000 : false,
  })
  const state = activity.data
  const pending = state?.pending
  const running = !!state?.running
  const busy = !!session.data?.jobs.some(job => job.status === 'pending' || job.status === 'running')
  useEffect(() => {
    if (pending && lastPending.current !== pending) {
      lastPending.current = pending
      setView('history')
      setOpen(true)
      void session.refetch()
    }
  }, [pending, session.refetch])
  function refresh() {
    void activity.refetch()
    void session.refetch()
  }
  function reuse(input?: MediaRequest) {
    setDraft(old => ({ key: old.key + 1, input }))
    setView('new')
  }
  return <Dialog.Root open={open} onOpenChange={next => {
    if (next) setView(state?.latest ? 'history' : 'new')
    setOpen(next)
  }}>
    <Dialog.Trigger>
      <IconButton type="button" size="1" variant="ghost" color={pending ? 'amber' : 'gray'}
        title={pending ? t.attention : t.title} aria-label={pending ? t.attention : t.title} className="media-trigger">
        {running ? <LoaderCircle className="spinner" size={16} /> : <ImagePlus size={16} />}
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
        {view === 'settings' && <MediaSettings embedded />}
        {view !== 'settings' && <ErrorBox error={session.error} retry={refresh} />}
        {view !== 'settings' && session.isLoading && <Loading />}
        {session.data && <>
          <div hidden={view !== 'new'}>
            {busy && <Button type="button" variant="soft" onClick={() => setView('history')}>
              {session.data.jobs[0]?.status === 'pending' ? t.attention : t.running}
            </Button>}
            <div hidden={busy}>
              <CreateMedia key={draft.key} scope={scope} session={session.data} initial={draft.input}
                configure={() => setView('settings')} refresh={refresh}
                created={() => { setDraft(old => ({ key: old.key + 1 })); setView('history') }} />
            </div>
          </div>
          {view === 'history' && <div className="media-stack">
            {!session.data.jobs.length && <p>{t.empty}</p>}
            {session.data.jobs.slice(0, shown).map(job => <Job key={job.id} job={job} scope={scope}
              assets={session.data.assets} busy={busy} reuse={reuse} refresh={refresh} />)}
            {session.data.jobs.length > shown && <Button type="button" className="media-fit" size="1" variant="soft"
              onClick={() => show(value => value + 6)}>{t.more}</Button>}
          </div>}
        </>}
      </div>
    </Dialog.Content>
  </Dialog.Root>
}
