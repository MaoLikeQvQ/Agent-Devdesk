import { Button, TextArea } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../shared/api/client'
import { activeStatuses, type Detail, isMerged, type Task } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import { ErrorBox, LoadingLabel, Modal } from '../../shared/ui/ui'

export function Team({ task, results, expanded = false }: { task: Task; results?: Detail['workerResults']; expanded?: boolean }) {
  const client = useQueryClient()
  const team = task.team
  const cancel = useMutation({
    mutationFn: (workerId: string) => api.cancelWorker(task, workerId, team!.round),
    onSettled: () => client.invalidateQueries({ queryKey: ['task', task.id] }),
  })
  if (!team?.workers.length) return null
  const workers = results?.length ? results : team.workers
  const completed = workers.filter(worker => worker.status === 'completed').length
  return <details className="worker-team" open={expanded}>
    <summary><ChevronRight size={14} />{copy.team} · {completed}/{workers.length}</summary>
    {workers.map(worker => <details key={team.round + '/' + worker.id}>
      <summary><ChevronRight size={14} /><span>{worker.title}</span><small>{copy.workerStates[worker.status]}</small></summary>
      <div className="worker-info">
        <strong>{worker.id}</strong><p>{worker.goal}</p>
        {worker.acceptanceCriteria?.length ? <p>{copy.workerCriteria} · {worker.acceptanceCriteria.join('、')}</p> : null}
        {worker.expectedArtifacts?.length ? <p>{copy.workerArtifacts} · {worker.expectedArtifacts.join('、')}</p> : null}
        {worker.thinkingLevel && <p>{copy.thinking} · {copy.thinkingLevels[worker.thinkingLevel]}</p>}
        {worker.dependsOn.length > 0 && <p>{copy.workerDepends} · {worker.dependsOn.join(', ')}</p>}
        <p>{copy.writePaths} · {worker.writePaths.includes('.') ? copy.exclusiveWorker : worker.writePaths.join(', ') || copy.readOnlyWorker}</p>
        {worker.skillIds?.length ? <p>{copy.roleSkills} · {worker.skillIds.join(', ')}</p> : null}
        {worker.evidence && <pre>{worker.evidence}</pre>}
        {task.status === 'implementing' && ['running', 'queued'].includes(worker.status) &&
          <Button size="1" color="red" variant="soft" disabled={cancel.isPending} onClick={() => cancel.mutate(worker.id)}>{copy.stopWorker}</Button>}
      </div>
    </details>)}
    <ErrorBox error={cancel.error} />
  </details>
}

export function GoalVersion({ task }: { task: Task }) {
  const client = useQueryClient()
  const [draft, setDraft] = useState<{ base: Task; goal: string }>()
  const change = useMutation({
    mutationFn: ({ base, goal }: { base: Task; goal: string }) => api.changeGoal(base, goal),
    onSuccess: () => {
      setDraft(undefined)
      for (const key of ['task', 'files', 'diff', 'changes', 'snapshot', 'discussion']) void client.invalidateQueries({ queryKey: [key] })
    },
  })
  const mutable = task.workspaceMode !== 'shared' && !task.plan && !activeStatuses.includes(task.status) && !isMerged(task) && !task.mergeIntent
  return <div className="goal-version">
    {!!task.goalHistory?.length && <details>
      <summary>{copy.goalHistory} · {copy.goalVersion(task.goalVersion ?? 1)}</summary>
      {task.goalHistory.map(item => <div className="worker-info" key={item.version}>
        <strong>{copy.goalVersion(item.version)} · {copy.planVersion(item.revision)}</strong>
        <p>{item.goal}</p><code>{item.worktree}</code><code>{item.candidateSha}</code>
      </div>)}
    </details>}
    {mutable && <Button size="1" variant="ghost" onClick={() => { change.reset(); setDraft({ base: task, goal: task.goal }) }}>{copy.changeGoal}</Button>}
    {mutable && draft && <Modal title={copy.changeGoal} onClose={() => { if (!change.isPending) setDraft(undefined) }}>
      <form className="form-stack" onSubmit={event => { event.preventDefault(); if (!change.isPending) change.mutate(draft) }}>
        <TextArea aria-label={copy.goal} rows={7} required maxLength={32000} value={draft.goal} onChange={event => setDraft({ ...draft, goal: event.target.value })} />
        <p className="muted">{copy.goalHelp}</p>
        <ErrorBox error={change.error} />
        <div className="dialog-actions">
          <Button type="button" variant="soft" color="gray" disabled={change.isPending} onClick={() => setDraft(undefined)}>{copy.cancel}</Button>
          <Button type="submit" disabled={change.isPending || !draft.goal.trim() || draft.goal.trim() === draft.base.goal}><LoadingLabel pending={change.isPending}>{copy.confirmGoal}</LoadingLabel></Button>
        </div>
      </form>
    </Modal>}
  </div>
}
