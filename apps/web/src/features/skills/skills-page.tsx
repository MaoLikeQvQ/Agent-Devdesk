import type { ExternalSkill, Project, Skill, SkillDiscovery, SkillDirectory, SkillFile } from '@agent-devdesk/contracts'
import { Button, IconButton, Select, TextArea, TextField, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Blocks,
  BookOpen,
  Boxes,
  Check,
  Code2,
  Compass,
  Cpu,
  Download,
  FolderClosed,
  FolderPlus,
  Globe,
  Layers,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { json, send } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { Empty, ErrorBox, Field, LoadingLabel, Modal } from '../../shared/ui/ui'
import { resources as t } from '../resources/zh-CN'
import { PathInput } from '../task-setup/forms'

const skillsBase = '/api/resources/skills'
const bundledUrl = skillsBase + '/bundled'
const discoveredUrl = skillsBase + '/discovered'

type SkillTab = 'installed' | 'bundled' | 'discovered'
type BundledItem = { name: string; description: string }

const iconPool = [Boxes, Sparkles, Code2, Terminal, Layers, Compass, Blocks, Cpu, BookOpen, Wrench] as const
const tonePool = ['tone-slate', 'tone-blue', 'tone-emerald', 'tone-amber', 'tone-violet', 'tone-rose'] as const

function hashName(name: string) {
  let value = 0
  for (let i = 0; i < name.length; i++) value = (value * 31 + name.charCodeAt(i)) >>> 0
  return value
}

function SkillBadgeIcon({ name, variant }: { name: string; variant?: 'installed' | 'bundled' | 'discovered' }) {
  const hash = hashName(name)
  const Icon = iconPool[hash % iconPool.length]
  const tone = variant === 'bundled'
    ? tonePool[(hash + 1) % tonePool.length]
    : variant === 'discovered'
      ? tonePool[(hash + 2) % tonePool.length]
      : tonePool[hash % tonePool.length]
  return <span className={'skill-card-icon ' + tone} aria-hidden="true"><Icon size={20} /></span>
}

function shortPath(path: string) {
  const parts = path.split(/[/\\]/).filter(Boolean)
  return parts.length <= 2 ? path : '…/' + parts.slice(-2).join('/')
}

export function SkillsPage({ skills, projects }: { skills: Skill[]; projects: Project[] }) {
  const client = useQueryClient()
  const [tab, setTab] = useState<SkillTab>('installed')
  const [search, setSearch] = useState('')
  const [scope, setScope] = useState('')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [createOpen, setCreateOpen] = useState(false)
  const [editingSkill, setEditingSkill] = useState<Skill>()
  const [draft, setDraft] = useState<{ ids: string[]; version: string }>()

  const projectId = projects.some(project => project.id === scope) ? scope : ''
  const needle = search.trim().toLocaleLowerCase()
  const existingNames = useMemo(() => new Set(skills.map(skill => skill.name)), [skills])

  const bundledQuery = useQuery({
    queryKey: ['bundled-skills'],
    queryFn: () => json<BundledItem[]>(bundledUrl),
  })
  const discoveryQuery = useQuery({
    queryKey: ['skill-discovery', projectId],
    queryFn: ({ signal }) => json<SkillDiscovery>(discoveredUrl + (projectId ? '?projectId=' + encodeURIComponent(projectId) : ''), { signal }),
    staleTime: 60_000,
  })

  const importBundled = useMutation({
    mutationFn: (body: { name: string } | { all: true }) => send<Skill[]>(bundledUrl, body),
    onSettled: () => client.invalidateQueries({ queryKey: ['snapshot'] }),
  })
  const saveDiscovery = useMutation({
    mutationFn: (body: { ids: string[]; version: string }) => send<SkillDiscovery>(discoveredUrl, body),
    onSuccess: async result => {
      client.setQueryData(['skill-discovery', ''], result)
      setDraft(undefined)
      await client.invalidateQueries({ queryKey: ['skill-discovery'] })
    },
  })

  const bundledItems = bundledQuery.data ?? []
  const discoveredAll = useMemo(
    () => (discoveryQuery.data?.skills ?? []).filter(skill => (skill.available || skill.loaded) && skill.scope === (projectId ? 'project' : 'global')),
    [discoveryQuery.data, projectId],
  )
  const selectedIds = draft?.ids ?? discoveredAll.filter(skill => skill.loaded).map(skill => skill.id)
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const discoveryChanged = !!draft && draft.version !== discoveryQuery.data?.version

  const filteredInstalled = useMemo(() => {
    if (!needle) return skills
    return skills.filter(skill => [skill.name, skill.path].some(v => v.toLocaleLowerCase().includes(needle)))
  }, [skills, needle])

  const filteredBundled = useMemo(() => {
    if (!needle) return bundledItems
    return bundledItems.filter(item => [item.name, item.description].some(v => v.toLocaleLowerCase().includes(needle)))
  }, [bundledItems, needle])

  const filteredDiscovered = useMemo(() => {
    return discoveredAll.filter(skill => {
      if (sourceFilter !== 'all' && !skill.sources.includes(sourceFilter as ExternalSkill['sources'][number])) return false
      if (!needle) return true
      return [skill.name, skill.description, skill.path].some(v => v.toLocaleLowerCase().includes(needle))
    })
  }, [discoveredAll, needle, sourceFilter])

  function toggleDiscovered(skill: ExternalSkill) {
    if (!discoveryQuery.data || projectId) return
    saveDiscovery.reset()
    const ids = selectedIds.includes(skill.id)
      ? selectedIds.filter(id => id !== skill.id)
      : [...selectedIds, skill.id]
    setDraft({ ids, version: draft?.version ?? discoveryQuery.data.version })
  }

  function refreshCurrent() {
    if (tab === 'bundled') void bundledQuery.refetch()
    else if (tab === 'discovered') void discoveryQuery.refetch()
    else void client.invalidateQueries({ queryKey: ['snapshot'] })
  }

  const isRefreshing = (tab === 'bundled' && bundledQuery.isFetching) || (tab === 'discovered' && discoveryQuery.isFetching)
  const unimportedBundled = bundledItems.filter(item => !existingNames.has(item.name)).length

  return <div className="skills-page">
    <div className="skills-toolbar">
      <div className="skills-tabs" role="tablist" aria-label={copy.skills}>
        <button type="button" role="tab" aria-selected={tab === 'installed'} className="skills-tab-btn" onClick={() => setTab('installed')}>
          <span>{t.managedSkill}</span>
          <span className="skills-tab-count count">{skills.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'bundled'} className="skills-tab-btn" onClick={() => setTab('bundled')}>
          <span>{t.bundled}</span>
          {bundledItems.length > 0 && <span className="skills-tab-count count">{bundledItems.length}</span>}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'discovered'} className="skills-tab-btn" onClick={() => setTab('discovered')}>
          <span>{t.discovery}</span>
          {discoveredAll.length > 0 && <span className="skills-tab-count count">{discoveredAll.length}</span>}
        </button>
      </div>

      <div className="skills-controls">
        <TextField.Root
          type="search"
          size="2"
          radius="full"
          className="skills-search"
          aria-label={t.searchSkills}
          placeholder={t.searchSkills}
          value={search}
          onChange={event => setSearch(event.target.value)}
        >
          <TextField.Slot><Search size={14} aria-hidden="true" /></TextField.Slot>
        </TextField.Root>

        {tab === 'discovered' && <>
          <Select.Root
            value={projectId || '__global__'}
            disabled={saveDiscovery.isPending}
            onValueChange={value => {
              const next = value === '__global__' ? '' : value
              if (draft && !window.confirm(t.discard)) return
              setDraft(undefined)
              saveDiscovery.reset()
              setScope(next)
            }}
            size="2"
          >
            <Select.Trigger aria-label={t.discoveryScope} className="skills-filter-select" />
            <Select.Content position="popper">
              <Select.Item value="__global__">{t.globalSkills}</Select.Item>
              {projects.map(item => <Select.Item key={item.id} value={item.id}>{item.name}</Select.Item>)}
            </Select.Content>
          </Select.Root>

          <Select.Root value={sourceFilter} onValueChange={setSourceFilter} size="2">
            <Select.Trigger aria-label={t.scope} className="skills-filter-select" />
            <Select.Content position="popper">
              <Select.Item value="all">{copy.allStatuses.replace('状态', '来源')}</Select.Item>
              {Object.entries(t.skillSources).map(([id, label]) => <Select.Item key={id} value={id}>{label}</Select.Item>)}
            </Select.Content>
          </Select.Root>
        </>}

        {tab === 'bundled' && unimportedBundled > 0 && <Button
          type="button"
          size="2"
          variant="surface"
          color="gray"
          className="skills-secondary-btn"
          disabled={importBundled.isPending}
          onClick={() => importBundled.mutate({ all: true })}
        >
          <Download size={14} aria-hidden="true" />{t.importAll}
        </Button>}

        <Tooltip content={t.refreshSkills}>
          <IconButton
            type="button"
            variant="surface"
            color="gray"
            size="2"
            className="skills-refresh-btn"
            aria-label={t.refreshSkills}
            disabled={isRefreshing}
            onClick={refreshCurrent}
          >
            <RefreshCw size={14} className={isRefreshing ? 'spinner' : undefined} />
          </IconButton>
        </Tooltip>

        <Button type="button" size="2" variant="solid" className="dashboard-primary skills-create-btn" onClick={() => setCreateOpen(true)}>
          <Plus size={15} aria-hidden="true" />{copy.importSkill}
        </Button>
      </div>
    </div>

    {/* 顶部提示与外部发现保存条 */}
    {tab === 'discovered' && !projectId && draft && <div className="skills-save-bar" role="status">
      <span>{discoveryChanged ? t.selectionChanged : t.loadedCount(selectedIds.length)}</span>
      <div className="skills-save-actions">
        <Button type="button" size="1" variant="ghost" color="gray" disabled={saveDiscovery.isPending} onClick={() => {
          setDraft(undefined)
          saveDiscovery.reset()
          void discoveryQuery.refetch()
        }}>{t.cancel}</Button>
        <Button type="button" size="1" variant="solid" className="dashboard-primary" disabled={discoveryChanged || saveDiscovery.isPending || discoveryQuery.isFetching}
          onClick={() => saveDiscovery.mutate(draft)}>{t.saveSelection}</Button>
      </div>
    </div>}

    {tab === 'bundled' && importBundled.isSuccess && <p className="skills-notice" role="status">{t.importedCount(importBundled.data.length)}</p>}
    {tab === 'discovered' && discoveryQuery.data?.partial && <p className="skills-warning">{t.partialDiscovery}</p>}
    {tab === 'bundled' && <ErrorBox error={bundledQuery.error ?? importBundled.error} />}
    {tab === 'discovered' && <ErrorBox error={discoveryQuery.error ?? saveDiscovery.error} />}

    {/* Tab 1: 已安装（本地托管技能） */}
    {tab === 'installed' && (filteredInstalled.length ? <div className="skills-grid">
      {filteredInstalled.map(skill => <article className="skill-market-card" key={skill.id}>
        <div className="skill-card-top">
          <SkillBadgeIcon name={skill.name} variant="installed" />
          <div className="skill-card-info">
            <h3 title={skill.name}>{skill.name}</h3>
            <p title={skill.path}>{skill.path}</p>
          </div>
          <Button type="button" size="1" variant="outline" color="gray" className="skill-card-action" onClick={() => setEditingSkill(skill)}>
            <Pencil size={12} aria-hidden="true" />{t.edit}
          </Button>
        </div>
        <footer className="skill-card-meta">
          <span><Package size={12} aria-hidden="true" />{t.managedSkill}</span>
          <code title={skill.path}>{shortPath(skill.path)}</code>
        </footer>
      </article>)}
    </div> : <div className="skills-empty-box">
      <Empty icon={<Package size={22} />} title={needle ? t.noMatches : copy.noSkills}>
        <p className="muted">{t.skillHelp}</p>
        {!needle && <div className="skills-empty-actions">
          <Button type="button" size="2" variant="solid" className="dashboard-primary" onClick={() => setCreateOpen(true)}>
            <FolderPlus size={15} />{copy.importSkill}
          </Button>
          <Button type="button" size="2" variant="soft" color="gray" onClick={() => setTab('bundled')}>{t.bundled}</Button>
        </div>}
      </Empty>
    </div>)}

    {/* Tab 2: 内置技能库 */}
    {tab === 'bundled' && (filteredBundled.length ? <div className="skills-grid">
      {filteredBundled.map(item => {
        const imported = existingNames.has(item.name)
        const pendingThis = importBundled.isPending && 'name' in (importBundled.variables ?? {}) && (importBundled.variables as { name?: string }).name === item.name
        return <article className="skill-market-card" key={item.name}>
          <div className="skill-card-top">
            <SkillBadgeIcon name={item.name} variant="bundled" />
            <div className="skill-card-info">
              <h3 title={item.name}>{item.name}</h3>
              <p title={item.description}>{item.description}</p>
            </div>
            <Button
              type="button"
              size="1"
              variant={imported ? 'solid' : 'outline'}
              color="gray"
              className={'skill-card-action' + (imported ? ' is-installed' : '')}
              disabled={imported || importBundled.isPending}
              onClick={() => importBundled.mutate({ name: item.name })}
            >
              {imported ? <><Check size={12} aria-hidden="true" />{t.enabled}</> : <LoadingLabel pending={pendingThis}>{copy.importSkill}</LoadingLabel>}
            </Button>
          </div>
          <footer className="skill-card-meta">
            <span><Sparkles size={12} aria-hidden="true" />{t.bundled}</span>
            {imported && <span className="skill-meta-tag">{t.imported}</span>}
          </footer>
        </article>
      })}
    </div> : <div className="skills-empty-box">
      <Empty icon={<Sparkles size={22} />} title={bundledQuery.isPending ? copy.loading : t.noMatches}>
        <p className="muted">{t.bundledHelp}</p>
      </Empty>
    </div>)}

    {/* Tab 3: 外部发现技能 */}
    {tab === 'discovered' && (filteredDiscovered.length ? <div className="skills-grid">
      {filteredDiscovered.map(skill => {
        const active = selectedSet.has(skill.id)
        const missing = !skill.path || !skill.available
        const sourceText = skill.sources.map(id => t.skillSources[id]).join(' · ')
        return <article className="skill-market-card" key={skill.id} data-active={active || undefined}>
          <div className="skill-card-top">
            <SkillBadgeIcon name={skill.name} variant="discovered" />
            <div className="skill-card-info">
              <h3 title={skill.name}>{skill.name}</h3>
              <p title={skill.description || skill.path}>{skill.description || skill.path}</p>
            </div>
            {!projectId ? <Button
              type="button"
              size="1"
              variant={active ? 'solid' : 'outline'}
              color="gray"
              className={'skill-card-action' + (active ? ' is-active' : '')}
              disabled={saveDiscovery.isPending || (missing && !active)}
              onClick={() => toggleDiscovered(skill)}
            >
              {active ? t.enabled : t.disabled}
            </Button> : <span className="skill-project-badge">{t.project}</span>}
          </div>
          <footer className="skill-card-meta">
            <span>{skill.scope === 'project' ? <FolderClosed size={12} aria-hidden="true" /> : <Globe size={12} aria-hidden="true" />}{t[skill.scope]}</span>
            {sourceText && <span>{sourceText}</span>}
            {missing ? <span className="skill-warning">{t.skillMissing}</span> : <code title={skill.path}>{shortPath(skill.path)}</code>}
          </footer>
        </article>
      })}
    </div> : <div className="skills-empty-box">
      <Empty icon={<Compass size={22} />} title={discoveryQuery.isPending ? copy.loading : needle ? t.noMatches : t.noDiscovered}>
        <p className="muted">{projectId ? t.projectDiscovery : t.globalDiscovery}</p>
      </Empty>
    </div>)}

    {createOpen && <ImportOrCreateSkillModal onClose={() => setCreateOpen(false)} />}
    {editingSkill && <SkillEditorModal skill={editingSkill} onClose={() => setEditingSkill(undefined)} />}
  </div>
}

