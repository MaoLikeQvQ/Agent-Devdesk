import type { ModelSettings, ModelTest } from '@agent-devdesk/contracts/engine/model-settings.js'
import { Button, Checkbox, TextField } from '@radix-ui/themes'
import { useState } from 'react'
import { api } from '../../../shared/api/client'
import { Choice, Field } from '../../../shared/ui/ui'
import { Actions, Read, type Props } from './common'
import { t } from './zh-CN'

export function modelOptions(settings: ModelSettings): [string, string][] {
  return settings.models.map(m => [m.id, [m.modelId, new URL(m.baseUrl).host, m.protocol, m.id.slice(-6)].join(' · ')])
}

export function Models({ project, refresh, settings }: Props & { settings: ModelSettings }) {
  const [source, setSource] = useState('')
  const [edit, setEdit] = useState('')
  const options = modelOptions(settings)
  const expectedRevision = settings.revision
  return <>
    <section>
      <strong>{t.models}</strong>
      <small>{t.shared}</small>
      <Read project={project} name={['workspace']} load={api.snapshot}>{workspace =>
        <Actions refresh={refresh}>{run => <div className="runtime-row">
          <Field label={t.workspace}>
            <Choice label={t.workspace} placeholder={t.choose} value={source} onChange={setSource}
              options={[
                ...(workspace.model.modelId || workspace.defaultConnectionId ? [['default', t.workspaceDefault] as [string, string]] : []),
                ...workspace.connections.map((c): [string, string] => [c.id, c.name + ' · ' + c.modelId]),
              ]} />
          </Field>
          <Button disabled={!source} onClick={() => run(() => api.engine.importWorkspaceModel({
            expectedRevision, connectionId: source === 'default' ? undefined : source,
          }), () => setSource(''))}>{t.import}</Button>
        </div>}</Actions>
      }</Read>
      {options.length > 0 && <Actions refresh={refresh}>{run =>
        <Field label={t.defaultModel}><Choice label={t.defaultModel} value={settings.defaultModelId ?? ''} options={options}
          onChange={defaultModelId => run(() => project.models.assign({ expectedRevision, defaultModelId }))} /></Field>
      }</Actions>}
    </section>
    <section>
      <Field label={t.connection}><Choice label={t.connection} value={edit} onChange={setEdit} options={[[ '', t.add ], ...options]} /></Field>
      <Connection key={JSON.stringify(settings.models.find(m => m.id === edit) ?? '')} project={project} refresh={refresh} settings={settings} id={edit} />
    </section>
    <section>
      <strong>{t.context}</strong>
      <Context project={project} refresh={refresh} settings={settings} key={expectedRevision} />
    </section>
  </>
}

function Connection({ project, refresh, settings, id }: Props & { settings: ModelSettings; id: string }) {
  const record = settings.models.find(m => m.id === id)
  const [draft, set] = useState<ModelTest>({
    id: record?.id, modelId: record?.modelId ?? '', protocol: record?.protocol ?? 'openai',
    baseUrl: record?.baseUrl ?? '', contextWindow: record?.contextWindow,
  })
  const [revision, setRevision] = useState(settings.revision)
  const [dirty, setDirty] = useState(false)
  function change(patch: Partial<ModelTest>) {
    if (!dirty) setRevision(settings.revision)
    setDirty(true)
    set({ ...draft, ...patch })
  }
  const keep = record && record.baseUrl === draft.baseUrl && record.protocol === draft.protocol
  const ready = draft.modelId.trim() && draft.baseUrl.trim() && (keep || draft.apiKey?.trim())
  return <Actions refresh={refresh}>{run => <>
    <div className="runtime-row">
      <Field label={t.protocol}><Choice label={t.protocol} value={draft.protocol}
        options={['openai', 'openai-responses', 'anthropic'].map(p => [p, p])}
        onChange={protocol => change({ protocol: protocol as ModelTest['protocol'] })} /></Field>
      <Field label={t.model}><TextField.Root value={draft.modelId} onChange={e => change({ modelId: e.target.value })} /></Field>
    </div>
    <Field label={t.url}><TextField.Root value={draft.baseUrl} onChange={e => change({ baseUrl: e.target.value })} /></Field>
    <div className="runtime-row">
      <Field label={t.key}><TextField.Root type="password" autoComplete="new-password" placeholder={keep ? t.keep : ''}
        value={draft.apiKey ?? ''} onChange={e => change({ apiKey: e.target.value || undefined })} /></Field>
      <Field label={t.window}><TextField.Root type="number" min={1} placeholder={record?.effectiveWindow.toString() ?? t.auto}
        value={draft.contextWindow ?? ''} onChange={e => change({ contextWindow: Number(e.target.value) || null })} /></Field>
    </div>
    <div className="runtime-row">
      <Button variant="soft" disabled={!ready} onClick={() => run(() => project.models.test(draft))}>{t.test}</Button>
      <Button disabled={!ready || !dirty} onClick={() => run(() => project.models.save({ ...draft, expectedRevision: revision }), () => {
        setDirty(false)
        set(id ? { ...draft, apiKey: undefined } : { protocol: 'openai', baseUrl: '', modelId: '' })
      })}>{t.save}</Button>
    </div>
  </>}</Actions>
}

function Context({ project, refresh, settings }: Props & { settings: ModelSettings }) {
  const [context, set] = useState(settings.context)
  return <Actions refresh={refresh}>{run => <>
    <div className="runtime-row">
      <Field label={t.defaultWindow}><TextField.Root type="number" min={1} value={context.defaultWindow}
        onChange={e => set({ ...context, defaultWindow: Number(e.target.value) })} /></Field>
      <Field label={t.threshold}><TextField.Root type="number" min={1} max={99} value={context.thresholdPercent}
        onChange={e => set({ ...context, thresholdPercent: Number(e.target.value) })} /></Field>
    </div>
    <label className="runtime-row"><Checkbox checked={context.autoCompact}
      onCheckedChange={value => set({ ...context, autoCompact: value === true })} />{t.compact}</label>
    <label className="runtime-row"><Checkbox disabled={!context.autoCompact} checked={context.costProtection !== false}
      onCheckedChange={value => set({ ...context, costProtection: value === true })} />{t.costProtection}</label>
    <small>{t.costProtectionHint}</small>
    <Button onClick={() => run(() => project.models.assign({ expectedRevision: settings.revision, context }))}>{t.save}</Button>
  </>}</Actions>
}
