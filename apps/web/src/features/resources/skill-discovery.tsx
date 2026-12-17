import type { ExternalSkill, Project, Skill, SkillDiscovery } from '@agent-devdesk/contracts'
import { Button, Checkbox, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { json, send } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { Choice, ErrorBox, LoadingLabel } from '../../shared/ui/ui'
import { resources as t } from './zh-CN'
import './resources.css'

const url = '/api/resources/skills/discovered'
function useDiscovery(projectId: string) {
  return useQuery({
    queryKey: ['skill-discovery', projectId],
    queryFn: ({ signal }) => json<SkillDiscovery>(url + (projectId ? '?projectId=' + encodeURIComponent(projectId) : ''), { signal }),
    staleTime: 60_000,
  })
}

function RefreshSkills({ query, disabled }: { query: ReturnType<typeof useDiscovery>; disabled?: boolean }) {
  return <Button type="button" variant="soft" disabled={disabled || query.isFetching} onClick={() => void query.refetch()}>
    <LoadingLabel pending={query.isFetching}>{t.refreshSkills}</LoadingLabel>
  </Button>
}

type Item = Skill | ExternalSkill

function SkillList({ items, selected, onToggle, delegated, onDelegate, disabled, empty }: {
  items: Item[]
  selected: string[]
  onToggle?: (skill: Item) => void
  delegated?: string[]
  onDelegate?: (id: string) => void
  disabled?: boolean
  empty: string
}) {
  const [search, setSearch] = useState('')
  const term = search.trim().toLowerCase()
  const chosen = new Set(selected)
  const filtered = (term ? items.filter(skill => [skill.name, skill.path, 'description' in skill ? skill.description : '']
    .some(value => value.toLowerCase().includes(term))) : items)
    .slice()
    .sort((a, b) => Number(chosen.has(b.id)) - Number(chosen.has(a.id)))
  if (!items.length) return <small>{empty}</small>
  return <div className="skill-list">
    <TextField.Root type="search" aria-label={t.searchSkills} placeholder={t.searchSkills}
      value={search} onChange={event => setSearch(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter') event.preventDefault()
      }} />
    <div className="skill-list-items">
      {!filtered.length && <small>{t.noMatches}</small>}
      {filtered.map(skill => {
        const external = 'scope' in skill ? skill : undefined
        const checked = chosen.has(skill.id)
        const missing = !skill.path || (external && !external.available)
        const source = external ? [t[external.scope], ...external.sources.map(id => t.skillSources[id])].join(' · ') : t.managedSkill
        const secondaryText = external?.description || skill.path
        return <div className="skill-choice" key={skill.id}>
          <label>
            {onToggle && <Checkbox checked={checked} disabled={disabled || (!!missing && !checked)} onCheckedChange={() => onToggle(skill)} />}
            <span className="skill-choice-body">
              <span className="skill-choice-head">
                <strong>{skill.name}</strong>
                {missing
                  ? <span className="skill-source-tag skill-warning">{t.skillMissing}</span>
                  : <span className="skill-source-tag">{source}</span>}
              </span>
              {secondaryText && <small className={external?.description ? 'skill-desc' : 'skill-path'} title={skill.path || secondaryText}>{secondaryText}</small>}
            </span>
          </label>
          {onDelegate && checked && !missing && <label>
            <Checkbox checked={delegated?.includes(skill.id)} onCheckedChange={() => onDelegate(skill.id)} />{t.delegate}
          </label>}
        </div>
      })}
    </div>
  </div>
}

export function DiscoveredSkills({ projects }: { projects: Project[] }) {
  const client = useQueryClient()
  const [scope, setScope] = useState('')
  const projectId = projects.some(project => project.id === scope) ? scope : ''
  const query = useDiscovery(projectId)
  const [draft, setDraft] = useState<{ ids: string[]; version: string }>()
  const save = useMutation({
    mutationFn: (body: { ids: string[]; version: string }) => send<SkillDiscovery>(url, body),
    onSuccess: async result => {
      client.setQueryData(['skill-discovery', ''], result)
      setDraft(undefined)
      await client.invalidateQueries({ queryKey: ['skill-discovery'] })
    },
  })
  const items = query.data?.skills.filter(skill => (skill.available || skill.loaded) && skill.scope === (projectId ? 'project' : 'global')) ?? []
  const selected = draft?.ids ?? items.filter(skill => skill.loaded).map(skill => skill.id)
  const changed = draft && draft.version !== query.data?.version
  function toggle({ id }: Item) {
    if (!query.data) return
    save.reset()
    const ids = selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id]
    setDraft({ ids, version: draft?.version ?? query.data.version })
  }
  return <section className="settings-card">
    <div className="settings-card-heading">
      <div><h3>{t.discovery}</h3><p>{projectId ? t.projectDiscovery : t.globalDiscovery}</p></div>
      <RefreshSkills query={query} disabled={save.isPending} />
    </div>
    <div className="settings-fields">
      <Choice label={t.discoveryScope} value={projectId} disabled={save.isPending} onChange={id => {
        if (draft && !window.confirm(t.discard)) return
        setDraft(undefined)
        save.reset()
        setScope(id)
      }} options={[[ '', t.globalSkills ], ...projects.map(item => [item.id, item.name] as [string, string])]} />
      <ErrorBox error={query.error ?? save.error} />
      {query.data?.partial && <small className="skill-warning">{t.partialDiscovery}</small>}
      {query.data && <SkillList key={projectId} items={items} selected={selected}
        onToggle={projectId ? undefined : toggle} disabled={save.isPending} empty={t.noDiscovered} />}
      {changed && <small className="skill-warning">{t.selectionChanged}</small>}
      {!projectId && !!query.data && <div className="settings-secondary-actions">
        <Button disabled={!draft || changed || save.isPending || query.isFetching}
          onClick={() => draft && save.mutate(draft)}>{t.saveSelection}</Button>
        {draft && <Button color="gray" variant="soft" disabled={save.isPending} onClick={() => {
          setDraft(undefined)
          save.reset()
          void query.refetch()
        }}>{t.cancel}</Button>}
        <small role="status">{save.isSuccess ? t.saved : t.loadedCount(selected.length)}</small>
      </div>}
    </div>
  </section>
}

