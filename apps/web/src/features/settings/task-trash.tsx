import type { Project, Task, TrashedTask } from '@agent-devdesk/contracts'
import { Button, Checkbox } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { useState } from 'react'
import { api } from '../../shared/api/client'
import { copy, date, statusLabel } from '../../shared/i18n/zh-CN'
import { Choice, Empty, ErrorBox, Loading, LoadingLabel, Modal } from '../../shared/ui/ui'
import { taskTrashGroups, taskTrashRequest, type TrashSelection } from '../task-board/trash'
import { useUi } from '../workbench/workbench-state'

function TaskGroup({ tasks }: { tasks: (Task & { deletedAt?: string })[] }) {
  const plan = tasks[0].plan
  return <div className="trash-group">
    {plan && <strong>{copy.boardPlan} · {plan.title} · {copy.taskTotal(tasks.length)}</strong>}
    {tasks.map(task => <div className="trash-task-info" key={task.id}>
      <span>{task.title}</span>
      <small>
        {statusLabel[task.status]}
        {task.deletedAt && <time dateTime={task.deletedAt}>{date(task.deletedAt)}</time>}
        <code>{task.id}</code>
      </small>
    </div>)}
  </div>
}

export function TaskTrashDialog({ selection, onClose, onSuccess }: {
  selection: TrashSelection; onClose: () => void; onSuccess?: () => void
}) {
  // 轮询和其他窗口的更新不能改写用户正在确认的任务、版本或回收时间。
  const [initialSelection] = useState(selection)
  const { action, tasks } = initialSelection
  const client = useQueryClient()
  const change = useMutation({
    mutationFn: () => api.updateTaskTrash(tasks[0].projectId, taskTrashRequest(initialSelection)),
    onSettled: async (_, error) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['snapshot'] }),
        client.invalidateQueries({ queryKey: ['task-trash'] }),
      ])
      if (error) return
      onSuccess?.()
      onClose()
    },
  })
  return <Modal title={copy.taskTrashAction[action] + ' · ' + copy.taskTotal(tasks.length)}
    onClose={() => { if (!change.isPending) onClose() }}>
    <div className="form-stack">
      <p className="muted">{copy.taskTrashConfirm[action]}{tasks.some(task => task.plan) && copy.taskTrashPlan}</p>
      <div className="trash-confirm-list">
        {taskTrashGroups(tasks).map(group => <TaskGroup key={group[0].id} tasks={group} />)}
      </div>
      <ErrorBox error={change.error} />
      <div className="dialog-actions">
        <Button autoFocus type="button" variant="soft" color="gray" disabled={change.isPending} onClick={onClose}>{copy.cancel}</Button>
        <Button type="button" color={action === 'purge' ? 'red' : 'gray'} disabled={change.isPending} onClick={() => change.mutate()}>
          <LoadingLabel pending={change.isPending}>{copy.taskTrashAction[action]}</LoadingLabel>
        </Button>
      </div>
    </div>
  </Modal>
}

export function TaskTrashSettings({ projects }: { projects: Project[] }) {
  const currentProject = useUi(state => state.projectId)
  const [projectId, setProjectId] = useState(currentProject)
  const [checked, setChecked] = useState<string[]>([])
  const [selection, setSelection] = useState<TrashSelection>()
  const [notice, setNotice] = useState('')
  const query = useQuery({
    queryKey: ['task-trash'], queryFn: ({ signal }) => api.taskTrash(signal), gcTime: 0, refetchOnWindowFocus: true,
  })
  if (query.isPending) return <Loading />
  const tasks = query.data ?? []
  const available = new Set(tasks.map(task => task.projectId))
  const options = projects.filter(project => available.has(project.id))
  const project = options.find(item => item.id === projectId) ?? options[0]
  const groups = taskTrashGroups(tasks.filter(task => task.projectId === project?.id)).map(members => ({
    members,
    // 恢复后再次回收的同一任务需要重新勾选。
    key: JSON.stringify(members.map(task => [task.id, task.goalVersion, task.deletedAt])),
  }))
  const selected = groups.filter(group => checked.includes(group.key)).flatMap(group => group.members)
  const actions = (targets: TrashedTask[]) => <div className="archived-row-actions">
    <Button type="button" variant="surface" size="1" onClick={() => setSelection({ action: 'restore', tasks: targets })}>
      {copy.taskTrashAction.restore}
    </Button>
    <Button type="button" variant="ghost" color="red" size="1" onClick={() => setSelection({ action: 'purge', tasks: targets })}>
      {copy.taskTrashAction.purge}
    </Button>
  </div>
  return <section className="archived-settings" aria-label={copy.taskTrash}>
    {notice && <p className="connection-hint" role="status">{notice}</p>}
    <ErrorBox error={query.error} retry={() => void query.refetch()} />
    {!project && !query.isError && <div className="settings-card archived-empty-card">
      <Empty icon={<Trash2 size={18} />} title={copy.taskTrashEmpty} />
    </div>}
    {project && <>
      <p className="connection-hint">{copy.taskTrashHint}</p>
      <div className="trash-toolbar">
        {options.length > 1 ? <Choice label={copy.selectProject} value={project.id}
          options={options.map(item => [item.id, item.name])}
          onChange={id => { setProjectId(id); setChecked([]); setNotice('') }} /> : <strong>{project.name}</strong>}
        {!!selected.length && <>
          <span role="status">{copy.taskTrashSelected(selected.length)}</span>
          {actions(selected)}
        </>}
      </div>
      <div className="connection-group archived-group">
        {groups.map(({ key, members }) => <div className="archived-row trash-row" key={key}>
          <Checkbox aria-label={copy.taskTrashSelect(members[0].plan?.title ?? members[0].title)}
            checked={checked.includes(key)} onCheckedChange={value => {
              setChecked(values => value ? [...values, key] : values.filter(item => item !== key))
            }} />
          <TaskGroup tasks={members} />
          {!selected.length && actions(members)}
        </div>)}
      </div>
    </>}
    {selection && <TaskTrashDialog selection={selection} onClose={() => setSelection(undefined)} onSuccess={() => {
      setChecked([])
      setNotice(copy.taskTrashDone(copy.taskTrashAction[selection.action], selection.tasks.length))
    }} />}
  </section>
}
