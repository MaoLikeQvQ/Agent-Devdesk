import { useState } from 'react'
import { Button, Checkbox, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import type { MediaApi, MediaModel, MediaModelDraft, MediaScope, MediaSession, MediaSettingsChange } from '@agent-devdesk/contracts'
import { Choice, ErrorBox, Field, Loading } from '../../shared/ui/ui'
import { media, mediaSettingsKey } from './api'
import { mediaText as t } from './zh-CN'

const defaultUrl = (api: MediaApi) => api === 'pi-image' ? 'https://radius.pi.dev/v1'
  : api === 'openai-images' ? 'https://api.openai.com/v1' : 'https://openrouter.ai/api/v1'
const empty: MediaModelDraft = {
  name: '', modelId: '', api: 'openrouter-images', baseUrl: defaultUrl('openrouter-images'), edit: false, enabled: true,
}

export function SessionModel({ scope, session, busy, refresh }: {
  scope: MediaScope; session: MediaSession; busy: boolean; refresh: () => void
}) {
  const prefer = useMutation({
    mutationFn: (value: string) => media.prefer(scope, value || undefined),
    onSettled: refresh,
  })
  const { preferredModel, models } = session
  if (!preferredModel && !models.length) return null
  const unavailable = preferredModel && !models.some(item => item.id === preferredModel)
  const options: [string, string][] = [['', t.unpin]]
  if (preferredModel && unavailable) options.push([preferredModel, t.unavailable])
  for (const model of models) options.push([model.id, [model.name, model.modelId, new URL(model.baseUrl).host].join(' · ')])
  return <>
    <Field label={t.choose} hint={unavailable ? t.modelUnavailable : undefined}>
      <Choice label={t.choose} value={preferredModel ?? ''} options={options} disabled={busy || prefer.isPending}
        onChange={value => prefer.mutate(value)} />
    </Field>
    <ErrorBox error={prefer.error} />
  </>
}

export function MediaSettings({ embedded = false }: { embedded?: boolean }) {
  const client = useQueryClient()
  const settings = useQuery({ queryKey: mediaSettingsKey, queryFn: ({ signal }) => media.settings(signal), retry: false })
  const [editing, setEditing] = useState<{ draft: MediaModelDraft; revision: number; previous?: MediaModel }>()
  const [removing, setRemoving] = useState<string>()
  const [preset, setPreset] = useState('')
  const change = useMutation({
    gcTime: 0,
    mutationFn: (input: MediaSettingsChange) => media.configure(input),
    onSuccess(value) {
      client.setQueryData(mediaSettingsKey, value)
      void client.invalidateQueries({ predicate: q => q.queryKey[0] === 'media' && q.queryKey.at(-1) === 'session' })
      setEditing(undefined)
      setRemoving(undefined)
      change.reset()
    },
  })
  if (settings.isPending) return <Loading />
  if (!settings.data) return <ErrorBox error={settings.error} retry={() => void settings.refetch()} />
  const { revision, models, presets } = settings.data
  function start(previous?: MediaModel) {
    const { hasKey: _, ...draft } = previous ?? { ...empty, hasKey: false }
    change.reset()
    setRemoving(undefined)
    setEditing({ draft, revision, previous })
    setPreset('')
  }
  const draft = editing?.draft
  function patch(values: Partial<MediaModelDraft>) {
    if (!editing) return
    setEditing({ ...editing, draft: { ...editing.draft, ...values } })
  }
  const keep = editing?.previous?.hasKey && editing.previous.baseUrl === draft?.baseUrl && editing.previous.api === draft.api
  return <section className="media-stack media-settings">
    <div className="media-row">
      {!embedded && <strong>{t.settings}</strong>}
      {!editing && <Button type="button" size="1" variant="soft" onClick={() => start()}><Plus size={14} />{t.addModel}</Button>}
    </div>
    <small>{t.modelNote}</small>
    {!editing && !models.length && <p>{t.modelEmpty}</p>}
    {!editing && models.map(model => <div key={model.id} className="media-row media-model-row">
      <div>
        <strong>{model.name}</strong>{!model.enabled && <small> · {t.disabled}</small>}
        <small>{model.modelId} · {new URL(model.baseUrl).host}{model.edit && ' · ' + t.editCapable}</small>
      </div>
      {removing === model.id ? <>
        <Button type="button" size="1" variant="soft" onClick={() => setRemoving(undefined)}>{t.cancel}</Button>
        <Button type="button" size="1" color="red" loading={change.isPending}
          onClick={() => change.mutate({ action: 'remove', id: model.id, revision })}>{t.confirmRemove}</Button>
      </> : <>
        <Button type="button" size="1" variant="outline" onClick={() => start(model)}>{t.edit}</Button>
        <Button type="button" size="1" variant="soft" color="gray" aria-label={t.removeModel(model.name)}
          onClick={() => setRemoving(model.id)}>{t.remove}</Button>
      </>}
    </div>)}
    {editing && draft && <>
      <Field label={t.preset}>
        <Choice label={t.preset} value={preset} onChange={value => {
          setPreset(value)
          patch({ ...(value ? presets[Number(value)] : empty), apiKey: undefined })
        }} options={[[ '', t.custom ], ...presets.map((item, i): [string, string] => [String(i), item.name + ' · ' + t.apis[item.api]])]} />
      </Field>
      <div className="media-columns">
        <Field label={t.label}><TextField.Root value={draft.name} maxLength={100} onChange={e => patch({ name: e.target.value })} /></Field>
        <Field label={t.api}>
          <Choice label={t.api} value={draft.api} options={Object.entries(t.apis)}
            onChange={value => {
              setPreset('')
              const api = value as MediaApi
              patch({ api, baseUrl: defaultUrl(api), apiKey: undefined })
            }} />
        </Field>
      </div>
      <Field label={t.url} hint={t.urlHint}><TextField.Root aria-label={t.url} value={draft.baseUrl} maxLength={2048}
        onChange={e => { setPreset(''); patch({ baseUrl: e.target.value, apiKey: undefined }) }} /></Field>
      <div className="media-columns">
        <Field label={t.model}><TextField.Root value={draft.modelId} maxLength={200}
          onChange={e => { setPreset(''); patch({ modelId: e.target.value }) }} /></Field>
        <Field label={t.key}><TextField.Root type="password" autoComplete="new-password" value={draft.apiKey ?? ''}
          placeholder={keep ? t.keySaved : t.keyNew} onChange={e => patch({ apiKey: e.target.value || undefined })} /></Field>
      </div>
      <div className="media-row">
        <label><Checkbox checked={draft.enabled} onCheckedChange={value => patch({ enabled: !!value })} />{t.enable}</label>
        <label><Checkbox checked={draft.edit} onCheckedChange={value => patch({ edit: !!value })} />{t.editCapable}</label>
      </div>
      <div className="dialog-actions">
        <Button type="button" variant="soft" color="gray" disabled={change.isPending}
          onClick={() => { setEditing(undefined); change.reset() }}>{t.cancel}</Button>
        <Button type="button" loading={change.isPending} disabled={!draft.name.trim() || !draft.baseUrl.trim() || !draft.modelId.trim()}
          onClick={() => change.mutate({ action: 'save', revision: editing.revision, model: draft })}>{t.save}</Button>
      </div>
    </>}
    <ErrorBox error={change.error ?? settings.error} />
  </section>
}
