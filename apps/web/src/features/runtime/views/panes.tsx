import { useState, type ReactNode } from 'react'
import { ConversationDivider } from '../../session/conversation-divider'
import { work } from '../zh-CN'

export function Panes({ projectId, conversation, children }: {
  projectId: string; conversation?: ReactNode; children?: ReactNode
}) {
  const key = 'agent-devdesk:panes:' + projectId
  const [width, set] = useState(() => {
    try { return Math.min(65, Math.max(35, Number(localStorage.getItem(key)) || 48)) } catch { return 48 }
  })
  function resize(value: number) {
    set(value)
    try { localStorage.setItem(key, String(value)) } catch { /* Retain the current layout in memory. */ }
  }
  const split = !!(conversation && children)
  const columns = `var(--drag-width, ${width}%) 7px minmax(0, 1fr)`
  return <div className="project-panes" style={{ gridTemplateColumns: split ? columns : 'minmax(0,1fr)' }}>
    {conversation && <div key="chat" className="project-pane">{conversation}</div>}
    {split && <ConversationDivider className="project-grip" label={work.resize} width={width}
      min={35} max={65} initial={48} onChange={resize} />}
    {children && <div key="work" className="project-pane">{children}</div>}
  </div>
}
