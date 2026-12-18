import type { ComputeSettings, ComputeState } from '@agent-devdesk/contracts'
import { Button, Checkbox, Switch, TextField } from '@radix-ui/themes'
import { Choice, Field } from '../../shared/ui/ui'
import { peerName, toggleItem, updateAccess } from './model'
import { computeCopy as t } from './zh-CN'

export type Editor = {
  state: ComputeState
  settings: ComputeSettings
  edit: (change: Partial<ComputeSettings>) => void
}

function Toggle({ label, value, onChange, hint }: {
  label: string; value: boolean; onChange: (next: boolean) => void; hint?: string
}) {
  return <label className="compute-row">
    <span className="compute-description">{label}{hint && <small>{hint}</small>}</span>
    <Switch aria-label={label} size="2" checked={value} onCheckedChange={onChange} />
  </label>
}

function ProjectAccess({ state, settings, edit }: Editor) {
  const grant = (projectId: string, peers: 'all' | string[] | null) =>
    edit({ projects: updateAccess(settings.projects, projectId, peers) })

  return <div className="settings-card">
    <div className="settings-card-heading"><div><h3>{t.authorize}</h3><p>{t.defaultLocal}</p></div></div>
    {!state.projects.length && <p className="compute-empty">{t.noProjects}</p>}
    {state.projects.map(({ id, name }) => {
      const peers = settings.projects.find(entry => entry.projectId === id)?.peers
      return <div className="compute-item" key={id}>
        <div className="compute-row">
          <span>{name}</span>
          <Choice label={t.grant(name)} value={peers === undefined ? 'none' : peers === 'all' ? 'all' : 'selected'}
            options={[[ 'none', t.localOnly ], [ 'selected', t.selected ], [ 'all', t.everyone ]]}
            onChange={choice => grant(id, choice === 'none' ? null : choice === 'all' ? 'all' : [])} />
        </div>
        {Array.isArray(peers) && <div className="compute-options">
          {!peers.length && <small>{t.choosePeers}</small>}
          {state.transport.peers.map(peer => <label key={peer.id}>
            <Checkbox checked={peers.includes(peer.id)} onCheckedChange={() => grant(id, toggleItem(peers, peer.id))} />
            {peer.name} · {peer.address}
          </label>)}
        </div>}
      </div>
    })}
  </div>
}

function RouteSettings({ state, settings, edit }: Editor) {
  const available = state.remote.map((remote): [string, string] =>
    [remote.key, peerName(state, remote.peerId) + ' · ' + remote.modelId + ' · ' + t.state[remote.status]])
  const alternatives = new Set([...settings.fallbackModels, ...state.remote.map(resource => resource.modelId)])
  const manual = settings.manualResource
  if (manual && !available.some(([key]) => key === manual)) available.unshift([manual, t.missing])
  return <>
    <div className="settings-fields">
      <Field label={t.route}>
        <Choice label={t.route} value={settings.strategy} options={Object.entries(t.strategies)}
          onChange={strategy => edit({ strategy: strategy as ComputeSettings['strategy'] })} />
      </Field>
      {settings.strategy === 'manual' && <Field label={t.manual} hint={available.length ? t.manualHint : t.poolNone}>
        <Choice label={t.manual} placeholder={t.pick} value={manual ?? ''} disabled={!available.length}
          options={available} onChange={manualResource => edit({ manualResource })} />
      </Field>}
    </div>
    {settings.strategy !== 'manual' && <>
      <Toggle label={t.limit} value={settings.fallbackOnLimit} onChange={fallbackOnLimit => edit({ fallbackOnLimit })} />
      <Toggle label={t.failure} value={settings.fallbackOnFailure} onChange={fallbackOnFailure => edit({ fallbackOnFailure })} />
    </>}
    <Toggle label={t.alternatives} value={settings.allowModelChange} onChange={allowModelChange => edit({ allowModelChange })} />
    {settings.allowModelChange && <div className="compute-options">
      <small>{t.fallbackHint}</small>
      {!alternatives.size && <small>{t.poolNone}</small>}
      {[...alternatives].map(model => <label key={model}>
        <Checkbox checked={settings.fallbackModels.includes(model)}
          onCheckedChange={() => edit({ fallbackModels: toggleItem(settings.fallbackModels, model) })} />{model}
      </label>)}
    </div>}
  </>
}

export function Controls({ state, settings, edit, select }: Editor & { select: (tab: string) => void }) {
  const count = state.local.filter(item => settings.sharedIds.includes(item.id)).length
  const limits = [
    ['maxConcurrency', t.concurrency, 1, 32, ''],
    ['reservePercent', t.reserve, 0, 100, t.reserveHint],
    ['dailyRequests', t.daily, 0, 1000000, t.dailyHint],
  ] as const
  return <>
    <div className="settings-card">
      <div className="settings-fields">
        <Field label={t.deviceName}><TextField.Root value={settings.name} maxLength={64}
          onChange={event => edit({ name: event.target.value })} /></Field>
      </div>
      <Toggle label={t.consume} hint={t.consumeHint} value={settings.consume} onChange={consume => edit({ consume })} />
      {settings.consume && <RouteSettings state={state} settings={settings} edit={edit} />}
    </div>
    {settings.consume && <ProjectAccess state={state} settings={settings} edit={edit} />}
    <div className="settings-card">
      <Toggle label={t.share} hint={t.shareHint} value={settings.share} onChange={share => edit({ share })} />
      {settings.share && <>
        <div className="compute-row">
          <small>{count ? t.someShared(count) : t.noneShared}</small>
          <Button size="1" variant="soft" onClick={() => select('local')}>{t.chooseResources}</Button>
        </div>
        <div className="settings-fields compute-limits">
          {limits.map(([key, label, min, max, hint]) => <Field key={key} label={label} hint={hint}>
            <TextField.Root type="number" min={min} max={max} value={Number.isNaN(settings[key]) ? '' : settings[key]}
              onChange={event => edit({ [key]: event.currentTarget.valueAsNumber })} />
          </Field>)}
        </div>
        <Toggle label={t.pause} value={settings.pauseWhenBusy} onChange={pauseWhenBusy => edit({ pauseWhenBusy })} />
      </>}
    </div>
  </>
}
