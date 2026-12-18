import type { ComputeAction, ComputeResource, ComputeState } from '@agent-devdesk/contracts'
import { Badge, Button, Checkbox } from '@radix-ui/themes'
import { date, protocolLabel } from '../../shared/i18n/zh-CN'
import { LoadingLabel } from '../../shared/ui/ui'
import type { Editor } from './controls'
import { peerName, toggleItem } from './model'
import { computeCopy as t } from './zh-CN'

export type Actions = {
  state: ComputeState
  run: (action: ComputeAction, done?: () => void) => void
  pending?: ComputeAction['action']
}

function ResourceDetails({ resource }: { resource: ComputeResource }) {
  const { remainingPercent, contextWindow, price, active, max, cooldownUntil, status } = resource
  return <div className="compute-details">
    <Badge color={status === 'available' ? 'green' : status === 'unauthorized' ? 'red' : 'gray'}>{t.state[status]}</Badge>
    <small>{protocolLabel[resource.protocol]}</small>
    <small>{t.load(active, max)}</small>
    <small>{remainingPercent === null ? t.quotaUnknown : t.remaining(remainingPercent + '%')}</small>
    {contextWindow !== null && <small>{t.context(contextWindow)}</small>}
    {price !== null && <small>{t.cost(price)}</small>}
    {cooldownUntil !== null && <small>{t.recovery(date(new Date(cooldownUntil).toISOString()))}</small>}
  </div>
}

export function LocalResources({ state, settings, edit, pending, run }: Editor & Actions) {
  return <>
    <div className="settings-card">
      <div className="settings-card-heading"><div><h3>{t.resourceTitle}</h3><p>{t.modelsHint}</p></div></div>
      {!state.local.length && <p className="compute-empty">{t.emptyLocal}</p>}
      {state.local.map(resource => <div className="compute-item" key={resource.id}>
        <div className="compute-row">
          <label>
            <Checkbox checked={settings.sharedIds.includes(resource.id)}
              onCheckedChange={() => edit({ sharedIds: toggleItem(settings.sharedIds, resource.id) })} />
            <span>{resource.modelId}<small>{t.source[resource.source]} · {resource.name}</small></span>
          </label>
          {['cooldown','unauthorized','disabled'].includes(resource.status) &&
            <Button variant="soft" size="1" disabled={!!pending}
              onClick={() => run({ action: 'reset', resourceId: resource.id })}>{t.reset}</Button>}
        </div>
        <ResourceDetails resource={resource} />
      </div>)}
    </div>
    <div className="settings-card">
      <div className="settings-card-heading">
        <div><h3>{t.official}</h3><p>{t.probeHint}</p></div>
        <Button size="1" variant="soft" disabled={!!pending} onClick={() => run({ action: 'probe' })}>
          <LoadingLabel pending={pending === 'probe'}>{t.probe}</LoadingLabel>
        </Button>
      </div>
      {state.clients.map(client => <div key={client.id} className="compute-item">
        <div className="compute-row">
          <strong>{t.client[client.id]} {client.version}</strong>
          <span>{client.installed ? t.clientState[client.status] : t.notInstalled}</span>
        </div>
        {client.note && <small>{client.note}</small>}
        {client.installed && !client.quotas.length && <small>{t.quotaUnknown}</small>}
        {client.quotas.map((quota, index) => <small key={index}>
          {quota.label} · {quota.remainingPercent !== null ? t.remaining(quota.remainingPercent + '%') :
            quota.remaining != null ? t.remaining(String(quota.remaining)) : t.quotaUnknown}
          {quota.resetAt && ' · ' + t.renew(date(quota.resetAt))}
        </small>)}
        {client.models.length > 0 && <details>
          <summary>{t.modelCount(client.models.length)}</summary>
          <small>{client.models.join(' · ')}</small>
        </details>}
      </div>)}
    </div>
  </>
}

export function Pool({ state, pending, run }: Actions) {
  return <div className="settings-card">
    <div className="settings-card-heading">
      <div><h3>{t.poolActive(state.remote.filter(resource => resource.status === 'available').length)}</h3></div>
      <Button size="1" variant="soft" disabled={!state.settings.consume || !!pending} onClick={() => run({ action: 'refresh' })}>
        <LoadingLabel pending={pending === 'refresh'}>{t.refresh}</LoadingLabel>
      </Button>
    </div>
    {!state.settings.consume && <p className="compute-empty">{t.inactive}</p>}
    {state.settings.consume && !state.remote.length && <p className="compute-empty">{t.poolNone}</p>}
    {state.remote.map(resource => <div className="compute-item" key={resource.key}>
      <strong>{resource.modelId}</strong> · {peerName(state, resource.peerId)}
      <ResourceDetails resource={resource} />
    </div>)}
  </div>
}

export function Usage({ state }: { state: ComputeState }) {
  return <div className="settings-card">
    <div className="settings-card-heading"><div><h3>{t.usage}</h3><p>{t.today(state.usedToday)}</p></div></div>
    {!state.usage.length && <p className="compute-empty">{t.noUsage}</p>}
    {state.usage.map((item, index) => <div className="compute-item" key={index}>
      <div className="compute-row">
        <strong>{item.modelId}</strong>
        <Badge color={item.status >= 200 && item.status < 300 ? 'green' : 'red'}>{t.status(item.status)}</Badge>
      </div>
      <small>{date(new Date(item.at).toISOString())} · {t.direction[item.direction]} · {peerName(state, item.peerId)} · {t.latency(item.durationMs)}</small>
    </div>)}
  </div>
}
