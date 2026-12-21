import { useLayoutEffect, useRef, type PointerEvent } from 'react'

type DividerProps = {
  className: string
  label: string
  width: number
  min: number
  max: number
  initial: number
  onChange: (width: number) => void
}

export function ConversationDivider({ className, label, width, min, max, initial, onChange }: DividerProps) {
  const drag = useRef<{ grid: HTMLElement; x: number; pane: number; total: number } | null>(null)
  const clamp = (value: number) => Math.min(max, Math.max(min, value))

  // 分栏在拖动中关闭时，分隔条收不到 lostpointercapture。
  useLayoutEffect(() => () => {
    drag.current?.grid.style.removeProperty('--drag-width')
  }, [])

  function move(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    const grip = event.currentTarget
    if (!start || !grip.hasPointerCapture(event.pointerId)) return
    const delta = event.clientX - start.x
    const percent = (start.pane + delta) * 100 / start.total
    const next = delta === 0 ? width : clamp(Number(percent.toFixed(2)))
    // 拖动期间只更新网格列宽，松手后再提交比例。
    start.grid.style.setProperty('--drag-width', next + '%')
    grip.setAttribute('aria-valuenow', String(next))
    return next
  }

  return <div className={className} role="separator" aria-label={label} tabIndex={0}
    aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return
      // WebKit 捕获指针后仍会从分隔条开始选择沿途的消息文字。
      event.preventDefault()
      const grip = event.currentTarget
      const grid = grip.parentElement!
      const total = grid.getBoundingClientRect().width
      const pane = grip.previousElementSibling?.getBoundingClientRect().width ?? total * width / 100
      drag.current = { grid, x: event.clientX, pane, total }
      grip.setPointerCapture(event.pointerId)
    }}
    onPointerMove={move}
    onPointerUp={event => {
      const next = move(event)
      if (next !== undefined) onChange(next)
    }}
    onLostPointerCapture={event => {
      drag.current?.grid.style.removeProperty('--drag-width')
      drag.current = null
      event.currentTarget.setAttribute('aria-valuenow', String(width))
    }}
    onDoubleClick={() => onChange(initial)}
    onKeyDown={event => {
      const next = { ArrowLeft: width - 2, ArrowRight: width + 2, Home: min, End: max, Enter: initial }[event.key]
      if (next === undefined) return
      event.preventDefault()
      onChange(clamp(next))
    }} />
}
