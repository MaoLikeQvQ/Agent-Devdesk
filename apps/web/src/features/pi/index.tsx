import type { PiControls, PiRole, PiScope, PiSnapshot } from '@agent-devdesk/contracts'
import { Button, Checkbox, IconButton, Tabs, TextField, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw, Search, Wrench } from 'lucide-react'
import { useRef, useState } from 'react'
import { json, send } from '../../shared/api/client'
import { date, toolLabel } from '../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading, LoadingLabel, Modal } from '../../shared/ui/ui'
import { WebAccessSettings } from '../web-access'
import { McpPanel } from './mcp'
import { RoleChecks } from './roles'
import { piCopy as t } from './zh-CN'
import './pi.css'

export function PiButton({ scope }: { scope: PiScope }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  return <>
    <Tooltip content={t.title}><IconButton type="button" variant="ghost" aria-label={t.title} ref={trigger}
      aria-haspopup="dialog" onClick={() => setOpen(true)}><Wrench size={16} /></IconButton></Tooltip>
    {open && <Modal title={t.title} className="pi-dialog" onClose={() => {
      setOpen(false)
      requestAnimationFrame(() => trigger.current?.focus())
    }}><Panel scope={scope} /></Modal>}
  </>
}

function Panel({ scope }: { scope: PiScope }) {
  const client = useQueryClient()
  const key = ['pi-tools', scope]
  const state = useQuery({
    queryKey: key, queryFn: ({ signal }) => json<PiSnapshot>('/api/pi/state', {
      method: 'POST', body: JSON.stringify({ scope }), signal,
    }), retry: false, gcTime: 0, refetchOnWindowFocus: false,
    refetchInterval: query => query.state.data?.servers.some(item => item.state === 'authorizing') ? 2000 : false,
  })
  const update = (next: PiSnapshot) => client.setQueryData(key, next)
  const snapshot = state.data
  if (!snapshot) return state.isError ? <ErrorBox error={state.error} retry={() => void state.refetch()} /> : <Loading />
  return <Tabs.Root defaultValue="controls" className="pi-tabs" onSubmit={event => event.stopPropagation()}>
    <div className="pi-nav">
      <Tabs.List>
        {(['controls', 'web', 'mcp', 'list', 'usage'] as const).map(id => <Tabs.Trigger key={id} value={id}>{t[id]}</Tabs.Trigger>)}
      </Tabs.List>
      <IconButton type="button" variant="ghost" aria-label={t.refresh} disabled={state.isFetching}
        onClick={() => void state.refetch()}><RefreshCw size={15} /></IconButton>
    </div>
    <ErrorBox error={state.error} />
    <Tabs.Content value="controls"><Controls scope={scope} snapshot={snapshot} update={update} /></Tabs.Content>
    <Tabs.Content value="web">
      <p className="pi-hint">{t.webHint}</p><WebAccessSettings onChange={() => void state.refetch()} />
    </Tabs.Content>
    <Tabs.Content value="mcp"><McpPanel scope={scope} snapshot={snapshot} update={update} /></Tabs.Content>
    <Tabs.Content value="list"><Inventory snapshot={snapshot} /></Tabs.Content>
    <Tabs.Content value="usage"><Usage snapshot={snapshot} /></Tabs.Content>
  </Tabs.Root>
}

