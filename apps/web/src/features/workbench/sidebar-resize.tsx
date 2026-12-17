import { useEffect, useRef, useState, type ReactNode } from 'react'
import { copy } from '../../shared/i18n/zh-CN'

const storageKey = 'agent-devdesk-sidebar-width'
const minimum = 220
const initial = 256

function maximumWidth() {
  return Math.max(minimum, Math.min(420, window.innerWidth - 480))
}

function readWidth() {
  try {
    const width = Number(localStorage.getItem(storageKey))
    if (width >= minimum && width <= 420) return width
  } catch { /* Storage may be unavailable in a webview. */ }
  return initial
}

export function SidebarResize({ children }: { children: ReactNode }) {
  const [preferred, setPreferred] = useState(readWidth)
  const [maximum, setMaximum] = useState(maximumWidth)
  const drag = useRef<{ x: number; width: number; previous: number } | null>(null)
  const width = Math.min(preferred, maximum)

  useEffect(() => {
    const resize = () => setMaximum(maximumWidth())
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  function clamp(value: number) {
    return Math.min(maximum, Math.max(minimum, Math.round(value)))
  }

  function commit(value: number) {
    setPreferred(value)
    try { localStorage.setItem(storageKey, String(value)) }
    catch { /* Resizing still works without persistence. */ }
  }

  return <div className="sidebar-width" style={{ width }}>
    {children}
    <div className="sidebar-resize" role="separator" tabIndex={0} aria-orientation="vertical"
      aria-label={copy.resizeSidebar} aria-controls="project-sidebar" title={copy.resizeHint}
      aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={width}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, width, previous: preferred }
      }}
      onPointerMove={(event) => {
        const start = drag.current
        if (start && event.currentTarget.hasPointerCapture(event.pointerId)) {
          setPreferred(clamp(start.width + event.clientX - start.x))
        }
      }}
      onPointerUp={(event) => {
        const start = drag.current
        if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return
        drag.current = null
        if (event.clientX !== start.x) commit(clamp(start.width + event.clientX - start.x))
        else setPreferred(start.previous)
      }}
      onLostPointerCapture={() => {
        if (drag.current) setPreferred(drag.current.previous)
        drag.current = null
      }}
      onDoubleClick={() => commit(initial)}
      onKeyDown={(event) => {
        switch (event.key) {
          case 'ArrowLeft': commit(clamp(width - 12)); break
          case 'ArrowRight': commit(clamp(width + 12)); break
          case 'Home': commit(minimum); break
          case 'End': commit(maximum); break
          case 'Enter': commit(initial); break
          default: return
        }
        event.preventDefault()
      }} />
  </div>
}
