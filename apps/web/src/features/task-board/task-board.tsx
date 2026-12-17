import { AutoHeight } from '@animate-ui/react/primitives/effects/auto-height'
import { Highlight, HighlightItem } from '@animate-ui/react/primitives/effects/highlight'
import { SlidingNumber } from '@animate-ui/react/primitives/texts/sliding-number'
import { Badge, Button, IconButton, SegmentedControl, Select, TextField, Tooltip } from '@radix-ui/themes'
import { CalendarDays, ChartNoAxesCombined, CheckCheck, CheckCircle2, Circle, Columns3, Inbox, List, Play, Plus, Search, SlidersHorizontal, X } from 'lucide-react'
import { useState, type Ref } from 'react'
import type { Project, BoardTask, TaskStatus } from '../../shared/api/types'
import { copy, date, statusLabel } from '../../shared/i18n/zh-CN'
import { Status } from '../../shared/ui/ui'
import { shortId, TaskCard, TaskContextMenu } from './task-card'
import { TaskCalendar } from './task-calendar'
import { groupIds, taskGroup, type Group } from './task-sections'

const groupIcons = { queued: Circle, progress: Play, done: CheckCircle2 }
const views = [
  { id: 'board', title: copy.boardView, Icon: Columns3 },
  { id: 'list', title: copy.listView, Icon: List },
  { id: 'calendar', title: copy.calendarView, Icon: CalendarDays },
  { id: 'statistics', title: copy.statisticsView, Icon: ChartNoAxesCombined },
] as const

function statusTone(status: TaskStatus): 'done' | 'risk' | 'waiting' | 'running' | 'idle' {
  if (status === 'delivered') return 'done'
  if (status === 'failed' || status === 'interrupted' || status === 'cancelling') return 'risk'
  if (status === 'review' || status === 'ready') return 'waiting'
  if (status === 'planning' || status === 'implementing' || status === 'verifying' || status === 'archiving') return 'running'
  return 'idle'
}

