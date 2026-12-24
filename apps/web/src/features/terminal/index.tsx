import type { PrivacyScope, TerminalScope, TerminalTarget } from '@agent-devdesk/contracts'
import { Button, IconButton, Tabs, Theme, Tooltip } from '@radix-ui/themes'
import { CornerDownLeft, Minus, Plus, SquareTerminal, Trash2, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { json } from '../../shared/api/client'
import { ErrorBox, Loading } from '../../shared/ui/ui'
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

function Screen({ client }: { client: TerminalClient }) {
  const host = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (host.current) return client.attach(host.current)
  }, [client])
  return <div className="terminal-screen" ref={host} />
}

type Tab = { id: string; label: string; client: TerminalClient }
function ProjectTerminal({ scope, draft, disabled, maxLength, onDraft }: Omit<Props, 'scope'> & { scope: TerminalScope }) {
  const [dock, setDock] = useState<Element | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeId, setActiveId] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>()
  const [closing, setClosing] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const clients = useRef(new Set<TerminalClient>())
  const serial = useRef(0)
  const [, refresh] = useReducer((n: number) => n + 1, 0)
  const current = tabs.find(tab => tab.id === activeId)?.client ?? tabs.at(-1)?.client
  const selected = dock && current ? current.selection() : ''
  const updated = selected ? appendTerminalSelection(draft, selected) : ''
  const insertHint = disabled ? t.unavailable :
    updated.length > maxLength ? t.tooLong(maxLength) : ''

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

  function hide() {
    controller.current?.abort()
    controller.current = null
    setPending(false)
    setError(undefined)
    setDock(null)
    trigger.current?.focus()
  }

  function toggle() {
    if (dock) return hide()
    const conversation = trigger.current?.closest('.conversation')
    if (!conversation) return
    setDock(conversation)
    if (!current) void start()
  }

  async function start() {
    if (controller.current) return
    const action = controller.current = new AbortController()
    setPending(true)
    setError(undefined)
    try {
      const targets = await json<TerminalTarget[]>('/api/terminal/targets', {
        method: 'POST', body: JSON.stringify({ scope }), signal: action.signal, redirect: 'error',
      })
      const target = targets.find(item => item.taskId === null)
      if (!target) throw new Error(t.noProject)
      const { launchTerminal } = await import('./client')
      action.signal.throwIfAborted()
      const client = await launchTerminal({
        scope, taskId: null, revision: target.revision, profile: 'shell', confirmed: true,
      }, action.signal, refresh)
      if (action.signal.aborted) return client.dispose()
      clients.current.add(client)
      const { id, program } = client.handle
      const label = program + ' ' + (++serial.current)
      setTabs(previous => [...previous, { id, label, client }])
      setActiveId(id)
    } catch (failure) {
      if (!action.signal.aborted) setError(failure)
    } finally {
      if (controller.current === action) {
        controller.current = null
        setPending(false)
      }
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
      if (tabs.length === 1) hide()
      else if (current !== client) current?.focus()
    } catch { setError(t.closeFailed) }
    finally { setClosing(false) }
  }

  const title = tabs.length ? t.count(tabs.length) : t.title
  return <>
    <Tooltip content={tabs.length ? title : t.openShell}>
      <IconButton ref={trigger} type="button" className="terminal-trigger" data-running={tabs.some(tab => !tab.client.ended) || undefined}
        variant="ghost" aria-label={title} aria-expanded={!!dock} aria-controls={dock ? panelId : undefined}
        onClick={toggle}><SquareTerminal size={17} /></IconButton>
    </Tooltip>
    {dock && createPortal(<Theme appearance="dark" asChild><section id={panelId} className="terminal-panel" aria-label={t.title}
      onKeyDown={event => event.stopPropagation()} onPaste={event => event.stopPropagation()}>
      <div className="terminal-heading">
        <strong>{t.title}</strong>
        {current && <Tabs.Root className="terminal-tabs" value={current.handle.id}
          onValueChange={id => { setActiveId(id); setError(undefined) }}>
          <Tabs.List size="1" aria-label={t.title}>
            {tabs.map(({ id, label, client }) => <div key={id} className="terminal-tab">
              <Tabs.Trigger value={id} disabled={pending || closing} title={client.handle.target.cwd}>
                {label}
              </Tabs.Trigger>
              <Tooltip content={client.ended ? t.closed : t.terminate}>
                <IconButton type="button" size="1" variant="ghost" className="terminal-delete"
                  aria-label={t.remove(label)} disabled={pending || closing}
                  onClick={() => void stop(client)}><Trash2 size={14} /></IconButton>
              </Tooltip>
            </div>)}
          </Tabs.List>
        </Tabs.Root>}
        {updated && updated !== draft && <Tooltip content={insertHint || t.sensitive}>
          <span>
            <Button type="button" variant="soft" size="1" disabled={!!insertHint || closing}
              onMouseDown={event => event.preventDefault()} onClick={() => { hide(); onDraft(updated) }}>
              <CornerDownLeft size={13} />{t.insert}
            </Button>
          </span>
        </Tooltip>}
        {current && <Tooltip content={t.newTab}>
          <IconButton type="button" variant="ghost" aria-label={t.newTab} disabled={pending || closing}
            onClick={() => void start()}><Plus size={17} /></IconButton>
        </Tooltip>}
        <Tooltip content={current ? t.hide : t.cancel}>
          <IconButton type="button" variant="ghost" aria-label={current ? t.hide : t.cancel} onClick={hide}>
            {current ? <Minus size={17} /> : <X size={17} />}
          </IconButton>
        </Tooltip>
      </div>
      <ErrorBox error={error} retry={!current ? () => void start() : undefined} />
      {!current && pending && <Loading label={t.starting} />}
      {current && <>
        <Screen client={current} />
        <ErrorBox error={current.error} />
        {current.exit && <small role="status">{t.exited(current.exit.exitCode, current.exit.signal)}</small>}
      </>}
    </section></Theme>, dock)}
  </>
}
