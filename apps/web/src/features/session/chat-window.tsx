import { useState, type ReactNode } from 'react'
import { ConversationDivider } from './conversation-divider'
import { copy } from '../../shared/i18n/zh-CN'

export function ChatWindow({ children, board, review }: { children: ReactNode; board?: ReactNode; review?: ReactNode }) {
  const boardWidth = useState(34)
  const proposalWidth = useState(50)
  const [width, setWidth] = review ? proposalWidth : boardWidth
  const panel = review ?? board
  const columns = `max(284px, var(--drag-width, ${width}%)) 1px minmax(0, 1fr)`
  return <div className="chat-window" data-split={!!panel} style={panel ? { gridTemplateColumns: columns } : undefined}>
    {children}
    {panel && <>
      <ConversationDivider className="chat-divider" label={copy.resizeChat} width={width}
        min={25} max={60} initial={review ? 50 : 34} onChange={setWidth} />
      <section className={review ? 'chat-board proposal-pane' : 'chat-board'} aria-label={review ? copy.proposalDetails : copy.taskBoard}>{panel}</section>
    </>}
  </div>
}
