import { Button, TextArea } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../../shared/api/client'
import type { Detail, Task } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, LoadingLabel, Modal } from '../../shared/ui/ui'
import type { Draft } from '../session/drafts'

type Feedback = { base: Task; text: string; original?: Draft }

export function RequestChanges({ detail, source, draft, onSent }: {
  detail: Detail; source: 'task_chat' | 'workbench'; draft?: Draft; onSent?: (draft: Draft) => void
}) {
  const { task } = detail
  const client = useQueryClient()
  const [form, setForm] = useState<Feedback>()
  const mutation = useMutation({
    mutationFn: ({ base, text }: Feedback) => api.requestChanges(base, text, source),
    onSuccess: (_, sent) => {
      if (sent.original && sent.original.text === sent.text) onSent?.(sent.original)
      setForm(undefined)
    },
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: ['task', task.id] }),
      client.invalidateQueries({ queryKey: ['snapshot'] }),
    ]),
  })
  const available = task.status === 'ready' && !task.mergeSha && !task.mergeIntent &&
    task.deliveryPolicy?.approval !== 'auto' && task.candidateSha && task.verificationId && task.archivePath && task.worktree
  const busy = !!detail.question || detail.runs.some(run => run.status === 'running')
  const stale = form && (!available || task.id !== form.base.id || task.revision !== form.base.revision ||
    task.goalVersion !== form.base.goalVersion || task.candidateSha !== form.base.candidateSha ||
    task.verificationId !== form.base.verificationId)
  if (!available && !form) return null
  return <>
    <Button size="1" type="button" variant="soft" disabled={busy || mutation.isPending} onClick={() => {
      mutation.reset()
      const original = draft?.files.length ? undefined : draft
      setForm({ base: task, text: original?.text ?? '', original })
    }}>{copy.requestChanges}</Button>
    {form && <Modal title={copy.requestChanges} onClose={() => { if (!mutation.isPending) setForm(undefined) }}>
      <form className="form-stack" onSubmit={event => {
        event.preventDefault()
        if (!busy && !stale && !mutation.isPending && form.text.trim()) mutation.mutate(form)
      }}>
        <div className="context-line"><span>{copy.candidateCommit}</span><code>{form.base.candidateSha}</code></div>
        <TextArea aria-label={copy.feedbackLabel} placeholder={copy.feedbackLabel} autoFocus required rows={5} maxLength={30000}
          disabled={mutation.isPending} value={form.text} onChange={event => setForm({ ...form, text: event.target.value })} />
        <p className="muted">{stale ? copy.reviewChanged : copy.feedbackHint}</p>
        <ErrorBox error={mutation.error} />
        <div className="dialog-actions">
          <Button type="button" variant="soft" color="gray" disabled={mutation.isPending} onClick={() => setForm(undefined)}>{copy.cancel}</Button>
          <Button type="submit" disabled={busy || stale || mutation.isPending || !form.text.trim()}>
            <LoadingLabel pending={mutation.isPending}>{copy.sendFeedback}</LoadingLabel>
          </Button>
        </div>
      </form>
    </Modal>}
  </>
}