function Controls({ scope, snapshot, update }: { scope: PiScope; snapshot: PiSnapshot; update(next: PiSnapshot): void }) {
  const [draft, set] = useState<PiControls>()
  const config = draft ?? snapshot.controls
  const mutation = useMutation({
    mutationFn: () => send<PiSnapshot>('/api/pi/controls', { scope, controls: config, revision: snapshot.revision }, 'PUT'),
    onSuccess: next => { update(next); set(undefined) },
  })
  return <fieldset className="pi-stack" disabled={mutation.isPending}>
    <div><h3>{scope.projectId ? t.project : t.ungrouped}</h3><p className="pi-hint">{t.scopeHint}</p></div>
    <RoleChecks label={t.webRoles} mainOnly={!scope.projectId} roles={config.webRoles}
      set={webRoles => set({ ...config, webRoles })} />
    <div><RoleChecks label={t.codeRoles} mainOnly={!scope.projectId} roles={config.codeRoles}
      set={codeRoles => set({ ...config, codeRoles })} />
      <p className="pi-hint">{t.code}</p></div>
    <div>
      <label className="pi-check"><Checkbox checked={config.media} onCheckedChange={enabled => set({ ...config, media: enabled === true })} />{t.media}</label>
      <p className="pi-hint">{t.mediaHint}</p>
    </div>
    <Field label={t.cache} hint={t.cacheHint}>
      <Choice label={t.cache} value={config.cacheWarming} options={Object.entries(t.warming)}
        onChange={value => set({ ...config, cacheWarming: value as PiControls['cacheWarming'] })} />
    </Field>
    <ErrorBox error={mutation.error} />
    <div className="pi-actions">
      <Button type="button" disabled={!draft} onClick={() => mutation.mutate()}><LoadingLabel pending={mutation.isPending}>{t.save}</LoadingLabel></Button>
      {draft ? <Button type="button" variant="soft" color="gray" onClick={() => set(undefined)}>{t.reset}</Button>
        : mutation.isSuccess && <small role="status">{t.saved}</small>}
    </div>
  </fieldset>
}

function Inventory({ snapshot }: { snapshot: PiSnapshot }) {
  const [filter, set] = useState('')
  const [role, setRole] = useState<PiRole>('main')
  const query = filter.trim().toLowerCase()
  const view = role === 'main' ? snapshot : snapshot.recentRoles?.[role]
  const rows = (view?.tools ?? []).filter(tool => (tool.name + ' ' + tool.source + ' ' + t.toolStates[tool.state]).toLowerCase().includes(query))
  return <div className="pi-stack">
    {snapshot.recentRoles && <Field label={t.inventoryRole}>
      <Choice label={t.inventoryRole} value={role} options={Object.entries(t.role)} onChange={value => setRole(value as PiRole)} />
    </Field>}
    {!view?.capturedAt ? <p className="pi-hint">{role === 'main' ? t.none : t.noRole}</p> : <>
    <p className="pi-hint">{role === 'main' ? t.captured : t.roleCaptured} · {date(view.capturedAt)}</p>
    <TextField.Root type="search" value={filter} aria-label={t.search} placeholder={t.search} onChange={event => set(event.target.value)}>
      <TextField.Slot><Search size={15} /></TextField.Slot>
    </TextField.Root>
    <div>{rows.length ? rows.map(row => <div key={row.name} className="pi-row">
      <div><code>{row.name}</code><small>{row.source} · {row.version}</small></div>
      <span>{row.reason ?? t.toolStates[row.state]}</span>
    </div>) : <p>{t.noMatch}</p>}</div>
    </>}
  </div>
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
function Usage({ snapshot }: { snapshot: PiSnapshot }) {
  const [range, setRange] = useState('session')
  const { usage, total } = range === 'project' && snapshot.projectUsage ? snapshot.projectUsage : snapshot
  return <div className="pi-stack">
    {snapshot.projectUsage && <Field label={t.usageScope}>
      <Choice label={t.usageScope} value={range} options={Object.entries(t.usageRanges)} onChange={setRange} />
    </Field>}
    {!usage.length ? <p className="pi-hint">{t.noUsage}</p> : <>
    <h3>{t.counts(total.count, total.unpriced)}{total.count > total.unpriced && ' · ' + t.cost + ' ' + usd.format(total.costUsd)}</h3>
    <p className="pi-hint">{t.usageNote}</p>
    {usage.map((row, index) => <div className="pi-row" key={row.at + index}>
      <div><strong>{row.tool === 'cache_warm' ? t.warm : Object.hasOwn(toolLabel, row.tool) ? toolLabel[row.tool as keyof typeof toolLabel] : row.tool}</strong>
        <small>{[t.role[row.role], row.provider, row.model, date(row.at)].filter(Boolean).join(' · ')}</small></div>
      <div><span>{row.costUsd == null ? t.unknown : usd.format(row.costUsd)}</span>
        <small>{t.usageStates[row.status]}{row.durationMs > 0 && ' · ' + t.duration(row.durationMs)}</small></div>
    </div>)}
    </>}
  </div>
}
