import { useRef, useState, type ReactNode } from 'react'
import { work } from '../zh-CN'

export function Panes({ projectId, conversation, children }: {
  projectId: string; conversation?: ReactNode; children?: ReactNode
}) {
  const key = 'agent-devdesk:panes:' + projectId
  const root = useRef<HTMLDivElement>(null)
  const clamp = (value: number) => Math.min(65, Math.max(35, Math.round(value)))
  const [width, set] = useState(() => {
    try { return clamp(Number(localStorage.getItem(key)) || 48) } catch { return 48 }
  })
  function resize(value: number) {
    set(clamp(value))
    try { localStorage.setItem(key, String(clamp(value))) } catch { /* Retain the current layout in memory. */ }
  }
  const split = !!(conversation && children)
  return <div ref={root} className="project-panes" style={{ gridTemplateColumns: split ? width + '% 7px minmax(0,1fr)' : 'minmax(0,1fr)' }}>
    {conversation && <div key="chat" className="project-pane">{conversation}</div>}
    {split && <div className="project-grip" role="separator" aria-label={work.resize} tabIndex={0}
      aria-valuemin={35} aria-valuemax={65} aria-valuenow={width} aria-orientation="vertical"
      onPointerDown={e => {if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId)}}
      onPointerMove={e => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
        const box = root.current!.getBoundingClientRect()
        set(clamp((e.clientX - box.left) * 100 / box.width))
      }}
      onPointerUp={() => resize(width)}
      onDoubleClick={() => resize(48)}
      onKeyDown={e => {
        const next = {ArrowLeft: width-2, ArrowRight: width+2, Home:35, End:65, Enter:48}[e.key]
        if (next !== undefined) {e.preventDefault(); resize(next)}
      }} />}
    {children && <div key="work" className="project-pane">{children}</div>}
  </div>
}
