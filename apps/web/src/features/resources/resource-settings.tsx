import type { AgentHarness, AgentTarget, MemoryEntry, MemoryProposal, ResourceUse, Snapshot } from '@agent-devdesk/contracts'
import { Button, Checkbox, TextArea, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { json, send } from '../../shared/api/client'
import { Choice, ErrorBox, Field, Loading } from '../../shared/ui/ui'
import { SkillAssignments } from './skill-discovery'
import { Review, Usage } from './session-memory'
import { resources as t } from './zh-CN'
import './resources.css'

type Data = { proposals: MemoryProposal[]; memories: MemoryEntry[]; harness: AgentHarness; usage: ResourceUse[] }
type Draft = Omit<MemoryEntry, 'id'> & { id?: string }
type Props = { snapshot: Snapshot; initial: string; mode: 'memory' | 'harness' }

export function ResourceSettings({ snapshot, initial, mode }: Props) {
  const [project, setProject] = useState(initial)
  const [target, setTarget] = useState<AgentTarget>('main')
  const [dirty, setDirty] = useState(false)
  const key = ['resources', project, target]
  const query = useQuery({
    queryKey: key,
    queryFn: () => json<Data>('/api/resources?target=' + target + (project ? '&projectId=' + encodeURIComponent(project) : '')),
  })
  function change(action: () => void) {
    if (dirty && !window.confirm(t.discard)) return
    setDirty(false)
    action()
  }
  return <div className="resource-stack">
    <section className="resource-scope-bar">
      <Field label={t.scope}><Choice label={t.scope} value={project} onChange={id => change(() => setProject(id))}
        options={[[ '', t.global ], ...snapshot.projects.map(item => [item.id, item.name] as [string, string])]} /></Field>
      <Field label={t.target}><Choice label={t.target} value={target} onChange={id => change(() => setTarget(id as AgentTarget))}
        options={Object.entries(t.targets)} /></Field>
    </section>
    <ErrorBox error={query.error} />
    {query.isPending && <Loading />}
    {query.data && <div className="resource-stack" key={key.join('/')}>
      {mode === 'memory' ? <Memories data={query.data} dirty={dirty} mark={setDirty} /> :
        <Harness profile={query.data.harness} skills={snapshot.skills} mark={setDirty} />}
      <section className="settings-card">
        <div className="settings-card-heading"><div><h3>{t.usage}</h3><p>{project ? t.usageHelp : t.usageGlobal}</p></div>
          {project && <Button variant="soft" disabled={query.isFetching} onClick={() => query.refetch()}>{t.refresh}</Button>}
        </div>
        {project && <div className="settings-fields resource-history">
          {!query.data.usage.length && <small>{t.noUsage}</small>}
          <Usage items={query.data.usage} />
        </div>}
      </section>
    </div>}
  </div>
}

function Memories({ data, dirty, mark }: { data: Data; dirty: boolean; mark: (dirty: boolean) => void }) {
  const client = useQueryClient()
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('')
  const [draft, setDraft] = useState<Draft>()
  const { projectId, target } = data.harness
  const filtered = data.memories.filter(item => (!category || item.category === category) &&
    (item.title + item.content).toLowerCase().includes(search.trim().toLowerCase()))
  const save = useMutation({
    mutationFn: (remove: boolean) => send('/api/resources/memory' + (remove ? '/remove' : ''), draft),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['resources'] })
      setDraft(undefined)
      mark(false)
    },
  })
  function open(entry?: Draft) {
    if (dirty && !window.confirm(t.discard)) return
    save.reset()
    mark(false)
    setDraft(entry)
  }
  function edit(fields: Partial<Draft>) {
    if (draft) setDraft({ ...draft, ...fields })
    mark(true)
  }
  return <>
    {!!data.proposals.length && <Review proposals={data.proposals} editing={!!draft} />}
    <section className="settings-card">
      <div className="settings-card-heading"><div><p>{t.memoryHelp}</p></div>
        <Button size="1" className="dashboard-primary" disabled={save.isPending} onClick={() => open({ projectId, target, enabled: true, version: 0, title: '', content: '', category: 'fact' })}>{t.create}</Button>
      </div>
      {draft && <div className="settings-fields">
        <Field label={t.title}><TextField.Root value={draft.title} maxLength={500} onChange={e => edit({ title: e.target.value })} /></Field>
        <Field label={t.category}><Choice label={t.category} value={draft.category} options={Object.entries(t.categories)}
          onChange={category => edit({ category: category as Draft['category'] })} /></Field>
        <Field label={t.content}><TextArea rows={7} value={draft.content} maxLength={50000} onChange={e => edit({ content: e.target.value })} /></Field>
        <label><Checkbox checked={draft.enabled} onCheckedChange={value => edit({ enabled: !!value })} /> {t.enabled}</label>
        <ErrorBox error={save.error} />
        <div className="settings-secondary-actions">
          <Button disabled={save.isPending || !draft.title.trim()} onClick={() => save.mutate(false)}>{t.save}</Button>
          <Button variant="soft" disabled={save.isPending} onClick={() => open()}>{t.cancel}</Button>
          {draft.id && <Button color="red" variant="soft" disabled={save.isPending} onClick={() => window.confirm(t.confirm) && save.mutate(true)}>{t.remove}</Button>}
        </div>
      </div>}
      <div className="settings-fields">
        <div className="resource-filter-row">
          <TextField.Root aria-label={t.search} placeholder={t.search} value={search} onChange={event => setSearch(event.target.value)} />
          <Choice label={t.category} options={[[ '', t.all ], ...Object.entries(t.categories)]} value={category} onChange={setCategory} />
        </div>
        {!filtered.length && <small className="muted">{t.empty}</small>}
        {filtered.length > 0 && <div className="resource-list-group">
          {filtered.map(entry => <div className="resource-row" key={entry.id}>
            <div><strong>{entry.title}</strong><small>{t.categories[entry.category]} · {entry.enabled ? t.enabled : t.disabled}</small></div>
            <Button size="1" variant="soft" color="gray" disabled={save.isPending} onClick={() => open(entry)}>{t.edit}</Button>
          </div>)}
        </div>}
      </div>
    </section>
  </>
}

