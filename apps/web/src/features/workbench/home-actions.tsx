import { Button } from '@radix-ui/themes'
import { Activity, ChevronDown, ChevronUp, CircleAlert, CircleCheck, History } from 'lucide-react'
import { useId, useState } from 'react'
import { date } from '../../shared/i18n/zh-CN'
import { homeActionsCopy as copy } from './home-actions-zh-CN'
import type { HomeGroups, HomeItem, HomeTarget } from './home-items'
import './home-actions.css'

const order = ['attention', 'recent', 'running', 'done'] as const
const icons = { attention: CircleAlert, recent: History, running: Activity, done: CircleCheck }
const limit = 3

type Open = (target: HomeTarget, trigger: HTMLButtonElement) => void

function ActionRow({ item, open }: { item: HomeItem; open: Open }) {
  const { target, title, project, status, updatedAt } = item
  const runtime = target.kind === 'runtime'
  const isSession = runtime ? target.view.page === 'chat' : target.kind === 'session'
  const kind = isSession ? copy.session : copy.task
  const source = runtime ? copy.runtime : copy.workspace
  const updated = Number.isFinite(Date.parse(updatedAt)) ? date(updatedAt) : copy.unknown
  return <li>
    <Button type="button" variant="ghost" className="home-action-row" onClick={event => open(target, event.currentTarget)}>
      <bdi title={title}>{title}</bdi>
      <bdi className="home-action-status" title={status}>{status || copy.unknown}</bdi>
      <span className="home-action-meta">
        <span>{kind}</span><span>{source}</span><bdi title={project}>{project}</bdi>
        <small title={updated}>{updated}</small>
      </span>
    </Button>
  </li>
}

function ActionGroup({ group, items, open }: { group: keyof HomeGroups; items: HomeItem[]; open: Open }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const Icon = icons[group]
  const Chevron = expanded ? ChevronUp : ChevronDown
  const toggle = expanded ? copy.collapse : copy.expand
  return <section data-group={group} aria-labelledby={id}>
    <div className="home-actions-heading">
      <h2 id={id}><Icon size={16} aria-hidden="true" />{copy[group]}<span className="count">{items.length}</span></h2>
      {items.length > limit && <Button type="button" variant="ghost" color="gray" size="1"
        aria-label={`${toggle} ${copy[group]}`} aria-controls={`${id}-list`} aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        {toggle}<Chevron size={14} aria-hidden="true" />
      </Button>}
    </div>
    <ul id={`${id}-list`}>
      {(expanded ? items : items.slice(0, limit)).map(item => <ActionRow key={item.key} item={item} open={open} />)}
    </ul>
  </section>
}

export function HomeActions({ groups, open, partial }: { groups: HomeGroups; open: Open; partial: boolean }) {
  const visible = order.filter(group => groups[group].length)
  if (!visible.length) return partial ? null : <p className="home-actions-empty">{copy.empty}</p>
  return <div className="home-actions">
    {visible.map(group => <ActionGroup key={group} group={group} items={groups[group]} open={open} />)}
  </div>
}
