import type { Skill, SkillDirectory, SkillFile, Snapshot } from '@agent-devdesk/contracts'
import { Button, Select, TextArea, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderPlus, Package } from 'lucide-react'
import { useState } from 'react'
import { json, send } from '../../shared/api/client'
import { copy } from '../../shared/i18n/zh-CN'
import { Empty, ErrorBox, Field, LoadingLabel } from '../../shared/ui/ui'
import { resources as t } from '../resources/zh-CN'
import { DiscoveredSkills } from '../resources/skill-discovery'
import { PathInput } from '../task-setup/forms'

const base = '/api/resources/skills'

export function SkillsSettings({ skills, projects }: Pick<Snapshot, 'skills' | 'projects'>) {
  const client = useQueryClient()
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const mutation = useMutation({
    mutationFn: (body: { name: string } | { path: string }) => send<Skill>(base, body),
    onSuccess: async (_, body) => {
      if ('path' in body) setPath('')
      else setName('')
      await client.invalidateQueries({ queryKey: ['snapshot'] })
    },
  })
  return <div className="resource-stack">
    <DiscoveredSkills projects={projects} />
    <BundledSkills skills={skills} />
    <section className="settings-card skill-settings">
      <div className="settings-fields">
        <small>{t.skillHelp}</small>
        <div className="skill-import">
          <Field label={copy.skillPath}><PathInput path={path} change={setPath} /></Field>
          <Button disabled={!path.trim() || mutation.isPending} onClick={() => mutation.mutate({ path: path.trim() })}>
            <FolderPlus size={16} /><LoadingLabel pending={mutation.isPending}>{copy.importSkill}</LoadingLabel>
          </Button>
        </div>
        <div className="skill-import">
          <Field label={t.name}><TextField.Root value={name} maxLength={64} onChange={e => setName(e.target.value)} /></Field>
          <Button variant="soft" disabled={!name.trim() || mutation.isPending} onClick={() => mutation.mutate({ name: name.trim() })}>{t.newSkill}</Button>
        </div>
        <ErrorBox error={mutation.error} />
      </div>
    </section>
    {skills.length ? skills.map(skill => <SkillEditor key={skill.id} skill={skill} />) :
      <Empty icon={<Package size={23} />} title={copy.noSkills} />}
  </div>
}

function BundledSkills({ skills }: { skills: Skill[] }) {
  const client = useQueryClient()
  const [name, setName] = useState('')
  const url = base + '/bundled'
  const catalog = useQuery({
    queryKey: ['bundled-skills'],
    queryFn: () => json<{ name: string; description: string }[]>(url),
  })
  const items = catalog.data ?? []
  const current = items.find(item => item.name === name) ?? items[0]
  const existing = new Set(skills.map(skill => skill.name))
  const add = useMutation({
    mutationFn: (body: { name: string } | { all: true }) => send<Skill[]>(url, body),
    onSettled: () => client.invalidateQueries({ queryKey: ['snapshot'] }),
  })
  return <section className="settings-card">
    <div className="settings-card-heading">
      <div><h3>{t.bundled}</h3><p>{t.bundledHelp}</p></div>
    </div>
    <div className="settings-fields">
      {catalog.isPending && <small>{copy.loading}</small>}
      <ErrorBox error={catalog.error ?? add.error} />
      {current && <>
        <Select.Root value={current.name} disabled={add.isPending} onValueChange={value => {
          setName(value)
          add.reset()
        }}>
          <Select.Trigger aria-label={t.selectBundled} />
          <Select.Content position="popper" className="resource-file-options">
            {items.map(item => <Select.Item key={item.name} value={item.name}>
              {item.name}{existing.has(item.name) && ' · ' + t.imported}
            </Select.Item>)}
          </Select.Content>
        </Select.Root>
        <small>{current.description}</small>
        <div className="settings-secondary-actions">
          <Button disabled={add.isPending || existing.has(current.name)} onClick={() => add.mutate({ name: current.name })}>
            {copy.importSkill}
          </Button>
          <Button variant="soft" disabled={add.isPending || items.every(item => existing.has(item.name))}
            onClick={() => add.mutate({ all: true })}>{t.importAll}</Button>
          {add.isSuccess && <small role="status">{t.importedCount(add.data.length)}</small>}
        </div>
      </>}
    </div>
  </section>
}