function ImportOrCreateSkillModal({ onClose }: { onClose: () => void }) {
  const client = useQueryClient()
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const mutation = useMutation({
    mutationFn: (body: { name: string } | { path: string }) => send<Skill>(skillsBase, body),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['snapshot'] })
      onClose()
    },
  })
  return <Modal title={copy.importSkill} onClose={() => { if (!mutation.isPending) onClose() }}>
    <div className="form-stack">
      <p className="muted">{t.skillHelp}</p>
      <div className="skill-import">
        <Field label={copy.skillPath}><PathInput path={path} change={setPath} /></Field>
        <Button type="button" className="dashboard-primary" disabled={!path.trim() || mutation.isPending} onClick={() => mutation.mutate({ path: path.trim() })}>
          <FolderPlus size={15} /><LoadingLabel pending={mutation.isPending}>{copy.importSkill}</LoadingLabel>
        </Button>
      </div>
      <div className="skill-modal-divider" />
      <div className="skill-import">
        <Field label={t.name}><TextField.Root value={name} maxLength={64} placeholder="code-review" onChange={e => setName(e.target.value)} /></Field>
        <Button type="button" variant="soft" color="gray" disabled={!name.trim() || mutation.isPending} onClick={() => mutation.mutate({ name: name.trim() })}>
          {t.newSkill}
        </Button>
      </div>
      <ErrorBox error={mutation.error} />
    </div>
  </Modal>
}

