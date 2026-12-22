import { isValidElement, useState, type ReactNode } from 'react'
import { ConversationDivider } from './conversation-divider'
import { OpenDiff, useDiffPanel } from './task-changes'
import { copy } from '../../shared/i18n/zh-CN'

export function ChatWindow({ children, board, review }: { children: ReactNode; board?: ReactNode; review?: ReactNode }) {
  const boardWidth = useState(34)
  const proposalWidth = useState(50)
  const diff = useDiffPanel(review ? true : isValidElement(board) ? board.type : undefined)
  const wide = !!(diff.panel || review)
  const [width, setWidth] = wide ? proposalWidth : boardWidth
  const panel = review ?? board
  const split = !!(diff.panel || panel)
  const columns = `max(284px, var(--drag-width, ${width}%)) 1px minmax(0, 1fr)`
  return <div className="chat-window" data-split={split} style={split ? { gridTemplateColumns: columns } : undefined}>
    <OpenDiff.Provider value={diff.control}>{children}</OpenDiff.Provider>
    {split && <>
      <ConversationDivider className="chat-divider" label={copy.resizeChat} width={width}
        min={25} max={60} initial={wide ? 50 : 34} onChange={setWidth} />
      {diff.panel}
      {panel && <section hidden={!!diff.panel} className={review ? 'chat-board proposal-pane' : 'chat-board'} aria-label={review ? copy.proposalDetails : copy.taskBoard}>{panel}</section>}
    </>}
  </div>
}
