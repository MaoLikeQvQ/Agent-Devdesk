import type { PrivacyScope, TerminalProfile, TerminalScope, TerminalTarget } from '@agent-devdesk/contracts'
import { AlertDialog, Button, Dialog, IconButton, Tabs, Tooltip } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { CornerDownLeft, Minus, Plus, SquareTerminal, Trash2, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { json } from '../../shared/api/client'
import { Choice, ErrorBox, Field, Loading } from '../../shared/ui/ui'
import type { TerminalClient } from './client'
import { appendTerminalSelection } from './draft'
import { terminalCopy as t } from './zh-CN'
import './terminal.css'

type Props = {
  scope: PrivacyScope
  draft: string
  disabled: boolean
  maxLength: number
  onDraft: (value: string) => void
}

export function TerminalButton({ scope, ...props }: Props) {
  if (!scope.projectId) return null
  return <ProjectTerminal key={[scope.runtimeId, scope.projectId, scope.sessionId].join('/')}
    scope={{ ...scope, projectId: scope.projectId }} {...props} />
}

function StartTerminal({ scope, pending, onStart, onCancel }: {
  scope: TerminalScope
  pending: boolean
  onStart: (target: TerminalTarget, profile: TerminalProfile) => void
  onCancel?: () => void
}) {
  const [id, setId] = useState('project')
  const [profile, setProfile] = useState<TerminalProfile>('shell')
  const targets = useQuery({
    queryKey: ['terminal-targets', scope], retry: false, gcTime: 0, refetchOnWindowFocus: false,
    queryFn: ({ signal }) => json<TerminalTarget[]>('/api/terminal/targets', {
      method: 'POST', body: JSON.stringify({ scope }), signal, redirect: 'error',
    }),
  })
  if (targets.isPending) return <Loading />
  if (targets.error) return <ErrorBox error={targets.error} retry={() => void targets.refetch()} />
  const current = targets.data.find(item => (item.taskId ?? 'project') === id)
  return <div className="terminal-start form-stack">
    <Field label={t.target}>
      <Choice label={t.target} value={id} onChange={setId} disabled={pending}
        options={targets.data.map(item => [item.taskId ?? 'project', (item.taskId ? t.worktree : t.project) + ' · ' + item.title])} />
      <code>{current?.cwd}</code>
    </Field>
    <Field label={t.profile}>
      <Choice label={t.profile} value={profile} onChange={next => setProfile(next === 'pi' ? 'pi' : 'shell')}
        options={[[ 'shell', t.shell ], [ 'pi', t.pi ]]} disabled={pending} />
    </Field>
    <div className="terminal-note">
      <p>{profile === 'pi' ? t.piHint : t.shellHint}</p>
      <p>{t.lifecycle}</p>
    </div>
    <div className="dialog-actions">
      {onCancel && <Button type="button" variant="soft" color="gray" disabled={pending} onClick={onCancel}>{t.cancel}</Button>}
      <Button type="button" disabled={pending || !current} onClick={() => current && onStart(current, profile)}>
        <SquareTerminal size={16} />{pending ? t.starting : profile === 'pi' ? t.startPi : t.start}
      </Button>
    </div>
  </div>
}

function Screen({ client }: { client: TerminalClient }) {
  const host = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (host.current) return client.attach(host.current)
  }, [client])
  return <div className="terminal-screen" ref={host} />
}

function StopButton({ ended, pending, stop }: { ended: boolean; pending: boolean; stop: () => void }) {
  if (ended) return <Tooltip content={t.closed}>
    <IconButton type="button" aria-label={t.closed} variant="ghost" disabled={pending} onClick={stop}><X size={16} /></IconButton>
  </Tooltip>
  return <AlertDialog.Root>
    <Tooltip content={t.terminate}>
      <AlertDialog.Trigger>
        <IconButton type="button" aria-label={t.terminate} variant="ghost" disabled={pending}><Trash2 size={16} /></IconButton>
      </AlertDialog.Trigger>
    </Tooltip>
    <AlertDialog.Content maxWidth="400px">
      <AlertDialog.Title>{t.terminateHint}</AlertDialog.Title>
      <AlertDialog.Description>{t.terminateDetail}</AlertDialog.Description>
      <div className="dialog-actions">
        <AlertDialog.Cancel><Button type="button" variant="soft" color="gray">{t.keep}</Button></AlertDialog.Cancel>
        <AlertDialog.Action><Button type="button" color="red" onClick={stop}>{t.terminate}</Button></AlertDialog.Action>
      </div>
    </AlertDialog.Content>
  </AlertDialog.Root>
}

