export type ScrollPosition = Pick<HTMLElement, 'scrollTop' | 'clientHeight'>
type Viewport = ScrollPosition & Pick<HTMLElement, 'scrollHeight'>
export type ScrollChange = 'scroll' | 'update' | 'jump'

// 展开长记录时保留标题的位置。按钮贴近底部时，只上移到能看到前几条记录。
export function traceScrollLimit(viewport: ScrollPosition, spaceBelow: number) {
  const reveal = Math.min(150, viewport.clientHeight * 0.4)
  return viewport.scrollTop + Math.max(0, reveal - spaceBelow)
}

// 回看时，前面的消息换行会改变当前文字对应的 scrollTop。记录可见行中的
// 一个字符，即使一整条长回复超过一屏，也能在分栏变宽或变窄后找到同一行。
function readingPosition(viewport: HTMLElement) {
  if (viewport.scrollTop <= 0) return
  const box = viewport.getBoundingClientRect()
  const x = box.left + box.width / 2
  for (const offset of [12, 40, 68]) {
    const y = box.top + offset
    if (y >= box.bottom) break
    const caret = document.caretPositionFromPoint?.(x, y)
    const range = caret ? document.createRange() : document.caretRangeFromPoint?.(x, y)
    if (caret && range) {
      range.setStart(caret.offsetNode, caret.offset)
      range.collapse(true)
    }
    if (!range || range.startContainer.nodeType !== Node.TEXT_NODE || !viewport.contains(range.startContainer)) continue
    const rect = range.getBoundingClientRect()
    if (rect.height) return { range, top: rect.top - box.top }
  }
}

export function preserveReadingPosition(viewport: HTMLElement) {
  let anchor = readingPosition(viewport)
  let width = viewport.clientWidth
  let top = viewport.scrollTop
  const onScroll = () => {
    // 跳过下方位置校正触发的滚动，连续拖动期间始终跟踪同一个字符。
    if (viewport.scrollTop === top || viewport.clientWidth !== width) return
    top = viewport.scrollTop
    anchor = readingPosition(viewport)
  }
  const observer = new ResizeObserver(() => {
    if (!viewport.clientWidth) return
    // 内容在上方展开或图片加载时，宽度不变也要保护阅读行。
    // 用户滚动事件尚未送达时，不用旧锚点抵消这次滚动。
    if (viewport.clientWidth === width && viewport.scrollTop !== top) {
      onScroll()
      return
    }
    width = viewport.clientWidth
    if (anchor && viewport.contains(anchor.range.startContainer)) {
      const rect = anchor.range.getBoundingClientRect()
      if (rect.height) {
        const shift = rect.top - viewport.getBoundingClientRect().top - anchor.top
        if (Math.abs(shift) >= 1) viewport.scrollTop += shift
        top = viewport.scrollTop
        return
      }
    }
    anchor = readingPosition(viewport)
  })
  observer.observe(viewport)
  if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
  viewport.addEventListener('scroll', onScroll)
  return () => {
    observer.disconnect()
    viewport.removeEventListener('scroll', onScroll)
  }
}

// null 表示用户正在回看，只有滚到底部或主动跳转才恢复跟随。
export function messageScrollTop(viewport: Viewport, lastBottom: ScrollPosition | null, change: ScrollChange) {
  if (change === 'update' && lastBottom === null) return null

  const { scrollTop, scrollHeight, clientHeight } = viewport
  const bottom = Math.max(0, scrollHeight - clientHeight)
  if (change === 'jump') return bottom

  // scrollTop 可以有小数，另外两个高度是整数。
  if (bottom - scrollTop < 1) return scrollTop
  if (!lastBottom) return null

  // 连续换行时，上一次跟随产生的 scroll 可能在下一次布局之后才送达。
  if (scrollTop === lastBottom.scrollTop) return bottom

  // WebKit 扩大视口时可能先对齐旧内容的底部，再重排表格并触发 ResizeObserver。
  const previousEnd = lastBottom.scrollTop + lastBottom.clientHeight
  if (clientHeight > lastBottom.clientHeight && Math.abs(scrollTop + clientHeight - previousEnd) < 1) return bottom

  // 新回复可能先于 scroll 事件到达。内容增长时，用户上翻才会让 scrollTop 变小。
  if (change === 'scroll' || scrollTop < lastBottom.scrollTop) return null
  return bottom
}
