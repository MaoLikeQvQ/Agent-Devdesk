import { IconButton } from '@radix-ui/themes'
import { ArrowDown, Check, Copy } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { Component, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { copy } from '../../shared/i18n/zh-CN'
import { activityOpenMs } from './activity-disclosure'
import { CommandWorkspace, type CommandSource } from './command-trace'
import { messageScrollTop, preserveReadingPosition, traceScrollLimit, type ScrollChange, type ScrollPosition } from './message-scroll'

export const CopyMessage = memo(function CopyMessage({ text }: { text: string }) {
  const [label, setLabel] = useState('')
  const reduceMotion = useReducedMotion()
  const timerRef = useRef<number | null>(null)
  const copied = label === copy.copied

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])

  const handleCopy = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    navigator.clipboard.writeText(text).then(
      () => {
        setLabel(copy.copied)
        timerRef.current = window.setTimeout(() => {
          setLabel('')
          timerRef.current = null
        }, 1800)
      },
      () => setLabel(copy.copyFailed),
    )
  }

  return <IconButton type="button" size="1" variant="ghost" className="message-copy"
    data-copied={copied || undefined}
    aria-label={label || copy.copyMessage} title={label || copy.copyMessage}
    onBlur={() => { if (!copied) setLabel('') }}
    onClick={handleCopy}>
    <AnimatePresence mode="wait" initial={false}>
      <motion.span
        key={copied ? 'copied' : 'copy'}
        className="message-copy-icon"
        initial={reduceMotion ? false : { opacity: 0, scale: 0.72 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={reduceMotion ? undefined : { opacity: 0, scale: 0.72 }}
        transition={{ duration: reduceMotion ? 0 : 0.14 }}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </motion.span>
    </AnimatePresence>
  </IconButton>
})

type MessageViewportProps = {
  children: ReactNode
  commands: CommandSource
  viewport: HTMLDivElement | null
  bind: (node: HTMLDivElement | null) => void
  onScroll: () => void
  update: string
}

export class MessageViewport extends Component<MessageViewportProps> {
  // 流式回复替换成历史消息时，WebKit 可能在旧节点移除后把滚动位置截到顶部。
  // 在 DOM 更新前取当前位置，避免使用滞后于用户手势的上一次 scroll 事件。
  getSnapshotBeforeUpdate(previous: MessageViewportProps) {
    if (previous.update === this.props.update) return null
    return this.props.viewport?.scrollTop ?? null
  }

  componentDidUpdate(_previous: MessageViewportProps, _state: unknown, top: number | null) {
    const { viewport } = this.props
    if (viewport && top !== null && viewport.scrollTop < top) viewport.scrollTop = top
  }

  render() {
    const { bind, onScroll, children, commands } = this.props
    return <div className="conversation-scroll" ref={bind} onScroll={onScroll}>
      <div className="conversation-content"><CommandWorkspace {...commands}>{children}</CommandWorkspace></div>
    </div>
  }
}

export function useMessageScroll(update: string, targetId?: string) {
  const [viewport, bind] = useState<HTMLDivElement | null>(null)
  const [following, setFollowing] = useState(!targetId)
  const lastBottom = useRef<ScrollPosition | null>(targetId ? null : { scrollTop: 0, clientHeight: 0 })
  const opening = useRef<{ button: HTMLElement; limit: number; until: number } | null>(null)
  const reduceMotion = useReducedMotion()
  const syncScroll = useCallback((change: ScrollChange) => {
    if (!viewport) return
    const wasFollowing = lastBottom.current !== null
    const top = messageScrollTop(viewport, lastBottom.current, change)
    const trace = opening.current
    if (trace && (change === 'jump' || performance.now() >= trace.until ||
      !viewport.contains(trace.button) || trace.button.ariaExpanded !== 'true'))
      opening.current = null
    const limit = opening.current?.limit ?? Infinity
    const shouldFollow = top !== null && top < limit + 1
    if (top !== null && viewport.scrollTop !== top) viewport.scrollTop = Math.min(top, limit)
    if (!shouldFollow) opening.current = null
    lastBottom.current = shouldFollow ? { scrollTop: viewport.scrollTop, clientHeight: viewport.clientHeight } : null
    if (wasFollowing !== shouldFollow) setFollowing(shouldFollow)
  }, [viewport])
  const jump = () => syncScroll('jump')
  const follow = useCallback(() => syncScroll('update'), [syncScroll])
  const onScroll = useCallback(() => syncScroll('scroll'), [syncScroll])
  useLayoutEffect(follow, [update, follow])
  useLayoutEffect(() => {
    if (!viewport) return
    // 只响应用户主动展开。服务推送的新操作和自动展开仍正常跟随。
    const trackOpening = (event: MouseEvent) => {
      const button = event.target instanceof Element &&
        event.target.closest<HTMLElement>('.session-trace .activity-toggle[aria-expanded="false"]')
      if (!button || !lastBottom.current) return
      const space = viewport.getBoundingClientRect().bottom - button.getBoundingClientRect().bottom
      // 短记录可能完全放得下，展开结束后不能再限制后续回复或窗口缩放。
      opening.current = { button, limit: traceScrollLimit(viewport, space), until: performance.now() + activityOpenMs }
    }
    viewport.addEventListener('click', trackOpening, true)
    const restore = following ? undefined : preserveReadingPosition(viewport)
    // 分栏或输入框改变可视区域时，换行后的最后一条消息仍应可见。
    // 收起记录后内容恰好回到底部时，浏览器可能没有触发 scroll。
    const observer = new ResizeObserver(following ? follow : onScroll)
    observer.observe(viewport)
    // 文字换行、图表解码等真正改变内容高度时才跟随，不在每个增量后强制布局。
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
    return () => {
      observer.disconnect()
      restore?.()
      viewport.removeEventListener('click', trackOpening, true)
    }
  }, [viewport, following, follow, onScroll])
  useLayoutEffect(() => {
    if (!viewport || !targetId) return
    const target = document.getElementById(targetId)
    if (!target || !viewport.contains(target)) return
    target.scrollIntoView({ block: 'center' })
    onScroll()
  }, [viewport, targetId, onScroll])
  const control = <AnimatePresence>
    {!following && <motion.div
      className="jump-latest-wrap"
      initial={reduceMotion ? { opacity: 1 } : { opacity: 0, y: 6, scale: 0.92 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.92 }}
      transition={{ duration: reduceMotion ? 0 : 0.16, ease: 'easeOut' }}
    >
      <IconButton type="button" variant="surface" radius="full" className="jump-latest"
        aria-label={copy.jumpLatest} title={copy.jumpLatest} onClick={jump}><ArrowDown size={16} /></IconButton>
    </motion.div>}
  </AnimatePresence>
  return { list: { viewport, bind, onScroll, update }, jump, follow, control }
}
