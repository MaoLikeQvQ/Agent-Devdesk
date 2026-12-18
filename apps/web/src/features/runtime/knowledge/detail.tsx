import type { KnowledgeHit, KnowledgeMutation } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, TextArea, TextField } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { copy, date } from '../../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading, LoadingLabel, Modal } from '../../../shared/ui/ui'
import { t as labels } from '../settings/zh-CN'
import { libraryKey, Roles, useUpdate, type ProjectView } from './common'
import { t } from './zh-CN'

type CreateKind = Extract<KnowledgeMutation, { action: 'create' }>['kind']
const manualKinds: CreateKind[] = ['qa', 'fact', 'decision', 'preference', 'procedure']

function Edit({ entry, pending, save, cancel }: {
  entry?: KnowledgeHit
  pending: boolean
  save: (change: KnowledgeMutation) => void
  cancel: () => void
}) {
  const [kind, setKind] = useState<CreateKind>('qa')
  const [title, setTitle] = useState(entry?.title ?? '')
  const [content, setContent] = useState(entry?.content ?? '')
  const [topic, setTopic] = useState(entry?.topic ?? '')
  const [module, setModule] = useState(entry?.module ?? '')
  const [applicableVersion, setApplicableVersion] = useState(entry?.applicableVersion ?? '')
  const [tags, setTags] = useState(entry?.tags.join(', ') ?? '')
  const [roles, setRoles] = useState(entry?.roles ?? [])
  const cleanTags = [...new Set(tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))]
  const invalid = cleanTags.length > 30 || cleanTags.some(tag => tag.length > 100)
  const ready = !pending && !invalid && !!title.trim() && !!content.trim()
  const qa = (entry?.kind ?? kind) === 'qa'
  return <form onSubmit={event => {
    event.preventDefault()
    if (!ready) return
    const fields = { title, content, topic, tags: cleanTags, roles, module: module.trim(), applicableVersion: applicableVersion.trim() }
    save(entry ? { ...fields, action: 'edit', id: entry.id, expectedVersion: entry.version }
      : { ...fields, action: 'create', kind })
  }}>
    <fieldset className="kb-fields" disabled={pending}>
      {!entry && <Field label={t.kind}>
        <Choice label={t.kind} value={kind} options={manualKinds.map(id => [id, t.kinds[id]])}
          onChange={value => setKind(value as CreateKind)} />
      </Field>}
      <Field label={qa ? t.question : t.title}>
        <TextField.Root autoFocus value={title} required maxLength={500} onChange={e => setTitle(e.target.value)} />
      </Field>
      <Field label={qa ? t.answer : t.content}>
        <TextArea rows={6} value={content} required maxLength={50000} onChange={e => setContent(e.target.value)} />
      </Field>
      <Field label={t.topic}><TextField.Root maxLength={500} value={topic} onChange={e => setTopic(e.target.value)} /></Field>
      <div className="kb-row">
        <Field label={t.module}><TextField.Root maxLength={120} value={module} onChange={e => setModule(e.target.value)} /></Field>
        <Field label={t.applicableVersion}>
          <TextField.Root maxLength={120} value={applicableVersion} onChange={e => setApplicableVersion(e.target.value)} />
        </Field>
      </div>
      <Field label={t.tags}><TextField.Root value={tags} onChange={e => setTags(e.target.value)} /></Field>
      {invalid && <ErrorBox error={t.errorTags} />}
      <Roles roles={roles} change={setRoles} />
      <div className="dialog-actions">
        <Button type="button" variant="soft" onClick={cancel}>{copy.cancel}</Button>
        <Button type="submit" disabled={!ready}><LoadingLabel pending={pending}>{copy.save}</LoadingLabel></Button>
      </div>
    </fieldset>
  </form>
}

export function Description({ item }: { item: KnowledgeHit }) {
  const { source, kind, status, outcome, version } = item
  return <small>
    {t.kinds[kind]} · {source.label || t.sources[source.kind]} · {t.version} {version}
    {item.module && ' · ' + t.module + ' ' + item.module}
    {item.applicableVersion && ' · ' + t.applicableVersion + ' ' + item.applicableVersion}
    {outcome && ' · ' + t.outcomes[outcome]}
    {status !== 'active' && <span className="kb-warning"> · {t.statuses[status]}</span>}
  </small>
}

