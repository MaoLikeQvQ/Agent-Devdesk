import type { Role } from '@agent-devdesk/contracts/engine/contracts.js'
import type { KnowledgeDocument, KnowledgeSettings as LearningSettings } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, Checkbox, IconButton, SegmentedControl, TextField } from '@radix-ui/themes'
import { RefreshCw } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { copy, date } from '../../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading, LoadingLabel } from '../../../shared/ui/ui'
import { Read } from '../settings/common'
import { modelOptions } from '../settings/models'
import { t as labels } from '../settings/zh-CN'
import { Roles, useLibraryStatus, useUpdate, type Panel } from './common'
import { t } from './zh-CN'
import './knowledge.css'
import './settings.css'

export function KnowledgeSettings({ project, scope }: { project: Panel['project']; scope?: ReactNode }) {
  const [tab, select] = useState('settings')
  const state = useLibraryStatus(project)
  const documents = !project.ungrouped && tab === 'documents'
  const status = state.data
  return <div className="kb-panel kb-settings">
    <header className="kb-row">
      {project.ungrouped ? <h2>{t.tabs.settings}</h2> :
        <SegmentedControl.Root value={tab} onValueChange={select} aria-label={copy.knowledgeBase}>
          <SegmentedControl.Item value="settings">{t.tabs.settings}</SegmentedControl.Item>
          <SegmentedControl.Item value="documents">{t.tabs.documents}</SegmentedControl.Item>
        </SegmentedControl.Root>}
      {scope}
      <IconButton type="button" variant="ghost" title={t.refresh} aria-label={t.refresh}
        disabled={state.isFetching} onClick={() => void state.refetch()}><RefreshCw size={15} /></IconButton>
    </header>
    <ErrorBox error={state.error} retry={() => void state.refetch()} />
    {state.isPending ? <Loading /> : status && <div key={project.id}>
      <div hidden={documents}><Learning project={project} status={status} /></div>
      {!project.ungrouped && <div hidden={!documents}><Documents project={project} status={status} /></div>}
    </div>}
  </div>
}

function DocumentForm({ project, status, source }: Panel & { source?: KnowledgeDocument }) {
  const [path, setPath] = useState(source?.path ?? '')
  const [roles, setRoles] = useState<Role[]>(source?.roles ?? [])
  const [allowAnswer, setAllowAnswer] = useState(source?.allowAnswer ?? false)
  const [confirm, setConfirm] = useState(false)
  const relative = path.trim().split('/').filter(part => part && part !== '.').join('/') || '.'
  const duplicate = !source && !!path.trim() && status.documents.some(item => item.path === relative)
  const action = useUpdate(project, project.knowledge.documents, () => {
    if (!source) { setPath(''); setRoles([]); setAllowAnswer(false) }
  })
  return <form onSubmit={event => {
    event.preventDefault()
    if (!confirm && !duplicate && path.trim() && !action.isPending) action.mutate({ action: 'sync', path: path.trim(), roles, allowAnswer })
  }}>
    <fieldset className="kb-fields" disabled={action.isPending} onChange={() => action.reset()}>
      {!source && <Field label={t.path} hint={duplicate ? t.duplicate : t.relative}>
        <TextField.Root required maxLength={1000} value={path} onChange={event => setPath(event.target.value)} />
      </Field>}
      <Roles roles={roles} change={setRoles} />
      <label><Checkbox checked={allowAnswer} onCheckedChange={v => setAllowAnswer(v === true)} />{t.allowAnswer}</label>
      {confirm && <small>{t.removeHint}</small>}
      <div className="kb-row">
        {confirm ? <>
          <Button variant="soft" type="button" onClick={() => setConfirm(false)}>{copy.cancel}</Button>
          <Button color="red" type="button" onClick={() => action.mutate({ action: 'remove', path, roles })}>
            <LoadingLabel pending={action.isPending}>{t.confirmRemove}</LoadingLabel>
          </Button>
        </> : <>
          <Button type="submit" disabled={!path.trim() || duplicate}><LoadingLabel pending={action.isPending}>{source ? t.sync : t.addPath}</LoadingLabel></Button>
          {source && <Button variant="soft" type="button" color="red" onClick={() => setConfirm(true)}>{t.remove}</Button>}
          {action.isSuccess && <small role="status">{t.updated}</small>}
        </>}
      </div>
      <ErrorBox error={action.error} />
    </fieldset>
  </form>
}

function Documents({ project, status }: Panel) {
  return <>
    <section>
      <p>{t.syncHint}</p>
      <DocumentForm project={project} status={status} />
    </section>
    <section>
      <h2>{t.docs}</h2>
      {!status.documents.length && <p>{t.filesEmpty}</p>}
      {status.documents.map(source => <details key={source.path}>
        <summary>{source.path}
          <small>{t.indexed} {source.indexed} · {t.skipped} {source.skipped} · {date(source.updatedAt)}</small>
          {source.error && <span className="kb-warning">{source.error}</span>}
        </summary>
        <DocumentForm key={source.updatedAt} project={project} status={status} source={source} />
      </details>)}
    </section>
  </>
}

