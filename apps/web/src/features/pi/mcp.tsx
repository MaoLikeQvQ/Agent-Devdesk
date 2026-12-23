import type { PiScope, PiServer, PiServerView, PiSnapshot } from '@agent-devdesk/contracts'
import { Button, Checkbox, TextArea, TextField } from '@radix-ui/themes'
import { useMutation } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import { useState } from 'react'
import { send } from '../../shared/api/client'
import { Choice, ErrorBox, Field, LoadingLabel } from '../../shared/ui/ui'
import { RoleChecks } from './roles'
import { piCopy as t } from './zh-CN'

type Action = 'connect' | 'disconnect' | 'login' | 'logout' | 'remove'
type Props = { scope: PiScope; snapshot: PiSnapshot; update: (snapshot: PiSnapshot) => void }

export function McpPanel({ scope, snapshot, update }: Props) {
  const [edit, open] = useState<PiServerView | 'new'>()
  const [remove, confirm] = useState<string>()
  const [link, setLink] = useState<{ name: string; url: string }>()
  const [feedback, setFeedback] = useState<string>()
  const action = useMutation({
    mutationFn: ({ name, action }: { name: string; action: Action }) =>
      send<{ snapshot: PiSnapshot; loginUrl?: string }>('/api/pi/mcp', { name, action, scope, revision: snapshot.revision }),
    onSuccess: ({ snapshot, loginUrl }, input) => {
      update(snapshot)
      confirm(undefined)
      setFeedback(undefined)
      setLink(loginUrl ? { name: input.name, url: loginUrl } : undefined)
    },
  })
  if (!scope.projectId) return <p className="pi-hint">{t.mcpEmpty}</p>
  if (edit) return <ServerForm scope={scope} snapshot={snapshot} initial={edit === 'new' ? undefined : edit}
    cancel={() => open(undefined)} update={next => { update(next); open(undefined); action.reset() }} />
  return <div className="pi-stack">
    <p className="pi-hint">{t.mcpHint}</p>
    <ErrorBox error={action.error} />
    {snapshot.servers.map(server => {
      const run = (command: Action) => action.mutate({ name: server.name, action: command })
      const oauth = server.transport.type === 'http' && server.transport.auth === 'oauth'
      return <fieldset className="pi-server" key={server.name} disabled={action.isPending}>
        <div className="pi-row">
          <div><strong>{server.name}</strong><small>{[t.transports[server.transport.type], server.version,
            t.exposureKinds[server.exposure]].filter(Boolean).join(' · ')}</small></div>
          <span>{t.mcpStates[server.state]}</span>
        </div>
        <p className="pi-hint">{t.toolCount(server.tools.length, server.catalog.length)} · {t.resourceCount(server.resourceCount, server.templateCount)}</p>
        {server.message && <p role="alert">{server.message}</p>}
        <div className="pi-actions">
          <Button type="button" size="1" variant="soft" onClick={() => open(server)}>{t.mcpConfig}</Button>
          {server.exposure !== 'hidden' && <>
            <Button type="button" size="1" variant="surface" disabled={server.state === 'disabled' || server.state === 'authorizing'} onClick={() => run('connect')}>
              <LoadingLabel pending={action.isPending && action.variables?.name === server.name && action.variables.action === 'connect'}>
                {server.catalog.length ? t.reconnect : t.inspect}
              </LoadingLabel>
            </Button>
            <Button type="button" size="1" variant="ghost" color="gray" onClick={() => run('disconnect')}>{t.disable}</Button>
          </>}
          {oauth && <Button type="button" variant="ghost" size="1" disabled={server.state === 'authorizing' || (server.state === 'disabled' && !server.signedIn)}
            onClick={() => run(server.signedIn ? 'logout' : 'login')}>{server.signedIn ? t.logout : t.login}</Button>}
          {remove === server.name ? <>
            <Button type="button" size="1" color="red" onClick={() => run('remove')}>{t.confirm}</Button>
            <Button type="button" size="1" variant="soft" onClick={() => confirm(undefined)}>{t.cancel}</Button>
          </> : <Button type="button" color="red" variant="ghost" size="1" onClick={() => confirm(server.name)}>{t.remove}</Button>}
        </div>
        {server.state === 'authorizing' && link?.name === server.name && <div className="pi-actions">
          <a href={link.url} rel="noopener noreferrer" target="_blank">{t.loginLink}</a>
          <Button type="button" size="1" variant="soft" onClick={async () => {
            try { await navigator.clipboard.writeText(link.url); setFeedback(t.copied) } catch { setFeedback(t.failed) }
          }}>{t.copyLink}</Button>
          {feedback && <small role="status">{feedback}</small>}
        </div>}
      </fieldset>
    })}
    <div><Button type="button" disabled={action.isPending} onClick={() => open('new')}><Plus size={15} />{t.add}</Button></div>
  </div>
}

