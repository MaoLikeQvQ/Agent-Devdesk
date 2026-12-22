import type { KnowledgeHit, KnowledgeMutation } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, TextArea, TextField } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { copy, date } from '../../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading, LoadingLabel, Modal } from '../../../shared/ui/ui'
import { t as labels } from '../settings/zh-CN'
import { libraryKey, Roles, useUpdate, type ProjectView } from './common'
import { canPublishExperience, isExpired, isTaskCheck, localTime, parseSchedule } from './lifecycle'
import { t } from './zh-CN'

type CreateKind = Extract<KnowledgeMutation, { action: 'create' }>['kind']
const manualKinds: CreateKind[] = ['qa', 'fact', 'decision', 'preference', 'procedure']

type FormActions = {
  pending: boolean
  save: (change: KnowledgeMutation) => void
  cancel: () => void
}

function Edit({ entry, check, pending, save, cancel, ungrouped }: FormActions & { entry?: KnowledgeHit; check?: KnowledgeHit; ungrouped?: boolean }) {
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
  const qa = !check && (entry?.kind ?? kind) === 'qa'
  return <form onSubmit={event => {
    event.preventDefault()
    if (!ready) return
    const fields = { title, content, topic, tags: cleanTags, roles, module: module.trim(), applicableVersion: applicableVersion.trim() }
    if (check) return save({ ...fields, action: 'publishExperience', id: check.id, expectedVersion: check.version })
    save(entry ? { ...fields, action: 'edit', id: entry.id, expectedVersion: entry.version }
      : { ...fields, action: 'create', kind })
  }}>
    <fieldset className="kb-fields" disabled={pending}>
      {check && <div>
        <strong>{check.title}</strong>
        <Description item={check} />
        <p>{t.publishHint}</p>
      </div>}
      {!entry && !check && <Field label={t.kind}>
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
      <Roles roles={roles} change={setRoles} ungrouped={ungrouped} />
      <div className="dialog-actions">
        <Button type="button" variant="soft" onClick={cancel}>{copy.cancel}</Button>
        <Button type="submit" disabled={!ready}><LoadingLabel pending={pending}>{check ? t.saveExperience : copy.save}</LoadingLabel></Button>
      </div>
    </fieldset>
  </form>
}

function Schedule({ item, pending, save, cancel }: FormActions & { item: KnowledgeHit }) {
  const [review, setReview] = useState(localTime(item.reviewAt))
  const [expiry, setExpiry] = useState(localTime(item.expiresAt))
  const dates = parseSchedule(review, expiry)
  const changed = review !== localTime(item.reviewAt) || expiry !== localTime(item.expiresAt)
  return <form onSubmit={event => {
    event.preventDefault()
    if (pending || !changed || !dates) return
    save({ action: 'schedule', id: item.id, expectedVersion: item.version, ...dates })
  }}>
    <fieldset className="kb-fields" disabled={pending}>
      <strong>{item.title}</strong>
      <p>{t.scheduleHint}</p>
      {item.status === 'pending' && <small>{t.pendingSchedule}</small>}
      <Field label={t.reviewAt}>
        <TextField.Root type="datetime-local" autoFocus value={review} onChange={e => setReview(e.target.value)} />
      </Field>
      <Field label={t.expiresAt}>
        <TextField.Root type="datetime-local" value={expiry} onChange={e => setExpiry(e.target.value)} />
      </Field>
      {!dates && <ErrorBox error={t.invalidSchedule} />}
      <div className="dialog-actions">
        <Button type="button" variant="soft" onClick={cancel}>{copy.cancel}</Button>
        <Button type="submit" disabled={!dates || !changed}><LoadingLabel pending={pending}>{copy.save}</LoadingLabel></Button>
      </div>
    </fieldset>
  </form>
}

export function Description({ item }: { item: KnowledgeHit }) {
  const { source, kind, status, outcome, version } = item
  return <small>
    {item.experience ? t.views.experience : t.kinds[kind]} · {source.label || t.sources[source.kind]} · {t.version} {version}
    {item.module && ' · ' + t.module + ' ' + item.module}
    {item.applicableVersion && ' · ' + t.applicableVersion + ' ' + item.applicableVersion}
    {outcome && ' · ' + t.outcomes[outcome]}
    {status !== 'active' && <span className="kb-warning"> · {status === 'pending' && isExpired(item) ? t.expired : t.statuses[status]}</span>}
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
  const [form, setForm] = useState<'edit' | 'publish' | 'schedule'>()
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
  const pendingReview = item?.status === 'pending' && !!(item.reviewAt || item.expiresAt)
  const expired = item && isExpired(item)
  const canSchedule = item?.status === 'active' || pendingReview
  const task = snapshot.tasks.find(i => i.id === source?.taskId)
  const session = snapshot.sessions.find(i => i.id === source?.sessionId && !i.archived)
  function change(name: 'restore' | 'disable' | 'forget' | 'summarize' | 'verify') {
    if (item && !action.isPending) action.mutate({ action: name, id: item.id, expectedVersion: item.version })
  }
  const formActions: FormActions = {
    pending: action.isPending,
    save: input => action.mutate(input),
    cancel: () => { action.reset(); if (manual) close(); else setForm(undefined) },
  }
  return <Modal className="kb-detail" title={manual ? t.add : form ? t[form] : t.detail}
    onClose={() => { if (!action.isPending) close() }}>
    <div className="form-stack">
      {!manual && detail.isPending && <Loading />}
      <ErrorBox error={detail.error} retry={() => void detail.refetch()} />
      {manual || (form === 'edit' && item) ? <Edit entry={item} ungrouped={project.ungrouped} {...formActions} /> :
        form === 'publish' && item ? <Edit check={item} {...formActions} /> :
        form === 'schedule' && item ? <Schedule item={item} {...formActions} /> :
        item && source && <>
          <div>
            <h3>{item.title}</h3>
            <Description item={item} />
            <small>{date(item.updatedAt)} · {item.roles.map(role => labels.roles[role]).join('、') || t.private}</small>
            {!!item.tags.length && <small>{item.tags.join(' · ')}</small>}
          </div>
          <div className="kb-content">{item.content}</div>
          {(item.reviewAt || item.expiresAt || item.lastVerifiedAt) && <div>
            {item.lastVerifiedAt && <small>{t.verifiedAt} · {localTime(item.lastVerifiedAt).replace('T', ' ')}</small>}
            {item.reviewAt && <small>{t.reviewAt} · {localTime(item.reviewAt).replace('T', ' ')}</small>}
            {item.expiresAt && <small>{t.expiresAt} · {localTime(item.expiresAt).replace('T', ' ')}</small>}
            {pendingReview && <small className="kb-warning">{expired ? t.expiredHint : t.verifyHint}</small>}
          </div>}
          <div>
            <small>{t.source} · {t.sources[source.kind]} · {source.label} · {source.version}</small>
            {source.excerpt && <blockquote>{source.excerpt}</blockquote>}
          </div>
          <div className="kb-row">
            {session && source.kind === 'message' && <Button size="1" variant="soft"
              onClick={() => go({ page: 'chat', id: session.id, messageId: project.runtimeId ? source.id : undefined })}>
              {project.runtimeId ? t.openChat : t.openSession}
            </Button>}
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
          {isTaskCheck(item) && <small>{t.checkHint}</small>}
          {item.autoCheck && <small>{t.autoCheckHint}</small>}
          {mutable && <fieldset className="kb-fields" disabled={action.isPending}>
            {confirm ? <>
              <p>{t.forgetHint}</p>
              <div className="dialog-actions">
                <Button variant="soft" onClick={() => setConfirm(false)}>{copy.cancel}</Button>
                <Button color="red" onClick={() => change('forget')}>{t.confirmForget}</Button>
              </div>
            </> : <div className="kb-row">
              {!item.autoCheck && <Button onClick={() => setForm('edit')}>{t.edit}</Button>}
              {canPublishExperience(item) && <Button variant="soft" onClick={() => setForm('publish')}>{t.publish}</Button>}
              {canSchedule && <Button variant="soft" onClick={() => setForm('schedule')}>{t.schedule}</Button>}
              {canSchedule && !expired && (pendingReview || item.reviewAt) &&
                <Button variant="soft" onClick={() => change('verify')}>{t.verify}</Button>}
              {!pendingReview && (item.status === 'disabled' ?
                <Button variant="soft" onClick={() => change('restore')}>{t.restore}</Button> :
                <Button variant="soft" onClick={() => change('disable')}>{t.disable}</Button>)}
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