export function SkillAssignments({ managed, projectId, selected, onChange, delegated, onDelegate }: {
  managed: Skill[]
  projectId?: string | null
  selected: string[]
  onChange: (ids: string[]) => void
  delegated?: string[]
  onDelegate?: (id: string) => void
}) {
  const query = useDiscovery(projectId ?? '')
  const items: Item[] = [...managed]
  for (const skill of query.data?.skills ?? []) {
    if (skill.loaded && skill.available) items.push(skill)
    else if (selected.includes(skill.id)) items.push({ ...skill, available: false })
  }
  if (query.data) {
    const known = new Set(items.map(skill => skill.id))
    for (const id of selected) if (!known.has(id)) items.push({ id, name: id, path: '' })
  }
  function toggle(skill: Item) {
    if (selected.includes(skill.id)) {
      onChange(selected.filter(id => id !== skill.id))
      return
    }
    const conflict = items.find(item => item.name === skill.name && selected.includes(item.id))
    if (conflict && !window.confirm(t.replaceSource(skill.name, conflict.path, skill.path))) return
    onChange([...selected.filter(id => id !== conflict?.id), skill.id])
  }
  return <div className="skill-assignments">
    <div className="resource-row">
      <small>{t.skillsHelp}</small>
      <RefreshSkills query={query} />
    </div>
    <ErrorBox error={query.error} />
    {query.data?.partial && <small className="skill-warning">{t.partialDiscovery}</small>}
    <SkillList items={items} selected={selected} onToggle={toggle} delegated={delegated}
      onDelegate={onDelegate} empty={query.isPending ? copy.loading : t.noAssignable} />
  </div>
}