function TagForm({ project, status }: Panel) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const action = useUpdate(project, project.knowledge.manage, () => { setFrom(''); setTo('') })
  return <section>
    <h2>{t.renameTag}</h2>
    <p>{t.renameHint}</p>
    <form onSubmit={event => {
      event.preventDefault()
      if (!action.isPending) action.mutate({ action: 'renameTag', from, to, revision: status.revision })
    }}>
      <fieldset className="kb-fields" disabled={action.isPending} onChange={() => action.reset()}>
        <datalist id="kb-tags">{status.tags.map(tag => <option key={tag} value={tag} />)}</datalist>
        <div className="kb-row">
          <Field label={t.oldName}><TextField.Root required list="kb-tags" maxLength={100} value={from} onChange={e => setFrom(e.target.value)} /></Field>
          <Field label={t.newName}><TextField.Root required list="kb-tags" maxLength={100} value={to} onChange={e => setTo(e.target.value)} /></Field>
        </div>
        <div className="kb-row">
          <Button type="submit" disabled={!from.trim() || !to.trim() || from.trim() === to.trim()}>{t.renameTag}</Button>
          {action.isSuccess && <small role="status">{copy.saved}</small>}
        </div>
        <ErrorBox error={action.error} />
      </fieldset>
    </form>
  </section>
}

function Learning({ project, status }: Panel) {
  const [draft, setDraft] = useState<LearningSettings>()
  const settings = draft ?? status.settings
  const save = useUpdate(project, project.knowledge.settings, () => setDraft(undefined))
  const retry = useUpdate(project, project.knowledge.retry)
  function change(values: Partial<LearningSettings>) {
    save.reset()
    setDraft({ ...settings, ...values })
  }

  return <>
    <section>
      <form onSubmit={event => {
        event.preventDefault()
        if (!save.isPending && draft) save.mutate(draft)
      }}>
        <fieldset disabled={save.isPending} className="kb-fields">
          <div>
            <label><Checkbox checked={settings.enabled} onCheckedChange={v => change({ enabled: v === true })} />{t.enabled}</label>
            <small>{project.ungrouped ? t.ungroupedLearnHint : t.learnHint}</small>
          </div>
          <div>
            <label><Checkbox checked={settings.recall} onCheckedChange={v => change({ recall: v === true })} />{t.recall}</label>
            <small>{t.recallHint}</small>
          </div>
          {!project.ungrouped && <div>
            <label><Checkbox checked={!!settings.shareChecks} onCheckedChange={v => change({ shareChecks: v === true })} />{t.shareChecks}</label>
            <small>{t.shareChecksHint}</small>
          </div>}
          <Field label={t.policy} hint={t.policyHint}>
            <Choice label={t.policy} options={Object.entries(t.policies)} value={settings.modelPolicy}
              onChange={v => change({ modelPolicy: v as LearningSettings['modelPolicy'] })} />
          </Field>
          {settings.modelPolicy !== 'off' && <Read project={project} name={['models']} load={project.models.settings}>{models => {
            const connections = modelOptions(models)
            const inherited = connections.find(([id]) => id === models.defaultModelId)?.[1]
            const options: [string, string][] = [['', labels.inherit], ...connections]
            return <div className="kb-row">
              {(['learningModel', 'answerModel'] as const).map(name =>
                <Field key={name} label={t[name]} hint={settings[name] ? undefined : inherited ?? t.noModel}>
                  <Choice label={t[name]} options={options} value={settings[name] ?? ''} onChange={v => change({ [name]: v || null })} />
                </Field>)}
            </div>
          }}</Read>}
          <Field label={t.budget} hint={t.budgetHint}>
            <TextField.Root type="number" value={settings.dailyTokens} min={0} max={100000000} required
              onChange={e => change({ dailyTokens: Number(e.target.value) })} />
          </Field>
          <div className="kb-row">
            <Button type="submit" disabled={!draft}><LoadingLabel pending={save.isPending}>{copy.save}</LoadingLabel></Button>
            {draft && <Button type="button" variant="soft" onClick={() => { setDraft(undefined); save.reset() }}>{copy.cancel}</Button>}
            {save.isSuccess && <small role="status">{copy.saved}</small>}
          </div>
          <ErrorBox error={save.error} />
        </fieldset>
      </form>
    </section>
    <TagForm project={project} status={status} />
    <section>
      <h2>{t.activity}</h2>
      <div className="kb-row">
        <span>{status.running ? t.waiting : status.settings.enabled ? t.idle : t.paused}</span>
        <small>{t.pending} {status.pending} · {t.failed} {status.failed}</small>
        {!!status.failed && <Button variant="soft" disabled={retry.isPending} onClick={() => retry.mutate()}>{t.retry}</Button>}
      </div>
      <ErrorBox error={retry.error || status.error} />
    </section>
    <section>
      <h2>{t.usage}</h2>
      {!status.usage.length && <p>{labels.empty}</p>}
      {status.usage.map((item, i) => <div className="kb-row" key={i}>
        <span>{t.purpose[item.purpose]} · {item.model}</span>
        <small>{item.date} · {item.calls} {t.calls} · {item.tokens == null ? t.unknown : item.tokens.toLocaleString() + ' Token'}</small>
      </div>)}
    </section>
  </>
}
