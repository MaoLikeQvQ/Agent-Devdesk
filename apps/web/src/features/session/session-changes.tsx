import { IconButton, Popover, TextField, Tooltip } from '@radix-ui/themes'
import { Files, Search } from 'lucide-react'
import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { SessionEdits } from '@agent-devdesk/contracts/engine/session-edits.js'
import type { EngineProject } from '../../engine'
import { editCopy as t } from './session-edits-zh-CN'
import { FileLabel, OpenDiff } from './task-changes'

// Only the button moves to the header. Its data and diff panel still belong to the mounted chat.
const Slot = createContext<HTMLElement | null>(null)
const Mount = createContext<((element: HTMLElement | null) => void) | null>(null)

export function SessionChangeHost({ children }: { children: ReactNode }) {
  const [target, mount] = useState<HTMLElement | null>(null)
  return <Mount.Provider value={mount}><Slot.Provider value={target}>{children}</Slot.Provider></Mount.Provider>
}

export function SessionChangeSlot() {
  return <span className="session-change-slot" ref={useContext(Mount)} />
}

export function SessionChanges({ sessionId, project, files }: {
  sessionId: string; project?: EngineProject; files: SessionEdits['files']
}) {
  const target = useContext(Slot)
  const diff = useContext(OpenDiff)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const openingDiff = useRef(false)
  if (!target || !diff) return null
  const title = t.sessionDiff + t.count(files.length)
  const needle = search.trim().toLowerCase()
  const matches = needle ? files.filter(file => file.path.toLowerCase().includes(needle)) : files
  return createPortal(<Popover.Root open={open} onOpenChange={next => {
    if (next) { setSearch(''); openingDiff.current = false }
    setOpen(next)
  }}>
    <Tooltip content={title}>
      <Popover.Trigger>
        <IconButton type="button" ref={trigger} variant="ghost" className="session-change-trigger" aria-label={title}>
          <Files size={16} aria-hidden /><span className="workspace-panel-label">{t.changes} {files.length}</span>
        </IconButton>
      </Popover.Trigger>
    </Tooltip>
    {/* Unmount immediately: an exiting Radix layer would consume Escape in the newly focused diff. */}
    {open && <Popover.Content align="end" sideOffset={8} className="session-change-list" aria-label={title}
      onCloseAutoFocus={event => { if (openingDiff.current) event.preventDefault() }}>
      <strong>{title}</strong>
      <TextField.Root size="2" value={search} onChange={event => setSearch(event.target.value)}
        placeholder={t.filterChanges} aria-label={t.filterChanges}>
        <TextField.Slot><Search size={14} aria-hidden /></TextField.Slot>
      </TextField.Root>
      <div className="changed-files">
        {!matches.length && <small role="status">{t.noChangesFound}</small>}
        {matches.map(file => <button className="diff-link" type="button" key={file.path} title={file.path}
          onClick={() => {
            if (!trigger.current) return
            openingDiff.current = true
            setOpen(false)
            diff.open({ source: { sessionId, project }, path: file.path, trigger: trigger.current })
          }}><FileLabel file={file} /></button>)}
      </div>
    </Popover.Content>}
  </Popover.Root>, target)
}