function ServerForm({ scope, snapshot, update, initial, cancel }: Props & { initial?: PiServerView; cancel(): void }) {
  const [name, setName] = useState(initial?.name ?? '')
  const [transport, change] = useState<PiServer['transport']>(initial?.transport ?? { type: 'http', url: '', auth: 'none' })
  const [argv, setArgv] = useState(initial?.transport.type === 'stdio' ? initial.transport.args.join('\n') : '')
  const [token, setToken] = useState('')
  const [confirmed, approve] = useState(false)
  const [roles, grant] = useState<PiServer['roles']>(initial?.roles ?? ['main'])
  const [tools, allow] = useState<string[]>(initial?.tools ?? [])
  const [resources, setResources] = useState(initial?.resources ?? false)
  const [exposure, expose] = useState<PiServer['exposure']>(initial?.exposure ?? 'deferred')
  const target = transport.type === 'stdio'
    ? { ...transport, args: argv.split('\n').map(value => value.trim()).filter(Boolean) } : transport
  const changed = JSON.stringify(initial?.transport) !== JSON.stringify(target) || !!token.trim()
  const duplicate = !initial && snapshot.servers.some(server => server.name === name)
  const save = useMutation({
    mutationFn: () => {
      const server: PiServer = { name, transport: target, roles, exposure, tools: changed ? [] : tools, resources: !changed && resources }
      return send<PiSnapshot>('/api/pi/mcp', {
        scope, revision: snapshot.revision, confirmed, server,
        token: transport.type === 'http' && transport.auth === 'bearer' ? token || undefined : undefined,
      }, 'PUT')
    },
    onSuccess: update,
  })
  return <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); if (confirmed && !duplicate) save.mutate() }}>
    <fieldset className="pi-stack" disabled={save.isPending}>
      <Field label={t.name} hint={duplicate ? t.duplicate : t.nameHint}>
        <TextField.Root value={name} required pattern="[a-z][a-z0-9_]{0,29}" disabled={!!initial}
          autoComplete="off" onChange={event => setName(event.target.value)} />
      </Field>
      <Field label={t.source}><Choice label={t.source} value={transport.type} options={Object.entries(t.transports)}
        onChange={type => {
          setToken('')
          change(type === 'stdio' ? { type, command: '', args: [] } : { type: 'http', url: '', auth: 'none' })
        }} /></Field>
      {transport.type === 'stdio' ? <>
        <Field label={t.command}><TextField.Root required value={transport.command} onChange={event =>
          change({ ...transport, command: event.target.value })} /></Field>
        <Field label={t.args} hint={t.argsHint}><TextArea value={argv} rows={3} onChange={event => setArgv(event.target.value)} /></Field>
      </> : <>
        <Field label={t.endpoint}><TextField.Root type="url" required value={transport.url}
          onChange={event => { setToken(''); change({ ...transport, url: event.target.value }) }} /></Field>
        <Field label={t.auth}><Choice label={t.auth} value={transport.auth} options={Object.entries(t.authKinds)}
          onChange={auth => { setToken(''); change({ ...transport, auth: auth as typeof transport.auth }) }} /></Field>
        {transport.auth === 'bearer' && <Field label={t.token} hint={t.tokenHint}>
          <TextField.Root type="password" required={changed || !initial?.signedIn} autoComplete="new-password" value={token}
            onChange={event => setToken(event.target.value)} />
        </Field>}
      </>}
      <Field label={t.exposure}><Choice label={t.exposure} value={exposure} options={Object.entries(t.exposureKinds)}
        onChange={value => expose(value as PiServer['exposure'])} /></Field>
      <RoleChecks label={t.allow} roles={roles} set={grant} />
      {initial && changed && <p className="pi-hint">{t.changed}</p>}
      {initial && !changed && <>
        {initial.catalog.length > 0 && <div>
          <h3>{t.grants}</h3>
          {initial.catalog.map(item => <label className="pi-grant" key={item.name}>
            <Checkbox checked={tools.includes(item.name)} onCheckedChange={checked =>
              allow(checked ? [...tools, item.name] : tools.filter(name => name !== item.name))} />
            <span><code>{item.name}</code><small>{item.readOnly && t.readOnly}{item.description}</small></span>
          </label>)}
        </div>}
        <label className="pi-check"><Checkbox checked={resources} onCheckedChange={checked => setResources(checked === true)} />{t.resources}</label>
      </>}
      <div><p className="pi-hint">{t.destructive}</p>
        <label className="pi-check"><Checkbox checked={confirmed} onCheckedChange={checked => approve(checked === true)} />{t.approved}</label></div>
      <ErrorBox error={save.error} />
      <div className="pi-actions">
        <Button type="submit" disabled={!confirmed || duplicate}><LoadingLabel pending={save.isPending}>{t.saveServer}</LoadingLabel></Button>
        <Button type="button" variant="soft" color="gray" onClick={cancel}>{t.cancel}</Button>
      </div>
    </fieldset>
  </form>
}
