import type { KnowledgeHit, KnowledgeMutation } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, TextArea, TextField } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { copy, date } from '../../../shared/i18n/zh-CN'
import { ErrorBox, Field, Loading, LoadingLabel, Modal } from '../../../shared/ui/ui'
import { Description, libraryKey, Roles, useUpdate, type ProjectView } from './common'
import { canPublishExperience, isExpired, isTaskCheck, localTime, parseSchedule } from './lifecycle'
import { t } from './zh-CN'

type FormActions = {
  pending: boolean
  save: (change: KnowledgeMutation) => void
  cancel: () => void
}

function Edit({ entry, check, pending, save, cancel, ungrouped }: FormActions & { entry?: KnowledgeHit; check?: KnowledgeHit; ungrouped?: boolean }) {
  const [title, setTitle] = useState(entry?.title ?? '')
  const [content, setContent] = useState(entry?.content ?? '')
  const [module, setModule] = useState(entry?.module ?? '')
  const [applicableVersion, setApplicableVersion] = useState(entry?.applicableVersion ?? '')
  const [roles, setRoles] = useState(entry?.roles ?? [])
  const ready = !pending && !!title.trim() && !!content.trim()
  return <form onSubmit={event => {
    event.preventDefault()
    if (!ready) return
    const fields = {
      title, content, topic: entry?.topic ?? '', tags: entry?.tags ?? [], roles,
      module: module.trim(), applicableVersion: applicableVersion.trim(),
    }
    if (check) return save({ ...fields, action: 'publishExperience', id: check.id, expectedVersion: check.version })
    save(entry ? { ...fields, action: 'edit', id: entry.id, expectedVersion: entry.version }
      : { ...fields, action: 'create', kind: 'qa' })
  }}>
    <fieldset className="kb-fields" disabled={pending}>
      {check && <div>
        <strong>{check.title}</strong>
        <Description item={check} />
        <p>{t.publishHint}</p>
      </div>}
      <Field label={t.title}>
        <TextField.Root autoFocus value={title} required maxLength={500} onChange={e => setTitle(e.target.value)} />
      </Field>
      <Field label={t.content}>
        <TextArea rows={6} value={content} required maxLength={50000} onChange={e => setContent(e.target.value)} />
      </Field>
      <details open={!!(entry?.module || entry?.applicableVersion)}>
        <summary>{t.conditions}</summary>
        <div className="kb-row">
          <Field label={t.module}><TextField.Root maxLength={120} value={module} onChange={e => setModule(e.target.value)} /></Field>
          <Field label={t.applicableVersion}>
            <TextField.Root maxLength={120} value={applicableVersion} onChange={e => setApplicableVersion(e.target.value)} />
          </Field>
        </div>
      </details>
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

type Selection = Pick<KnowledgeHit, 'id' | 'version'>
export function Detail({ selected, project, revision, learning, go, snapshot, close, open, similar }: ProjectView & {
  selected: Selection | 'new'
  revision: string
  learning: boolean
  close: () => void
  open: (item: Selection) => void
  similar?: (topic: string) => void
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
            <small>{date(item.updatedAt)}{!item.roles.length && ' · ' + t.private}</small>
          </div>
          <div className="kb-content">{item.content}</div>
          {(item.reviewAt || item.expiresAt || item.lastVerifiedAt) && <div>
            {item.lastVerifiedAt && <small>{t.verifiedAt} · {localTime(item.lastVerifiedAt).replace('T', ' ')}</small>}
            {item.reviewAt && <small>{t.reviewAt} · {localTime(item.reviewAt).replace('T', ' ')}</small>}
            {item.expiresAt && <small>{t.expiresAt} · {localTime(item.expiresAt).replace('T', ' ')}</small>}
            {pendingReview && <small className="kb-warning">{expired ? t.expiredHint : t.verifyHint}</small>}
          </div>}
          <div>
            <small>{t.source} · {source.id.startsWith('review:') ? source.label : t.sources[source.kind]}</small>
            {source.excerpt && <blockquote>{source.excerpt}</blockquote>}
          </div>
          <div className="kb-row">
            {session && source.kind === 'message' && <Button size="1" variant="soft"
              onClick={() => go({ page: 'chat', id: session.id, messageId: project.runtimeId && !source.id.startsWith('review:') ? source.id : undefined })}>
              {project.runtimeId ? t.openChat : t.openSession}
            </Button>}
            {task && <Button size="1" variant="soft" onClick={() => go({ page: 'task', id: task.id })}>{t.openTask}</Button>}
            {similar && item.topic && <Button size="1" variant="soft" onClick={() => similar(item.topic)}>{t.similar}</Button>}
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
              <small>{date(hit.updatedAt)}</small>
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