type Tab = { id: string; label: string; client: TerminalClient }
function ProjectTerminal({ scope, draft, disabled, maxLength, onDraft }: Omit<Props, 'scope'> & { scope: TerminalScope }) {
  const [open, setOpen] = useState(false)
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeId, setActiveId] = useState('')
  const [creating, setCreating] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>()
  const [closing, setClosing] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const clients = useRef(new Set<TerminalClient>())
  const serial = useRef(0)
  const inserted = useRef(false)
  const [, refresh] = useReducer((n: number) => n + 1, 0)
  const current = tabs.find(tab => tab.id === activeId)?.client ?? tabs.at(-1)?.client
  const selected = open && !creating && current ? current.selection() : ''
  const updated = selected && appendTerminalSelection(draft, selected)
  const insertHint = disabled ? t.unavailable : !updated || updated === draft ? t.selectionRequired :
    updated.length > maxLength ? t.tooLong(maxLength) : ''
  const adding = creating || !current

  useEffect(() => {
    const all = clients.current
    const stop = () => {
      controller.current?.abort()
      all.forEach(client => client.dispose())
      all.clear()
    }
    window.addEventListener('pagehide', stop)
    return () => { window.removeEventListener('pagehide', stop); stop() }
  }, [])

  function toggle(visible: boolean) {
    if (!visible) {
      controller.current?.abort()
      setCreating(false)
      setError(undefined)
    }
    setOpen(visible)
  }

  async function start(target: TerminalTarget, profile: TerminalProfile) {
    if (controller.current) return
    const action = controller.current = new AbortController()
    setPending(true)
    setError(undefined)
    try {
      const { launchTerminal } = await import('./client')
      action.signal.throwIfAborted()
      const client = await launchTerminal({
        scope, taskId: target.taskId, revision: target.revision, profile, confirmed: true,
      }, action.signal, refresh)
      if (action.signal.aborted) return client.dispose()
      clients.current.add(client)
      const { id, program } = client.handle
      const label = program + ' ' + (++serial.current)
      setTabs(previous => [...previous, { id, label, client }])
      setActiveId(id)
      setCreating(false)
    } catch (failure) {
      if (!action.signal.aborted) setError(failure)
    } finally {
      controller.current = null
      setPending(false)
    }
  }

  async function stop(client: TerminalClient) {
    setClosing(true)
    setError(undefined)
    try {
      await client.stop()
      client.dispose()
      clients.current.delete(client)
      setTabs(previous => previous.filter(tab => tab.client !== client))
    } catch { setError(t.closeFailed) }
    finally { setClosing(false) }
  }

  const title = tabs.length ? t.count(tabs.length) : t.title
  return <Dialog.Root open={open} onOpenChange={toggle}>
    <Tooltip content={title}>
      <Dialog.Trigger>
        <IconButton type="button" className="terminal-trigger" data-running={tabs.some(tab => !tab.client.ended) || undefined}
          variant="ghost" aria-label={title}><SquareTerminal size={17} /></IconButton>
      </Dialog.Trigger>
    </Tooltip>
    <Dialog.Content className={'modal terminal-dialog' + (adding ? ' terminal-launch' : '')}
      maxWidth="96vw" aria-describedby={undefined}
      onOpenAutoFocus={event => {
        event.preventDefault()
        if (!adding) current?.focus()
        else if (event.target instanceof HTMLElement) event.target.focus()
      }}
      onCloseAutoFocus={event => { if (inserted.current) { inserted.current = false; event.preventDefault() } }}
      onEscapeKeyDown={event => {
        if (event.target instanceof Element && event.target.closest('.terminal-screen')) event.preventDefault()
      }}>
      <div className="modal-heading">
        <Dialog.Title mb="0" size="3">{t.title}</Dialog.Title>
        {current && <Tabs.Root className="terminal-tabs" value={adding ? '' : current.handle.id}
          onValueChange={id => { setCreating(false); setActiveId(id); setError(undefined) }}>
          <Tabs.List size="1" aria-label={t.title}>
            {tabs.map(({ id, label, client }) => <Tabs.Trigger key={id} value={id} disabled={pending || closing}
              title={client.handle.target.cwd}>{label}</Tabs.Trigger>)}
          </Tabs.List>
        </Tabs.Root>}
        {!adding && <Tooltip content={t.newTab}>
          <IconButton type="button" variant="ghost" aria-label={t.newTab} disabled={closing}
            onClick={() => { setCreating(true); setError(undefined) }}><Plus size={17} /></IconButton>
        </Tooltip>}
        <Tooltip content={current ? t.hide : t.cancel}>
          <Dialog.Close>
            <IconButton type="button" variant="ghost" aria-label={current ? t.hide : t.cancel}>
              {current ? <Minus size={17} /> : <X size={17} />}
            </IconButton>
          </Dialog.Close>
        </Tooltip>
      </div>
      <ErrorBox error={error} />
      {adding ? <StartTerminal scope={scope} pending={pending} onStart={start}
        onCancel={current ? () => { setCreating(false); setError(undefined) } : undefined} /> : <>
        <Screen client={current} />
        <ErrorBox error={current.error} />
        <div className="terminal-status">
          <code title={t.path + ' · ' + current.handle.target.cwd}>{current.handle.target.cwd}</code>
          <span role="status">{current.exit ? t.exited(current.exit.exitCode, current.exit.signal) : current.ended ? '' : t.running}</span>
          {!current.ended && <Button type="button" size="1" variant="soft" color="gray" aria-label={t.interrupt}
            disabled={closing} onClick={() => { current.input('\x03'); current.focus() }}>{t.interruptKeys}</Button>}
          <StopButton ended={current.ended} pending={closing} stop={() => void stop(current)} />
          <Tooltip content={insertHint || t.sensitive}>
            <span>
              <Button type="button" variant="soft" size="1" disabled={!!insertHint || closing} onClick={() => {
                if (insertHint) return
                inserted.current = true
                toggle(false)
                onDraft(updated)
              }}>
                <CornerDownLeft size={13} />{t.insert}
              </Button>
            </span>
          </Tooltip>
        </div>
      </>}
    </Dialog.Content>
  </Dialog.Root>
}