function SkillEditor({ skill }: { skill: Skill }) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [file, setFile] = useState('')
  const [draft, setDraft] = useState<SkillFile>()
  const [newPath, setNewPath] = useState('')
  const url = base + '/' + encodeURIComponent(skill.id)
  const directory = useQuery({
    queryKey: ['skill', skill.id, skill.path],
    queryFn: () => json<SkillDirectory>(url), enabled: open,
  })
  const current = useQuery({
    queryKey: ['skill', skill.id, skill.path, file],
    queryFn: () => json<SkillFile>(url + '?file=' + encodeURIComponent(file)), enabled: open && !!file,
  })
  const selected = draft ?? current.data
  const save = useMutation({
    mutationFn: (action: 'create' | 'edit' | 'remove' | 'forget') => send(url, {
      action, file: action === 'create' ? newPath.trim() : file || undefined,
      version: selected?.version ?? directory.data?.version,
      content: action === 'create' ? '' : action === 'edit' ? draft?.content : undefined,
    }),
    onSuccess: async (_, action) => {
      await client.invalidateQueries({ queryKey: ['snapshot'] })
      if (action === 'create') {
        setFile(newPath.trim())
        setNewPath('')
      }
      if (action === 'remove') setFile('')
      setDraft(undefined)
    },
  })
  return <section className="settings-card">
    <div className="settings-card-heading skill-heading">
      <div><h3 title={skill.path}>{skill.name}</h3>{open && <p>{skill.path}</p>}</div>
      <Button variant="soft" aria-expanded={open} onClick={() => setOpen(!open)}>{t.edit}</Button>
    </div>
    {open && <fieldset className="settings-fields resource-fieldset" disabled={save.isPending}>
      <ErrorBox error={directory.error ?? current.error ?? save.error} />
      {directory.data && <>
        <Select.Root value={file} onValueChange={path => {
          if (draft && !window.confirm(t.discard)) return
          setFile(path)
          setDraft(undefined)
          save.reset()
        }}>
          <Select.Trigger aria-label={t.choose} placeholder={t.choose} title={file} />
          <Select.Content position="popper" className="resource-file-options">
            {directory.data.files.map(path => <Select.Item key={path} value={path}>{path}</Select.Item>)}
          </Select.Content>
        </Select.Root>
        {selected && <>
          {selected.content === null ? <small>{t.binary}</small> :
            <TextArea className="resource-editor" aria-label={file} rows={14} value={selected.content}
              onChange={e => setDraft({ ...selected, content: e.target.value })} />}
          <div className="settings-secondary-actions">
            <Button disabled={!draft} onClick={() => save.mutate('edit')}>{t.save}</Button>
            {file !== 'SKILL.md' && <Button color="red" variant="soft" onClick={() => window.confirm(t.confirm) && save.mutate('remove')}>{t.remove}</Button>}
            {save.isSuccess && !draft && <small>{t.saved}</small>}
          </div>
        </>}
        <div className="skill-import">
          <Field label={t.file}><TextField.Root value={newPath} onChange={e => setNewPath(e.target.value)} /></Field>
          <Button variant="soft" disabled={!newPath.trim() || !!draft} onClick={() => save.mutate('create')}>{t.newFile}</Button>
        </div>
        <div><Button color="red" variant="soft" disabled={!!draft} onClick={() => window.confirm(t.forgetConfirm) && save.mutate('forget')}>{t.forget}</Button></div>
      </>}
    </fieldset>}
  </section>
}
