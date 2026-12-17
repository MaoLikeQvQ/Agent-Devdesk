import { useState } from 'react'
import { Button, TextField, Tooltip } from '@radix-ui/themes'
import { Clock3, Search } from 'lucide-react'
import type { Snapshot, Task } from '@agent-devdesk/contracts/engine/contracts.js'
import type { EngineProject } from '../../../engine'
import { date } from '../../../shared/i18n/zh-CN'
import { t } from '../task/zh-CN'
import { runtime } from '../zh-CN'
import { TaskTime } from './elapsed'
import { completedHistory } from './history'
import { latestByTask, useBoardFeed } from './live'
import { boardText as text } from './zh-CN'
import './board.css'

type Props = {
  project: EngineProject
  snapshot: Snapshot
  onTask: (id: string, revision?: number) => void
  offline: boolean
}

type Preferences = { search: string; tag: string | null; expanded: boolean }
const initial: Preferences = { search: '', tag: null, expanded: false }
const preferences = new WeakMap<EngineProject, Preferences>()
const colors = ['blue', 'violet', 'cyan', 'amber', 'green', 'purple', 'orange', 'teal'] as const

export function Board({ project, snapshot, onTask, offline }: Props) {
  const [filters, setFilters] = useState(() => preferences.get(project) ?? initial)
  const { search, tag, expanded } = filters
  function update(patch: Partial<Preferences>) {
    const next = { ...filters, ...patch }
    preferences.set(project, next)
    setFilters(next)
  }
  const stream = useBoardFeed(project)
  const workers = offline ? null : stream.workers
  const output = latestByTask(stream.output)
  const names = new Map(workers?.map(w => [w.id, w.name]))
  const board = project.board
  const tasks = board.filterTasks(snapshot.tasks, search, tag)
  const filtered = !!(search.trim() || tag)

  function card(task: Task) {
    const review = task.status === 'pending_review' && task.deliverySummary
    const latest = task.status === 'running' && !offline && output.get(task.id)
    const status = board.taskCardStatus(task)
    const stamp = task.result?.deliveredAt
    return <article key={task.id} className="engine-card" data-state={status}>
      <Button variant="ghost" className="engine-card-main" onClick={() => onTask(task.id, review ? review.revision : undefined)}>
        <span className="engine-card-heading"><strong>{task.title}</strong>
          <small>{status === 'queued' ? text.queued : t.status[status]}</small>
        </span>
        <span className="engine-card-meta">
          <code>{task.id}</code><span><Clock3 size={12} /><TaskTime project={project} elapsed={task.elapsed} /></span>
        </span>
        {review ? <>
          <span className="engine-card-review">{text.review(review.revision, review.evidenceCount)}</span>
          <span className="engine-card-line">{review.summary}</span>
        </> : <>
          <span className="engine-card-line">{latest ? names.get(latest.workerId) + ' · ' + latest.text : task.pauseReason || task.phase}</span>
          {stamp && Number.isFinite(Date.parse(stamp)) && <small>{text.delivered} · {date(stamp)}</small>}
        </>}
      </Button>
      {!!task.tags?.length && <div className="engine-card-tags">
        {board.prioritizeTags(task.tags, search, tag).map(name => {
          const chosen = !!tag && board.taskMatchesTag({ tags: [name] }, tag)
          return <Button key={name} size="1" variant={chosen ? 'solid' : 'soft'}
            color={colors[board.tagTone(name)]} aria-pressed={chosen}
            onClick={() => update({ tag: chosen ? null : name })}>{name}</Button>
        })}
      </div>}
    </article>
  }
  return <div className="engine-board">
    <header>
      <strong>{text.count(tasks.length, snapshot.tasks.length)}</strong>
      <div className="engine-workers">
        <span>{text.workers} · {workers?.length ?? text.unknown}</span>
        {workers?.map(worker => {
          const recent = stream.writing === worker.id
          const label = [worker.name, recent ? text.writing : text.online, worker.id].join(' · ')
          return <Tooltip key={worker.id} content={label}>
            <span tabIndex={0} role="img" aria-label={label} data-recent={recent}>
              {Array.from(worker.name.replace(/^Worker\s+/i, '')).slice(0, 2).join('')}
            </span>
          </Tooltip>
        })}
      </div>
      <TextField.Root type="search" placeholder={runtime.search} aria-label={runtime.search}
        value={search} onChange={event => update({ search: event.target.value })}>
        <TextField.Slot><Search size={14}/></TextField.Slot>
      </TextField.Root>
      {filtered && <Button size="1" variant="soft" onClick={() => update({ search: '', tag: null })}>
        {tag ? tag + ' · ' : ''}{text.clear}
      </Button>}
    </header>
    {!tasks.length && <p>{filtered ? text.noMatch : runtime.empty}</p>}
    <div className="engine-columns">
      {board.boardColumns.map(column => {
        const group = tasks.filter(task => board.boardColumn(task) === column)
        if (!group.length) return null
        const { visible, older } = column === 'completed'
          ? completedHistory(group, filtered, expanded) : { visible: group, older: 0 }
        return <section key={column}>
          <h2>{column === 'active' ? runtime.active : column === 'queued' ? text.queued : t.status[column]} · {group.length}</h2>
          {visible.map(card)}
          {older > 0 && <Button variant="soft" size="1" aria-expanded={expanded} onClick={() => update({ expanded: !expanded })}>
            {expanded ? text.less : text.show(older)}
          </Button>}
        </section>
      })}
    </div>
  </div>
}
