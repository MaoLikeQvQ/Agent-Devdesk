import type { Role } from '@agent-devdesk/contracts/engine/contracts.js'
import type { MemoryEntry } from '@agent-devdesk/contracts/engine/memory.js'
import { Button, TextArea, TextField } from '@radix-ui/themes'
import { useEffect, useState } from 'react'
import { Choice, Field } from '../../../shared/ui/ui'
import { t as labels } from '../knowledge/zh-CN'
import { Actions, Read, type Props } from './common'
import { t } from './zh-CN'

// Search limits apply per role and per store. Keep both scopes visible when
// either the global or the project store is already full.
const scopes = (['project', 'global'] as const).flatMap(scope =>
  (['main', 'taskLead', 'worker'] as const).map(role => ({ scope, role })))

export function Memory(props: Props) {
  const { project } = props
  const [id, setId] = useState('')
  const [value, search] = useState('')
  const [q, setQuery] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setQuery(value.trim()), 180)
    return () => clearTimeout(timer)
  }, [value])
  async function list(signal: AbortSignal) {
    const results = await Promise.all(scopes.map(scope => project.memory.search({ ...scope, q }, signal)))
    return results.flat().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  return <section>
    <Field label={t.search}><TextField.Root value={value} maxLength={500} onChange={e => { search(e.target.value); setId('') }} /></Field>
    <Read project={project} name={['memory', q]} load={list}>{items =>
      <Field label={labels.allMemories}><Choice label={labels.allMemories} value={id} onChange={setId}
        options={[[ '', t.addMemory ], ...items.map((m): [string, string] => [m.id, t.scopes[m.scope] + ' · ' + m.title])]} /></Field>
    }</Read>
    {id ? <Read key={id} project={project} name={['entry', id]} load={signal => project.memory.get(id, signal)}>{entry =>
      <Edit {...props} entry={entry} key={entry.version} select={setId} />
    }</Read> : <Edit {...props} select={value => { search(''); setQuery(''); setId(value) }} />}
  </section>
}

function Edit({ project, refresh, entry, select }: Props & { entry?: MemoryEntry; select: (id: string) => void }) {
  const [title, setTitle] = useState(entry?.title ?? '')
  const [content, setContent] = useState(entry?.content ?? '')
  const [role, setRole] = useState<Role>(entry?.role ?? 'main')
  const [scope, setScope] = useState<MemoryEntry['scope']>(entry?.scope ?? 'project')
  const [confirm, setConfirm] = useState(false)
  const fields = { title, content, type: entry?.type ?? 'fact' } as const
  return <Actions refresh={refresh}>{run => <>
    {!entry && <Field label={t.scope}>
      <Choice label={t.scope} options={Object.entries(t.scopes)} value={scope} onChange={s => setScope(s as typeof scope)} />
    </Field>}
    {scope === 'global' && <small>{labels.globalHint}</small>}
    <Field label={t.title}><TextField.Root value={title} maxLength={500} onChange={e => setTitle(e.target.value)} /></Field>
    <Field label={t.content}><TextArea value={content} rows={6} maxLength={50000} onChange={e => setContent(e.target.value)} /></Field>
    {entry ? <small>{labels.permissions} · {labels.uses[role]}</small> : <details>
      <summary>{labels.permissions} · {labels.uses[role]}</summary>
      <Choice label={labels.permissions} value={role} options={Object.entries(labels.uses)}
        onChange={id => setRole(id as Role)} />
    </details>}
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
