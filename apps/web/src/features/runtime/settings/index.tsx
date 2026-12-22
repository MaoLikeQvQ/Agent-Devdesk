import type { Snapshot } from '@agent-devdesk/contracts/engine/contracts.js'
import { Button } from '@radix-ui/themes'
import { useState } from 'react'
import { Read, type Props } from './common'
import { Memory } from './memory'
import { KnowledgeSettings } from '../knowledge/settings'
import { RequestLogSetting } from '../../request-logs/request-logs'
import { ComputeSettings } from '../../compute/compute-settings'
import { Models } from './models'
import { Roles } from './roles'
import { t } from './zh-CN'
import { SkillLibrary } from './skills'
import { Records } from './records'
import { Alerts } from './alerts'
import { work } from '../zh-CN'
import type { ModelUsageTotals } from '@agent-devdesk/contracts/engine/model-usage.js'
import './settings.css'

export function RuntimeSettings({ project, snapshot, refresh, initial }: Props & { snapshot: Snapshot; initial:string }) {
  const [tab, select] = useState(initial)
  return <div className="runtime-settings" key={project.runtimeId}>
    <nav aria-label={t.section} className="runtime-row">
      {Object.entries(t.tabs).map(([id, label]) =>
        <Button key={id} aria-pressed={tab === id} variant={tab === id ? 'solid' : 'soft'} onClick={() => select(id)}>{label}</Button>)}
    </nav>
    <div>
      {tab === 'models' && <Read project={project} name={['models']} load={project.models.settings}>{settings =>
        <Models project={project} settings={settings} refresh={refresh} />
      }</Read>}
      {tab === 'compute' && <ComputeSettings active />}
      {tab === 'roles' && <Roles project={project} refresh={refresh} />}
      {tab === 'skills' && <SkillLibrary refresh={refresh} />}
      {tab === 'requestLogs' && <RequestLogSetting />}
      {tab === 'alerts' && <Alerts />}
      {(tab === 'records' || tab === 'logs' || tab === 'trash') && <Records project={project} snapshot={snapshot} refresh={refresh} tab={tab} />}
      {tab === 'memory' && <Memory project={project} refresh={refresh} />}
      {tab === 'knowledge' && <KnowledgeSettings project={project} />}
      {tab === 'approval' && <section>
        <small>{t.approval}</small>
        {snapshot.tasks.map(task => <div key={task.id}>{task.title} · {task.deliveryPolicy?.approval === 'human' ? t.human : t.automatic}</div>)}
      </section>}
      {tab === 'usage' && <Read project={project} name={['usage']} load={project.modelUsage}>{usage => <>
        <section><strong>{t.total} · {usage.total?.toLocaleString() ?? t.unknown}</strong></section>
        {usage.models.map(m => <section key={m.id}>
          <strong>{m.modelId} · {m.usage.total.toLocaleString()}</strong>
          <small>{m.connection} {m.historical && t.historical}</small>
          {usage.total != null && usage.total > 0 && <small>{work.share} · {(m.usage.total * 100 / usage.total).toFixed(1)}%</small>}
          <Usage value={m.usage}/>
          {m.main && <details><summary>{t.roles.main} · {m.main.total.toLocaleString()}</summary><Usage value={m.main}/></details>}
          {m.tasks.map(task => <details key={task.id}><summary>{task.title} · {task.usage.total.toLocaleString()}</summary><Usage value={task.usage}/></details>)}
        </section>)}
      </>}</Read>}
    </div>
  </div>
}

function Usage({ value }: {value: ModelUsageTotals}) {
  return <div className="runtime-row">
    <small>{t.cacheRead} · {value.cacheRead.toLocaleString()}</small>
    <small>{t.cacheWrite} · {value.cacheWrite.toLocaleString()}</small>
    {value.estimatedUsd != null && <small>{t.estimatedUsd} · ${value.estimatedUsd.toLocaleString('en-US', { maximumFractionDigits: 6 })}</small>}
    {value.longContextRequests != null && <small>{t.longContextRequests} · {value.longContextRequests.toLocaleString()}</small>}
    {!!value.unpricedTokens && <small>{t.unpricedTokens} · {value.unpricedTokens.toLocaleString()}</small>}
    <small>{work.hit} · {value.hitRate == null ? t.unknown : value.hitRate.toFixed(1)+'%'}</small>
  </div>
}
