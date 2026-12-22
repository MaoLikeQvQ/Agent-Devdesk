import { IconButton } from '@radix-ui/themes'
import { ArrowUp, Search, Square, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { copy } from '../../shared/i18n/zh-CN'
import { t } from '../runtime/knowledge/zh-CN'
import { ConnectingOrb } from './connecting-orb'
import { graphLayout, type GraphNode, type graphLinks } from './graph'

type CanvasProps = {
  nodes: GraphNode[]
  links: ReturnType<typeof graphLinks>
  selectedId?: string | null
  matches?: Set<string> | null
  select: (id: string) => void
  clear?: () => void
  empty?: ReactNode
  showAll?: () => void
}

export function GraphCanvas({ nodes, links, selectedId, matches, select, clear, empty, showAll }: CanvasProps) {
  const canvas = useRef<HTMLDivElement>(null)
  const [size, resize] = useState({ width: 0, height: 0 })
  const [hovered, hover] = useState<string>()
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      resize({ width: Math.floor(entry.contentRect.width), height: Math.floor(entry.contentRect.height) })
    })
    observer.observe(canvas.current!)
    return () => observer.disconnect()
  }, [])
  const { width, height } = size
  const showOverflow = !!showAll
  const { cx, cy, inner, outer, positions, labelWidth, hiddenCount } = useMemo(
    () => graphLayout(nodes, width, height, { selectedId, matches, showOverflow }),
    [nodes, width, height, selectedId, matches, showOverflow],
  )
  const focusId = hovered ?? selectedId
  const neighbors = focusId && links.neighbors.get(focusId)
  return <div ref={canvas} className="knowledge-orb-canvas" onClick={e => { if (e.target === e.currentTarget) clear?.() }}>
    {width > 0 && height > 0 && <>
      <svg className="knowledge-svg" aria-hidden="true">
        <ellipse cx={cx} cy={cy} {...inner} className="orb-ring orb-ring-long" />
        <ellipse cx={cx} cy={cy} {...outer} className="orb-ring orb-ring-short" />
        {Array.from(positions, ([id, pos]) => <line key={id} x1={cx} y1={cy} x2={pos.x} y2={pos.y}
          className={'orb-hub-line' + (focusId === id ? ' is-focused' : '')} />)}
        {links.edges.map(({ from, to }) => {
          const a = positions.get(from)
          const b = positions.get(to)
          if (!a || !b) return null
          const mx = (a.x + b.x) * 0.39 + cx * 0.22
          const my = (a.y + b.y) * 0.39 + cy * 0.22
          return <path key={from + ':' + to} d={`M ${a.x} ${a.y} Q ${mx} ${my} ${b.x} ${b.y}`}
            className={'orb-link-edge' + (focusId === from || focusId === to ? ' is-focused' : '')} />
        })}
      </svg>
      <div className="orb-center-hub" style={hiddenCount > 0 && showAll ? { top: cy } : undefined}><ConnectingOrb size={376} /></div>
      {nodes.map(({ entry, horizon }) => {
        const pos = positions.get(entry.id)
        if (!pos) return null
        const selected = selectedId === entry.id
        const matched = matches?.has(entry.id)
        const connected = matched || focusId === entry.id || (neighbors && neighbors.some(n => n.node.entry.id === entry.id))
        const muted = !entry.enabled || (matches && !matched && !selected)
        const count = links.neighbors.get(entry.id)?.length
        return <button type="button" key={entry.id} title={entry.title}
          className={'orb-node orb-' + horizon + (selected ? ' is-selected' : '') + (connected ? ' is-connected' : '') + (muted ? ' is-muted' : '')}
          style={{ left: pos.x, top: pos.y, maxWidth: labelWidth }}
          onMouseEnter={() => hover(entry.id)} onMouseLeave={() => hover(undefined)}
          onFocus={() => hover(entry.id)} onBlur={() => hover(undefined)}
          onClick={() => select(entry.id)}>
          <span className="orb-node-dot" aria-hidden="true" />
          <span className="orb-node-label">{entry.title}</span>
          {!!count && <small className="count" aria-hidden="true">{count}</small>}
        </button>
      })}
      {hiddenCount > 0 && showAll && <button type="button" className="orb-overflow" onClick={showAll}>
        {t.moreNodes(hiddenCount)}
      </button>}
      {empty && <div className="orb-floating-hint">{empty}</div>}
    </>}
  </div>
}

export function GraphLegend() {
  return <div className="orb-canvas-legend">
    <span><i className="dot-long" />{copy.longTermMemory}</span>
    <span><i className="dot-short" />{copy.shortTermMemory}</span>
  </div>
}

type QueryProps = {
  inputRef?: RefObject<HTMLInputElement | null>
  value: string
  change: (value: string) => void
  submit: () => void
  placeholder: string
  action: string
  cancel?: () => void
  composing?: (value: boolean) => void
  disabled?: boolean
  children?: ReactNode
}

export function GraphQuery({ inputRef, value, change, submit, placeholder, action, cancel, composing, disabled, children }: QueryProps) {
  const fallback = useRef<HTMLInputElement>(null)
  const input = inputRef ?? fallback
  const inComposition = useRef(false)
  function composition(active: boolean) {
    inComposition.current = active
    composing?.(active)
  }
  return <div className="knowledge-query-dock">
    {children}
    <form className="knowledge-query-box" onSubmit={event => {
      event.preventDefault()
      if (!inComposition.current && !disabled && !cancel && value.trim()) submit()
    }}>
      <Search size={17} className="knowledge-query-icon" aria-hidden="true" />
      <input ref={input} type="text" className="knowledge-query-input" aria-label={placeholder} placeholder={placeholder}
        value={value} maxLength={500} onChange={e => change(e.target.value)}
        onCompositionStart={() => composition(true)} onCompositionEnd={() => composition(false)}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault()
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) change('')
        }} />
      {value && <IconButton type="button" size="1" variant="ghost" color="gray" className="knowledge-query-clear"
        aria-label={t.clearSearch} onClick={() => { change(''); input.current?.focus() }}><X size={14} /></IconButton>}
      {cancel ? <IconButton type="button" radius="full" className="knowledge-query-submit" onClick={cancel}
        title={t.stop} aria-label={t.stop}><Square size={14} /></IconButton> :
        <IconButton type="submit" radius="full" className="knowledge-query-submit" title={action} aria-label={action}
          disabled={disabled || !value.trim()}><ArrowUp size={16} /></IconButton>}
    </form>
  </div>
}
