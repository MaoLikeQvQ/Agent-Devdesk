import { Button, DropdownMenu, IconButton, TextArea, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { WorkReviewInput, WorkReviewResult } from '@agent-devdesk/contracts/engine/knowledge.js'
import { Bookmark, BookmarkCheck, Ellipsis, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ErrorBox, LoadingLabel, Modal } from '../../shared/ui/ui'
import { copy } from '../../shared/i18n/zh-CN'
import { t } from '../runtime/task/zh-CN'

const labels = t.reviewMemory
type Props = {
  taskId: string
  projectId: string
  goalRevision: number
  finished: boolean
  trash?: { disabled: boolean; select: () => void }
  review: (input: WorkReviewInput, signal?: AbortSignal) => Promise<WorkReviewResult>
}

export function WorkReview({ projectId, taskId, goalRevision, finished, review, trash }: Props) {
  const client = useQueryClient()
  const target = { taskId, goalRevision }
  const key = ['work-review', projectId, taskId, goalRevision]
  const [draft, setDraft] = useState<WorkReviewResult['draft']>()
  const preview = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => preview.current?.abort(), [])
  const status = useQuery({
    queryKey: key, enabled: !finished, retry: false, gcTime: 0,
    queryFn: ({ signal }) => review({ ...target, action: 'status' }, signal),
  })
  const mutation = useMutation({
    mutationFn: (input: WorkReviewInput) => {
      if (input.action !== 'preview') return review(input)
      preview.current = new AbortController()
      const { signal } = preview.current
      return review(input, signal).then(result => {
        signal.throwIfAborted()
        return result
      })
    },
    onSuccess: result => {
      setDraft(result.draft)
      client.setQueryData(key, result)
      if (result.saved) {
        void client.invalidateQueries({ queryKey: ['runtime-knowledge', projectId] })
        void client.invalidateQueries({ queryKey: ['resources', 'unified'] })
      }
    },
  })
  const scheduled = !finished && status.data?.scheduled
  const saved = mutation.data?.saved
  const label = saved ? labels.saved : finished ? labels.form : scheduled ? labels.cancel : labels.schedule
  const preparing = finished && !draft && mutation.isPending
  const close = () => {
    if (mutation.isPending && !preparing) return
    preview.current?.abort()
    mutation.reset()
    setDraft(undefined)
  }
  const disabled = !!saved || mutation.isPending || (!finished && !status.data)
  const start = () => mutation.mutate(finished ? { ...target, action: 'preview' }
    : { ...target, action: 'schedule', enabled: !scheduled })
  const content = <>
    {scheduled || saved ? <BookmarkCheck size={15} /> : <Bookmark size={15} />}
    <LoadingLabel pending={mutation.isPending}>{label}</LoadingLabel>
  </>
  return <>
    {trash ? <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        <IconButton type="button" variant="ghost" color="gray" aria-label={copy.taskMore}><Ellipsis size={18} /></IconButton>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">
        <DropdownMenu.Item disabled={disabled} onSelect={start}>{content}</DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item color="red" disabled={trash.disabled} onSelect={trash.select}>
          <Trash2 size={15} />{copy.taskTrashAction.trash}
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root> : <Button type="button" variant="soft" disabled={disabled} onClick={start}>{content}</Button>}
    {!finished && <ErrorBox error={status.error} retry={() => void status.refetch()} />}
    {!draft && <ErrorBox error={mutation.error} />}
    {(preparing || draft) && <Modal title={labels.form} onClose={close}>
      {!draft ? <p role="status">{labels.generating}</p> :
        <form className="form-stack" onSubmit={event => {
          event.preventDefault()
          if (!mutation.isPending && draft.title.trim() && draft.content.trim())
            mutation.mutate({ ...target, action: 'save', ...draft })
        }}>
          <label className="form-field"><span>{labels.title}</span>
            <TextField.Root autoFocus required maxLength={200} value={draft.title} disabled={mutation.isPending}
              onChange={event => setDraft({ ...draft, title: event.target.value })} />
          </label>
          <label className="form-field"><span>{labels.content}</span>
            <TextArea required rows={9} maxLength={12000} value={draft.content} disabled={mutation.isPending}
              onChange={event => setDraft({ ...draft, content: event.target.value })} />
          </label>
          <small className="muted">{labels.hint}</small>
          <ErrorBox error={mutation.error} />
          <div className="dialog-actions">
            <Button type="button" variant="soft" color="gray" disabled={mutation.isPending} onClick={close}>{copy.cancel}</Button>
            <Button type="submit" disabled={mutation.isPending || !draft.title.trim() || !draft.content.trim()}>
              <LoadingLabel pending={mutation.isPending}>{labels.save}</LoadingLabel>
            </Button>
          </div>
        </form>}
    </Modal>}
  </>
}