function Harness({ profile, skills, mark }: { profile: AgentHarness; skills: Snapshot['skills']; mark: (dirty: boolean) => void }) {
  const client = useQueryClient()
  const [draft, setDraft] = useState<AgentHarness>()
  const value = draft ?? profile
  const save = useMutation({
    mutationFn: () => send<AgentHarness>('/api/resources/harness', value),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['resources'] })
      setDraft(undefined)
      mark(false)
    },
  })
  function edit(fields: Partial<AgentHarness>) {
    save.reset()
    mark(true)
    setDraft({ ...value, ...fields })
  }
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(item => item !== id) : [...list, id]
  return <section className="settings-card">
    <div className="settings-card-heading"><div><h3>{t.targets[value.target]}</h3>
      <p>{!value.projectId ? t.globalHelp : value.version ? t.override : t.inherit}</p></div></div>
    <fieldset className="settings-fields resource-fieldset" disabled={save.isPending}>
      <Field label={t.behavior}><TextArea rows={6} value={value.instructions} maxLength={16000} onChange={e => edit({ instructions: e.target.value })} /></Field>
      {(['globalMemory', 'projectMemory', 'inheritSkills'] as const).map(field => <label key={field}>
        <Checkbox checked={value[field]} onCheckedChange={checked => edit({ [field]: !!checked })} /> {t[field]}</label>)}
      <SkillAssignments managed={skills} projectId={value.projectId} selected={value.skillIds}
        onChange={skillIds => edit({ skillIds, delegatedSkillIds: value.delegatedSkillIds.filter(id => skillIds.includes(id)) })}
        delegated={value.delegatedSkillIds} onDelegate={value.target === 'worker' ? id =>
          edit({ delegatedSkillIds: toggle(value.delegatedSkillIds, id) }) : undefined} />
      <ErrorBox error={save.error} />
      <div className="settings-secondary-actions"><Button size="1" className="dashboard-primary" disabled={!draft || save.isPending} onClick={() => save.mutate()}>{t.save}</Button>
        {save.isSuccess && <small>{t.saved}</small>}</div>
    </fieldset>
  </section>
}
