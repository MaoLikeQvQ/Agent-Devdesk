import { Button, IconButton } from '@radix-ui/themes'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import type { Task, TaskStatus } from '../../shared/api/types'
import { copy, locale } from '../../shared/i18n/zh-CN'
import { TaskContextMenu } from './task-card'

const monthLabel = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' })
const weekdayLabel = new Intl.DateTimeFormat(locale, { weekday: 'short' })

function calendarTone(status: TaskStatus) {
  if (status === 'failed' || status === 'interrupted') return 'risk'
  if (status === 'review' || status === 'ready') return 'waiting'
  if (status === 'delivered') return 'done'
  if (status === 'draft') return 'idle'
  return 'running'
}

export function TaskCalendar({ tasks, openTask }: { tasks: Task[]; openTask: (id: string) => void }) {
  const [month, setMonth] = useState(() => {
    const current = new Date(tasks[0]?.updatedAt ?? Date.now())
    return new Date(current.getFullYear(), current.getMonth(), 1)
  })
  const today = new Date()
  const year = month.getFullYear()
  const index = month.getMonth()
  const offset = (month.getDay() + 6) % 7
  const count = new Date(year, index + 1, 0).getDate()
  const trailing = (7 - ((offset + count) % 7)) % 7
  const weekdays = Array.from({ length: 7 }, (_, day) => weekdayLabel.format(new Date(2024, 0, day + 1)))
  const byDay = new Map<number, Task[]>()
  for (const task of tasks) {
    const date = new Date(task.updatedAt)
    if (date.getFullYear() !== year || date.getMonth() !== index) continue
    const day = date.getDate()
    const items = byDay.get(day) ?? []
    items.push(task)
    byDay.set(day, items)
  }

  return <div className="task-calendar">
    <div className="calendar-header">
      <div className="calendar-title">
        <CalendarDays size={16} aria-hidden="true" />
        <div>
          <strong>{monthLabel.format(month)}</strong>
          <small>{copy.calendarHint}</small>
        </div>
      </div>
      <div className="grouper calendar-nav">
        <IconButton type="button" variant="surface" color="gray" size="1" aria-label={copy.previousMonth} onClick={() => setMonth(new Date(year, index - 1, 1))}>
          <ChevronLeft size={16} />
        </IconButton>
        <IconButton type="button" variant="surface" color="gray" size="1" aria-label={copy.nextMonth} onClick={() => setMonth(new Date(year, index + 1, 1))}>
          <ChevronRight size={16} />
        </IconButton>
      </div>
    </div>
    <div className="calendar-grid">
      {weekdays.map((day, idx) => <strong key={day} data-weekend={idx >= 5 || undefined}>{day}</strong>)}
      {Array.from({ length: offset }, (_, day) => <span className="calendar-blank" aria-hidden="true" key={'blank-' + day} />)}
      {Array.from({ length: count }, (_, position) => {
        const day = position + 1
        const dayOfWeek = (offset + position) % 7
        const isToday = today.getFullYear() === year && today.getMonth() === index && today.getDate() === day
        const dayTasks = byDay.get(day) ?? []
        return <div
          className="calendar-day"
          key={day}
          data-today={isToday || undefined}
          data-weekend={dayOfWeek >= 5 || undefined}
          data-has-tasks={dayTasks.length > 0 || undefined}
        >
          <div className="calendar-day-head">
            <span className="calendar-day-num">{day}</span>
            {dayTasks.length > 0 && <span className="calendar-day-count count">{dayTasks.length}</span>}
          </div>
          <div className="calendar-day-items">
            {dayTasks.map((task) => <TaskContextMenu key={task.id} task={task} openTask={openTask}>
              <Button
                type="button"
                variant="soft"
                size="1"
                className={'calendar-task-chip tone-' + calendarTone(task.status)}
                title={task.title}
                onClick={() => openTask(task.id)}
              >
                <i aria-hidden="true" />
                <span>{task.title}</span>
              </Button>
            </TaskContextMenu>)}
          </div>
        </div>
      })}
      {Array.from({ length: trailing }, (_, day) => <span className="calendar-blank" aria-hidden="true" key={'trail-' + day} />)}
    </div>
  </div>
}