function SkillEditorModal({ skill, onClose }: { skill: Skill; onClose: () => void }) {
  const client = useQueryClient()
  const [file, setFile] = useState('')
  const [draft, setDraft] = useState<SkillFile>()
  const [newPath, setNewPath] = useState('')
  const url = skillsBase + '/' + encodeURIComponent(skill.id)
  const directory = useQuery({
    queryKey: ['skill', skill.id, skill.path],
    queryFn: () => json<SkillDirectory>(url),
  })
  const current = useQuery({
    queryKey: ['skill', skill.id, skill.path, file],
    queryFn: () => json<SkillFile>(url + '?file=' + encodeURIComponent(file)),
    enabled: !!file,
  })
  const selected = draft ?? current.data
  const save = useMutation({
    mutationFn: (action: 'create' | 'edit' | 'remove' | 'forget') => send(url, {
      action,
      file: action === 'create' ? newPath.trim() : file || undefined,
      version: selected?.version ?? directory.data?.version,
      content: action === 'create' ? '' : action === 'edit' ? draft?.content : undefined,
    }),
    onSuccess: async (_, action) => {
      await client.invalidateQueries({ queryKey: ['snapshot'] })
      if (action === 'forget') {
        onClose()
        return
      }
      if (action === 'create') {
        setFile(newPath.trim())
        setNewPath('')
      }
      if (action === 'remove') setFile('')
      setDraft(undefined)
    },
  })
  return <Modal title={skill.name} onClose={() => { if (!save.isPending) onClose() }}>
    <fieldset className="form-stack resource-fieldset skill-editor-modal" disabled={save.isPending}>
      <code className="muted">{skill.path}</code>
      <ErrorBox error={directory.error ?? current.error ?? save.error} />
      {directory.data && <>
        <Select.Root value={file} onValueChange={next => {
          if (draft && !window.confirm(t.discard)) return
          setFile(next)
          setDraft(undefined)
          save.reset()
        }}>
          <Select.Trigger aria-label={t.choose} placeholder={t.choose} title={file} />
          <Select.Content position="popper" className="resource-file-options">
            {directory.data.files.map(item => <Select.Item key={item} value={item}>{item}</Select.Item>)}
          </Select.Content>
        </Select.Root>
        {selected && <>
          {selected.content === null ? <small className="muted">{t.binary}</small> :
            <TextArea className="resource-editor" aria-label={file} rows={12} value={selected.content}
              onChange={e => setDraft({ ...selected, content: e.target.value })} />}
          <div className="settings-secondary-actions">
            <Button type="button" className="dashboard-primary" disabled={!draft} onClick={() => save.mutate('edit')}>{t.save}</Button>
            {file !== 'SKILL.md' && <Button type="button" color="red" variant="soft" onClick={() => window.confirm(t.confirm) && save.mutate('remove')}>
              <Trash2 size={14} />{t.remove}
            </Button>}
            {save.isSuccess && !draft && <small className="success-text">{t.saved}</small>}
          </div>
        </>}
        <div className="skill-import">
          <Field label={t.file}><TextField.Root value={newPath} placeholder="references/guide.md" onChange={e => setNewPath(e.target.value)} /></Field>
          <Button type="button" variant="soft" color="gray" disabled={!newPath.trim() || !!draft} onClick={() => save.mutate('create')}>{t.newFile}</Button>
        </div>
        <div className="skill-editor-danger">
          <Button type="button" color="red" variant="soft" disabled={!!draft} onClick={() => window.confirm(t.forgetConfirm) && save.mutate('forget')}>
            <Trash2 size={14} />{t.forget}
          </Button>
        </div>
      </>}
    </fieldset>
  </Modal>
}