export function TaskBoard({ tasks, projects, showProject, awaitingAnswerTaskIds, addSession, openTask, headingRef, embedded }: {
  tasks: BoardTask[]
  embedded?: boolean
  projects: Project[]
  showProject: boolean
  awaitingAnswerTaskIds: string[]
  addSession?: () => void
  openTask: (id: string) => void
  headingRef: Ref<HTMLHeadingElement>
}) {
  const [view, setView] = useState('board')
  const [completedExpanded, setCompletedExpanded] = useState(false)
  const pendingAnswers = new Set(awaitingAnswerTaskIds)
  const projectNames = new Map(projects.map((project) => [project.id, project.name]))
  const [group, setGroup] = useState<Group | 'all'>('all')
  const [status, setStatus] = useState<TaskStatus | 'all'>('all')
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const needle = search.trim().toLocaleLowerCase()
  const hasActiveFilter = group !== 'all' || status !== 'all' || !!needle
  const shown = tasks.filter((task) =>
    (group === 'all' || taskGroup(task) === group) &&
    (status === 'all' || task.status === status) &&
    (!needle || [task.title, task.goal, task.id, shortId(task.id)].some((text) => text.toLocaleLowerCase().includes(needle))),
  )
  const groups = group === 'all' ? groupIds : [group]
  const clearFilters = () => {
    setGroup('all')
    setStatus('all')
    setSearch('')
  }

  const totalCount = shown.length
  const statusEntries = (Object.entries(statusLabel) as [TaskStatus, string][])
    .map(([id, label]) => ({ id, label, count: shown.filter((task) => task.status === id).length }))
  const activeStatuses = statusEntries.filter((item) => item.count > 0).sort((a, b) => b.count - a.count)
  const zeroStatusCount = statusEntries.length - activeStatuses.length
  const projectDistribution = showProject && projects.length > 1
    ? projects
        .map((project) => {
          const items = shown.filter((task) => task.projectId === project.id)
          const runningCount = items.filter((task) => taskGroup(task) === 'progress').length
          return { id: project.id, name: project.name, count: items.length, runningCount }
        })
        .filter((item) => item.count > 0)
        .sort((a, b) => b.count - a.count)
    : []

  return <div className="task-board" data-embedded={embedded || undefined}>
    <header className="board-top">
      <div className="board-heading">
        <h1 ref={headingRef} tabIndex={-1}>{copy.taskBoard}</h1>
        <span className="board-total-pill count">{copy.taskTotal(shown.length)}</span>
      </div>
      {!embedded && <div className="board-top-actions">
        <SegmentedControl.Root value={view} onValueChange={setView} className="board-views" aria-label={copy.taskBoard}>
          {views.map(({ id, title, Icon }) => <SegmentedControl.Item key={id} value={id}>
            <span className="board-view-label"><Icon size={14} aria-hidden="true" />{title}</span>
          </SegmentedControl.Item>)}
        </SegmentedControl.Root>
        {addSession && <Button type="button" variant="solid" className="dashboard-primary" onClick={addSession}>
          <Plus size={15} aria-hidden="true" />{projects.length ? copy.newSession : copy.addProject}
        </Button>}
      </div>}
    </header>

    <div className="board-filter-stack">
      <div className="board-filter">
        <div role="group" aria-label={copy.stateFilter}>
          <Highlight
            mode="parent"
            controlledItems
            value={group}
            click={false}
            className="board-group-indicator"
            containerClassName="board-groups"
            transition={{ type: 'spring', stiffness: 420, damping: 34 }}
          >
            {(['all', ...groupIds] as const).map((id) => {
              const count = id === 'all' ? tasks.length : tasks.filter((task) => taskGroup(task) === id).length
              return <HighlightItem key={id} value={id} asChild>
                <Button
                  type="button"
                  size="1"
                  variant="ghost"
                  color="gray"
                  className={'board-group-tab group-' + id}
                  aria-pressed={group === id}
                  onClick={() => setGroup(id)}
                >
                  <span className="board-group-dot" aria-hidden="true" />
                  <span>{copy.boardGroups[id]}</span>
                  <span className="board-group-count count"><SlidingNumber number={count} initiallyStable /></span>
                </Button>
              </HighlightItem>
            })}
          </Highlight>
        </div>
        <div className="board-filter-tools">
          {hasActiveFilter && <Button type="button" size="1" variant="ghost" color="gray" className="board-clear-btn" onClick={clearFilters}>
            <X size={13} aria-hidden="true" />{copy.clearFilters}
          </Button>}
          <Tooltip content={copy.search}>
            <IconButton
              type="button"
              aria-label={copy.search}
              size="1"
              color="gray"
              variant={searchOpen ? 'soft' : 'ghost'}
              aria-expanded={searchOpen}
              className="board-search-toggle"
              onClick={() => { setSearchOpen(!searchOpen); if (searchOpen) { setSearch(''); setStatus('all') } }}
            >
              {searchOpen ? <X size={15} /> : <Search size={15} />}
            </IconButton>
          </Tooltip>
        </div>
      </div>

      <AutoHeight deps={[searchOpen]} className="board-search-collapse">
        {searchOpen && <div className="board-search">
          <TextField.Root
            autoFocus
            type="search"
            size="2"
            aria-label={copy.search}
            placeholder={copy.searchPlaceholder}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          >
            <TextField.Slot><Search size={14} aria-hidden="true" /></TextField.Slot>
          </TextField.Root>
          <Select.Root value={status} onValueChange={(value) => setStatus(value as TaskStatus | 'all')} size="2">
            <Select.Trigger aria-label={copy.stateFilter} className="board-status-select">
              <SlidersHorizontal size={13} aria-hidden="true" />
              <span>{status === 'all' ? copy.allStatuses : statusLabel[status]}</span>
            </Select.Trigger>
            <Select.Content>
              <Select.Item value="all">{copy.allStatuses}</Select.Item>
              {Object.entries(statusLabel).map(([value, label]) => <Select.Item key={value} value={value}>{label}</Select.Item>)}
            </Select.Content>
          </Select.Root>
        </div>}
      </AutoHeight>
    </div>

    {view === 'board' && <div className="board-columns" data-filtered={group !== 'all'}>
      {groups.map((id) => {
        const items = shown.filter((task) => taskGroup(task) === id)
        const canExpand = id === 'done' && group === 'all' && !needle && status === 'all' && items.length > 5
        const visibleItems = canExpand && !completedExpanded ? items.slice(0, 5) : items
        const Icon = groupIcons[id]
        return <section className={'lane lane-' + id} key={id} aria-label={copy.boardGroups[id]}>
          <header className="lane-header">
            <h2>
              <span className="lane-icon" aria-hidden="true"><Icon size={13.5} /></span>
              <span>{copy.boardGroups[id]}</span>
              <span className="lane-count count"><SlidingNumber number={items.length} initiallyStable /></span>
            </h2>
          </header>
          <div className="lane-cards">
            {visibleItems.map((task) => <TaskCard
              key={task.id}
              task={task}
              openTask={openTask}
              project={showProject ? projectNames.get(task.projectId) : undefined}
              awaitingAnswer={pendingAnswers.has(task.id)}
            />)}
            {canExpand && <Button
              type="button"
              variant="ghost"
              size="1"
              className="lane-add lane-expand"
              aria-expanded={completedExpanded}
              onClick={() => setCompletedExpanded(!completedExpanded)}
            >
              {completedExpanded ? copy.collapseCompleted : copy.expandCompleted(items.length - 5)}
            </Button>}
            {!items.length && <div className="lane-empty">
              <Inbox size={17} aria-hidden="true" />
              <p className="lane-placeholder">{hasActiveFilter ? copy.emptySearch : copy.emptyColumn}</p>
            </div>}
          </div>
          {!embedded && addSession && id === 'queued' && <Button type="button" size="1" variant="ghost" className="lane-add lane-create" onClick={addSession}>
            <Plus size={14} aria-hidden="true" />{copy.newSession}
          </Button>}
        </section>
      })}
    </div>}

    {view === 'list' && <div className="board-list">
      {shown.length > 0 && <div className="board-list-head" aria-hidden="true">
        <span>{copy.taskTitle}</span>
        <span>{copy.runStatus}</span>
        <span>{copy.checklist}</span>
        <span>{copy.updated}</span>
      </div>}
      {shown.map((task) => {
        const project = showProject ? projectNames.get(task.projectId) : undefined
        const running = task.activity?.agents.filter((agent) => agent.running) ?? []
        const percent = task.progress && task.progress.total > 0
          ? Math.floor(task.progress.complete * 100 / task.progress.total)
          : undefined
        const totalChecks = task.verification === 'non_application' ? 2 : 3
        const passed = task.activity?.passed ?? 0
        const failure = task.activity?.failed
        const hasChecks = passed > 0 || !!failure
        return <TaskContextMenu key={task.id} task={task} openTask={openTask}>
          <Button type="button" variant="ghost" className="board-list-row" onClick={() => openTask(task.id)}>
            <span className="board-list-main">
              <span
                className={'list-status-dot tone-' + statusTone(task.status)}
                data-live={running.length > 0 || undefined}
                aria-hidden="true"
              />
              <code className="board-list-id">{shortId(task.id)}</code>
              <span className="board-list-title">{task.title}</span>
              {running.length > 0 && <span className="board-list-live">{running.map((agent) => agent.name).join(', ')}</span>}
              {project && <span className="board-list-project" title={project}>{project}</span>}
            </span>
            <span className="board-list-status">
              <Status status={task.status} />
              {pendingAnswers.has(task.id) && <Badge className="status status-waiting" variant="soft">{copy.waitingForAnswer}</Badge>}
            </span>
            <span className="board-list-progress">
              {percent !== undefined && <span className="task-percent" title={copy.checklist + ' · ' + percent + '%'}>
                <progress aria-label={copy.checklist} max={100} value={percent} />
                <span>{percent}%</span>
              </span>}
              {hasChecks && <span className={'task-checks' + (failure ? ' failed' : passed === totalChecks ? ' passed' : '')}>
                <CheckCheck size={13} aria-hidden="true" />
                <span>{failure ? copy.checkFailed : passed + '/' + totalChecks}</span>
              </span>}
              {percent === undefined && !hasChecks && <span className="board-list-dash" aria-hidden="true">—</span>}
            </span>
            <time className="board-list-time count" dateTime={task.updatedAt}>{date(task.updatedAt)}</time>
          </Button>
        </TaskContextMenu>
      })}
      {!shown.length && <div className="board-empty-panel">
        <Inbox size={19} aria-hidden="true" />
        <p className="muted">{hasActiveFilter ? copy.emptySearch : copy.emptyColumn}</p>
        {hasActiveFilter && <Button type="button" size="1" variant="soft" color="gray" onClick={clearFilters}>{copy.clearFilters}</Button>}
      </div>}
    </div>}

    {view === 'calendar' && <TaskCalendar tasks={shown} openTask={openTask} />}

    {view === 'statistics' && <div className="board-statistics-view">
      <div className="stats-strip">
        {(['all', 'progress', 'queued', 'done'] as const).map((id) => {
          const count = id === 'all' ? totalCount : shown.filter((task) => taskGroup(task) === id).length
          const doneRate = id === 'done' && totalCount > 0 ? Math.round((count / totalCount) * 100) : undefined
          return <div key={id} className={'stats-strip-cell stats-strip-' + id}>
            <span className="stats-strip-head">
              {id !== 'all' && <span className={'stats-dot group-' + id} aria-hidden="true" />}
              <span className="stats-strip-label">{id === 'all' ? copy.totalTasks : copy.boardGroups[id]}</span>
              {doneRate !== undefined && <span className="stats-strip-rate count" title={copy.statsCompletionRate}>
                {doneRate}%
              </span>}
            </span>
            <strong className="stats-strip-value count"><SlidingNumber number={count} initiallyStable /></strong>
          </div>
        })}
      </div>

      {totalCount === 0 ? <div className="stats-empty">
        <ChartNoAxesCombined size={20} aria-hidden="true" />
        <p>{hasActiveFilter ? copy.emptySearch : copy.statsEmpty}</p>
      </div> : <>
        <section className="stats-panel" aria-label={copy.statsStatusDistribution}>
          <header className="stats-panel-head">
            <h2>{copy.statsStatusDistribution}</h2>
            <span className="count">{copy.taskTotal(totalCount)}</span>
          </header>
          <div className="stats-stacked-bar" role="img" aria-label={copy.statsStatusDistribution}>
            {activeStatuses.map(({ id, label, count }) => {
              const ratio = Math.round((count / totalCount) * 100)
              return <span
                key={id}
                className={'stats-stacked-seg status-bar-' + id}
                style={{ flexGrow: count }}
                title={`${label} · ${count} (${ratio}%)`}
              />
            })}
          </div>
          <dl className="stats-breakdown">
            {activeStatuses.map(({ id, label, count }) => {
              const ratio = Math.round((count / totalCount) * 100)
              return <div key={id} className="stats-breakdown-row">
                <dt>
                  <span className={'stats-dot status-bar-' + id} aria-hidden="true" />
                  <span>{label}</span>
                </dt>
                <dd className="stats-bar-wrap">
                  <div className="stats-bar-track" aria-hidden="true">
                    <span className={'stats-bar-fill status-bar-' + id} style={{ width: ratio + '%' }} />
                  </div>
                  <span className="stats-row-count count">{count}</span>
                  <span className="stats-row-ratio count">{ratio}%</span>
                </dd>
              </div>
            })}
          </dl>
          {zeroStatusCount > 0 && <p className="stats-inactive-note">{copy.statsInactiveStatuses(zeroStatusCount)}</p>}
        </section>

        {projectDistribution.length > 0 && <section className="stats-panel" aria-label={copy.statsProjectDistribution}>
          <header className="stats-panel-head">
            <h2>{copy.statsProjectDistribution}</h2>
            <span className="count">{projectDistribution.length}</span>
          </header>
          <dl className="stats-breakdown">
            {projectDistribution.map((item) => {
              const ratio = Math.round((item.count / totalCount) * 100)
              return <div key={item.id} className="stats-breakdown-row stats-project-row">
                <dt title={item.name}>
                  <span className="stats-project-name">{item.name}</span>
                  {item.runningCount > 0 && <span className="stats-project-live">{copy.statsRunningCount(item.runningCount)}</span>}
                </dt>
                <dd className="stats-bar-wrap">
                  <div className="stats-bar-track" aria-hidden="true">
                    <span className="stats-bar-fill stats-project-bar" style={{ width: ratio + '%' }} />
                  </div>
                  <span className="stats-row-count count">{item.count}</span>
                  <span className="stats-row-ratio count">{ratio}%</span>
                </dd>
              </div>
            })}
          </dl>
        </section>}
      </>}
    </div>}
  </div>
}
