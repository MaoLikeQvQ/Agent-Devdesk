import { useState, type ReactNode } from 'react'
import { copy } from '../../shared/i18n/zh-CN'

export function ChatWindow({ children, board }: { children: ReactNode; board?: ReactNode }) {
  const [width, setWidth] = useState(34)
  const resize = (next: number) => setWidth(Math.min(60, Math.max(25, Math.round(next))))
  return <div className="chat-window" data-split={!!board} style={board ? { gridTemplateColumns: 'max(284px, ' + width + '%) 1px minmax(0, 1fr)' } : undefined}>
    {children}
    {board && <>
      <div className="chat-divider" role="separator" aria-orientation="vertical" aria-label={copy.resizeChat} tabIndex={0}
        aria-valuemin={25} aria-valuemax={60} aria-valuenow={width}
        onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId) }}
        onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          const box = event.currentTarget.parentElement!.getBoundingClientRect()
          resize((event.clientX - box.left) * 100 / box.width)
        }} onDoubleClick={() => resize(34)} onKeyDown={event => {
          if (event.key === 'ArrowLeft') resize(width - 2)
          else if (event.key === 'ArrowRight') resize(width + 2)
          else if (event.key === 'Enter') resize(34)
          else return
          event.preventDefault()
        }} />
      <section className="chat-board" aria-label={copy.taskBoard}>{board}</section>
    </>}
  </div>
}
