import type { ComputeAction, ComputeSettings as Settings, ComputeState } from '@agent-devdesk/contracts'
import { Button, SegmentedControl } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { json, send } from '../../shared/api/client'
import { ErrorBox, Loading, LoadingLabel } from '../../shared/ui/ui'
import { Controls } from './controls'
import { Devices } from './devices'
import { LocalResources, Pool, Usage, type Actions } from './resources'
import { savedSettings, validate } from './model'
import { computeCopy as t } from './zh-CN'
import './compute.css'

const path = '/api/compute'
const key = ['compute']
const notices: Partial<Record<ComputeAction['action'],string>> = {
  probe: t.probed, refresh: t.synced, save: t.saved, revoke: t.revoked, reset: t.restored,
}

export function ComputeSettings({ active }: { active: boolean }) {
  const client = useQueryClient()
  const [tab, select] = useState('settings')
  // Keep the revision that was actually edited, even while pairing and usage refresh.
  const [draft, setDraft] = useState<{ revision: number; settings: Settings }>()
  const mutation = useMutation({
    mutationFn: (action: ComputeAction) => send<ComputeState>(path, action),
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess(state, action) {
      client.setQueryData(key, state)
      if (action.action === 'save') setDraft(undefined)
    },
    onError: () => { void client.invalidateQueries({ queryKey: key }) },
  })
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => json<ComputeState>(path, { signal }),
    enabled: active && !mutation.isPending,
    refetchInterval: active ? 3000 : false,
  })
  const state = query.data
  if (!state) return query.error ? <ErrorBox error={query.error} retry={() => void query.refetch()} /> : <Loading />

  const pending = mutation.isPending ? mutation.variables.action : undefined
  const run: Actions['run'] = (action, done) => mutation.mutate(action, { onSuccess: () => done?.() })
  const settings = draft?.settings ?? state.settings
  const edit = (change: Partial<Settings>) => {
    if (mutation.isSuccess) mutation.reset()
    setDraft({ revision: draft?.revision ?? state.revision, settings: { ...settings, ...change } })
  }
  const actions = { state, run, pending }
  const problem = draft && (draft.revision === state.revision ? validate(settings) : t.conflict)
  const notice = mutation.isSuccess && notices[mutation.variables.action]
  return <div className="compute-panel">
    <div className="compute-nav">
      <SegmentedControl.Root value={tab} onValueChange={select} aria-label={t.title}>
        {Object.entries(t.tabs).map(([id, label]) => <SegmentedControl.Item value={id} key={id}>
          {label}{id === 'devices' && !!state.transport.pending.length && ' · ' + state.transport.pending.length}
        </SegmentedControl.Item>)}
      </SegmentedControl.Root>
    </div>
    <ErrorBox error={query.error} retry={() => void query.refetch()} />
    <ErrorBox error={mutation.error} />
    {state.warning && <p role="status" className="compute-notice">{state.warning}</p>}
    {notice && !draft && <p role="status" className="compute-success">{notice}</p>}
    {tab !== 'devices' && state.transport.pending.length > 0 &&
      <Button variant="soft" onClick={() => select('devices')}>{t.pending} · {state.transport.pending.length}</Button>}
    <fieldset disabled={pending === 'save'} className="compute-content">
      {tab === 'settings' && <Controls state={state} settings={settings} edit={edit} select={select} />}
      {tab === 'local' && <LocalResources {...actions} settings={settings} edit={edit} />}
      {tab === 'devices' && <Devices {...actions} />}
      {tab === 'pool' && <Pool {...actions} />}
      {tab === 'usage' && <Usage state={state} />}
    </fieldset>
    {draft && <div className="settings-form-footer compute-footer">
      <small role="status">{problem || (state.transport.enabled ? t.interrupt : t.unsaved)}</small>
      <div className="settings-secondary-actions">
        <Button variant="soft" disabled={!!pending} onClick={() => { setDraft(undefined); mutation.reset() }}>{t.discard}</Button>
        <Button disabled={!!pending || !!problem} onClick={() => run({
          action: 'save', revision: draft.revision, settings: savedSettings(settings, state.local),
        })}>
          <LoadingLabel pending={pending === 'save'}>{t.save}</LoadingLabel>
        </Button>
      </div>
    </div>}
  </div>
}
