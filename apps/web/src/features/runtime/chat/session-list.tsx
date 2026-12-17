import { Button, IconButton, TextField, Tooltip } from '@radix-ui/themes'
import { Check, ChevronRight, Copy, LoaderCircle, Search } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ChatSession } from '@agent-devdesk/contracts/engine/contracts.js'
import { copy } from '../../../shared/i18n/zh-CN'
import { ArchiveButton, ArchivedSessions } from '../../workbench/session-archive'
import { runtime } from '../zh-CN'
import { chat } from './zh-CN'
import './chat.css'

type Props = {
  sessions: ChatSession[]
  active?: string
  busy: string[]
  onSession: (id: string) => void
  disabled?: boolean
  change?: (id: string, archived: boolean) => void
}

export function SessionList({ sessions, active, busy, onSession, change, disabled = false }: Props) {
  const [search, setSearch] = useState('')
  const [copied, setCopied] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(''), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  async function copyId(id: string) {
    setError('')
    try {
      await navigator.clipboard.writeText(id)
      setCopied(id)
    } catch {
      setError(copy.copyFailed + ' ' + id)
    }
  }

  const query = search.trim().toLowerCase()
  const matches = sessions.filter(item => !item.archived &&
    [item.name, item.taskId, item.id].some(value => value?.toLowerCase().includes(query)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return <>
    <TextField.Root size="1" type="search" aria-label={chat.search} placeholder={chat.search}
      autoFocus={!change} value={search} onChange={event => setSearch(event.target.value)}>
      <TextField.Slot><Search size={14} /></TextField.Slot>
    </TextField.Root>
    {error && <p role="alert" className="composer-error">{error}</p>}
    <div className="sidebar-session-list runtime-sessions">
      {!matches.length && query && <p>{chat.noSessions}</p>}
      {(['main', 'task'] as const).map(target => {
        const group = matches.filter(item => item.target === target)
        return group.length > 0 && <details key={target + Boolean(query)} open>
          <summary><ChevronRight size={13} />{chat.group[target]} · {group.length}</summary>
          {group.map(item => <div key={item.id} className="sidebar-project-line">
            <Button type="button" variant="ghost" className="sidebar-row sidebar-session"
              aria-current={item.id === active ? 'page' : undefined}
              onClick={() => onSession(item.id)} title={item.name}>
              <span>{item.name}{item.taskId && <code>{item.taskId}</code>}</span>
              {busy.includes(item.id) ? <LoaderCircle className="spinner" size={14} aria-label={copy.runningAgent} />
                : (item.pendingProposal || item.pendingQuestionId) && <small>{runtime.pending}</small>}
            </Button>
            <Tooltip content={copied === item.id ? copy.copied : chat.copyId(item.name)}>
              <IconButton type="button" size="1" variant="ghost" aria-label={chat.copyId(item.name)}
                onClick={() => void copyId(item.id)}>
                {copied === item.id ? <Check size={14} aria-label={copy.copied} /> : <Copy size={14} />}
              </IconButton>
            </Tooltip>
            {change && <ArchiveButton session={item} disabled={disabled} change={change} />}
          </div>)}
        </details>
      })}
      {change && !query && <ArchivedSessions sessions={sessions} disabled={disabled} change={change} />}
    </div>
  </>
}