type Selection = Pick<KnowledgeHit, 'id' | 'version'>
export function Detail({ selected, project, revision, learning, go, snapshot, close, open, similar }: ProjectView & {
  selected: Selection | 'new'
  revision: string
  learning: boolean
  close: () => void
  open: (item: Selection) => void
  similar: (topic: string) => void
}) {
  const [edit, setEdit] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const detail = useQuery({
    queryKey: [...libraryKey(project), 'detail', selected],
    queryFn: ({ signal }) => selected !== 'new' ? project.knowledge.detail(selected, signal) : null,
    enabled: selected !== 'new', retry: false, gcTime: 0,
  })
  // Keep unsaved edits when a different entry changes in a background learning job.
  const previous = useRef(revision)
  const { refetch } = detail
  useEffect(() => {
    if (previous.current !== revision && selected !== 'new') void refetch()
    previous.current = revision
  }, [revision, selected, refetch])
  const action = useUpdate(project, project.knowledge.manage, close)
  const item = detail.error ? undefined : detail.data?.entry
  const source = item?.source
  const manual = selected === 'new'
  const mutable = source && !['document', 'memory', 'summary'].includes(source.kind)
  const task = snapshot.tasks.find(i => i.id === source?.taskId)
  const session = snapshot.sessions.find(i => i.id === source?.sessionId && !i.archived)
  function change(name: 'restore' | 'disable' | 'forget' | 'summarize') {
    if (item && !action.isPending) action.mutate({ action: name, id: item.id, expectedVersion: item.version })
  }
  return <Modal className="kb-detail" title={manual ? t.add : edit ? t.edit : t.detail}
    onClose={() => { if (!action.isPending) close() }}>
    <div className="form-stack">
      {!manual && detail.isPending && <Loading />}
      <ErrorBox error={detail.error} retry={() => void detail.refetch()} />
      {manual || (edit && item) ? <Edit entry={item} pending={action.isPending} save={v => action.mutate(v)}
        cancel={() => { action.reset(); if (manual) close(); else setEdit(false) }} /> :
        item && source && <>
          <div>
            <h3>{item.title}</h3>
            <Description item={item} />
            <small>{date(item.updatedAt)} · {item.roles.map(role => labels.roles[role]).join('、') || t.private}</small>
            {!!item.tags.length && <small>{item.tags.join(' · ')}</small>}
          </div>
          <div className="kb-content">{item.content}</div>
          <div>
            <small>{t.source} · {t.sources[source.kind]} · {source.label} · {source.version}</small>
            {source.excerpt && <blockquote>{source.excerpt}</blockquote>}
          </div>
          <div className="kb-row">
            {session && source.kind === 'message' && <Button size="1" variant="soft"
              onClick={() => go({ page: 'chat', id: session.id, messageId: source.id })}>{t.openChat}</Button>}
            {task && <Button size="1" variant="soft" onClick={() => go({ page: 'task', id: task.id })}>{t.openTask}</Button>}
            {item.topic && <Button size="1" variant="soft" onClick={() => similar(item.topic)}>{t.similar} · {item.topic}</Button>}
          </div>
          {!!detail.data?.evidence.length && <details>
            <summary>{t.evidence} · {detail.data.evidence.length}</summary>
            {detail.data.evidence.map((hit, i) => <Button key={hit.id} variant="soft" onClick={() => open(hit)}>[{i + 1}] {hit.title}</Button>)}
          </details>}
          {!!detail.data?.applications?.length && <details>
            <summary>{t.applied} · {detail.data.applications.length}</summary>
            {detail.data.applications.map(({ taskId, goalRevision, appliedAt, check }, i) => <div key={i}>
              <strong>{taskId} · {t.goal} {goalRevision}</strong>
              <small>{date(appliedAt)} · {check ? [check.id, check.codeSha, t.exitCode + check.exitCode].join(' · ') : t.noCheck}</small>
            </div>)}
          </details>}
          {!!detail.data?.history.length && <details>
            <summary>{t.earlier} · {detail.data.history.length}</summary>
            {detail.data.history.map(hit => <div key={hit.version}>
              <strong>{hit.title}</strong>
              <Description item={hit} />
              <small>{date(hit.updatedAt)} · {hit.roles.map(role => labels.roles[role]).join('、') || t.private}</small>
              <div className="kb-content">{hit.content}</div>
            </div>)}
          </details>}
          {source.kind === 'memory' && <small>{t.legacy}</small>}
          {mutable && <fieldset className="kb-fields" disabled={action.isPending}>
            {confirm ? <>
              <p>{t.forgetHint}</p>
              <div className="dialog-actions">
                <Button variant="soft" onClick={() => setConfirm(false)}>{copy.cancel}</Button>
                <Button color="red" onClick={() => change('forget')}>{t.confirmForget}</Button>
              </div>
            </> : <div className="kb-row">
              <Button onClick={() => setEdit(true)}>{t.edit}</Button>
              {item.status === 'disabled' ?
                <Button variant="soft" onClick={() => change('restore')}>{t.restore}</Button> :
                <Button variant="soft" onClick={() => change('disable')}>{t.disable}</Button>}
              {learning && item.kind === 'case' && item.topic && item.status === 'active' &&
                <Button variant="soft" onClick={() => change('summarize')}>{t.summary}</Button>}
              <Button variant="soft" color="red" onClick={() => setConfirm(true)}>{t.forget}</Button>
            </div>}
          </fieldset>}
        </>}
      <ErrorBox error={action.error} />
    </div>
  </Modal>
}
