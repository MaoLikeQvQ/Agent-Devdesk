import { Button, IconButton, Tooltip } from '@radix-ui/themes'
import { Archive, ArchiveRestore, ChevronRight } from 'lucide-react'
import { copy } from '../../shared/i18n/zh-CN'

type Session = { id: string; name: string; archived?: boolean }
type Props = { disabled: boolean; change: (id: string, archived: boolean) => void }

export function ArchiveButton({ session, disabled, change }: Props & { session: Session }) {
  return <Tooltip content={copy.archiveSession}>
    <IconButton type="button" variant="ghost" size="1" disabled={disabled}
      aria-label={copy.archiveLabel(session.name)} onClick={() => change(session.id, true)}>
      <Archive size={14} />
    </IconButton>
  </Tooltip>
}

export function ArchivedSessions({ sessions, disabled, change }: Props & { sessions: Session[] }) {
  const archived = sessions.filter(item => item.archived)
  if (!archived.length) return null
  return <details className="sidebar-archive">
    <summary><ChevronRight size={13} aria-hidden="true" />{copy.archivedSessions}</summary>
    {archived.map(item => <Tooltip key={item.id} content={copy.restoreSession}>
      <Button type="button" className="sidebar-row sidebar-session" variant="ghost" disabled={disabled}
        aria-label={copy.restoreLabel(item.name)} onClick={() => change(item.id, false)}>
        <ArchiveRestore size={14} /><span>{item.name}</span>
      </Button>
    </Tooltip>)}
  </details>
}
