export type ScrollPosition = Pick<HTMLElement, 'scrollTop' | 'clientHeight'>
type Viewport = ScrollPosition & Pick<HTMLElement, 'scrollHeight'>
export type ScrollChange = 'scroll' | 'update' | 'jump'

// null 表示用户正在回看，只有滚到底部或主动跳转才恢复跟随。
export function messageScrollTop(viewport: Viewport, lastBottom: ScrollPosition | null, change: ScrollChange) {
  if (change === 'update' && lastBottom === null) return null

  const { scrollTop, scrollHeight, clientHeight } = viewport
  const bottom = Math.max(0, scrollHeight - clientHeight)
  if (change === 'jump') return bottom

  // scrollTop 可以有小数，另外两个高度是整数。
  if (bottom - scrollTop < 1) return scrollTop
  if (!lastBottom) return null

  // WebKit 扩大视口时可能先对齐旧内容的底部，再重排表格并触发 ResizeObserver。
  const previousEnd = lastBottom.scrollTop + lastBottom.clientHeight
  if (clientHeight > lastBottom.clientHeight && Math.abs(scrollTop + clientHeight - previousEnd) < 1) return bottom

  // 新回复可能先于 scroll 事件到达。内容增长时，用户上翻才会让 scrollTop 变小。
  if (change === 'scroll' || scrollTop < lastBottom.scrollTop) return null
  return bottom
}
