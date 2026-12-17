import type { Role } from '@agent-devdesk/contracts/engine/contracts.js'
import type { MemoryEntry } from '@agent-devdesk/contracts/engine/memory.js'
import { Button, TextArea, TextField } from '@radix-ui/themes'
import { useState } from 'react'
import { Choice, Field } from '../../../shared/ui/ui'
import { Actions, Read, RoleChoice, type Props } from './common'
import { t } from './zh-CN'

export function Memory(props: Props) {
  const [role, setRole] = useState<Role>('main')
  const [scope, setScope] = useState<MemoryEntry['scope']>('project')
  return <>
    <section><div className="runtime-row">
      <RoleChoice role={role} set={setRole} />
      <Choice label={t.scope} options={Object.entries(t.scopes)} value={scope} onChange={s => setScope(s as typeof scope)} />
    </div></section>
    <Entries key={role + scope} {...props} role={role} scope={scope} />
  </>
}

type EntryProps = Props & Pick<MemoryEntry, 'role' | 'scope'>

function Entries(props: EntryProps) {
  const { project, role, scope } = props
  const [id, setId] = useState('')
  const [q, search] = useState('')
  return <section>
    <Field label={t.search}><TextField.Root value={q} maxLength={500} onChange={e => { search(e.target.value); setId('') }} /></Field>
    <Read project={project} name={['memory', role, scope, q]} load={signal => project.memory.search({ role, scope, q }, signal)}>{list =>
      <Field label={t.memory}><Choice label={t.memory} value={id} onChange={setId}
        options={[[ '', t.addMemory ], ...list.map((m): [string, string] => [m.id, m.title])]} /></Field>
    }</Read>
    {id ? <Read key={id} project={project} name={['entry', id]} load={signal => project.memory.get(id, signal)}>{entry =>
      <Edit {...props} entry={entry} key={entry.version} select={setId} />
    }</Read> : <Edit {...props} select={value => { search(''); setId(value) }} />}
  </section>
}

function Edit({ project, refresh, role, scope, entry, select }: EntryProps & { entry?: MemoryEntry; select: (id: string) => void }) {
  const [title, setTitle] = useState(entry?.title ?? '')
  const [content, setContent] = useState(entry?.content ?? '')
  const [type, setType] = useState<MemoryEntry['type']>(entry?.type ?? 'fact')
  const [confirm, setConfirm] = useState(false)
  const fields = { title, content, type }
  return <Actions refresh={refresh}>{run => <>
    <Field label={t.type}><Choice label={t.type} options={Object.entries(t.types)} value={type} onChange={v => setType(v as typeof type)} /></Field>
    <Field label={t.title}><TextField.Root value={title} maxLength={500} onChange={e => setTitle(e.target.value)} /></Field>
    <Field label={t.content}><TextArea value={content} rows={6} maxLength={50000} onChange={e => setContent(e.target.value)} /></Field>
    <div className="runtime-row">
      <Button disabled={!title.trim()} onClick={() => run(async () => {
        if (entry) await project.memory.update(entry.id, { ...fields, expectedVersion: entry.version })
        else select((await project.memory.create({ role, scope, ...fields })).id)
      })}>{t.save}</Button>
      {entry && (confirm ? <>
        <span>{t.confirm}</span>
        <Button color="red" onClick={() => run(() => project.memory.delete(entry.id, entry.version), () => select(''))}>{t.delete}</Button>
        <Button variant="soft" onClick={() => setConfirm(false)}>{t.cancel}</Button>
      </> : <Button variant="ghost" color="red" onClick={() => setConfirm(true)}>{t.delete}</Button>)}
    </div>
  </>}</Actions>
}
