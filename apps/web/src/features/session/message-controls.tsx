import { IconButton } from '@radix-ui/themes'
import { ArrowDown, Check, Copy } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { copy } from '../../shared/i18n/zh-CN'

export function CopyMessage({ text }: { text: string }) {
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
}

export function useMessageScroll(update: string, targetId?: string) {
  const [viewport, ref] = useState<HTMLDivElement | null>(null)
  const [following, setFollowing] = useState(!targetId)
  const reduceMotion = useReducedMotion()
  const jump = () => {
    if (viewport) viewport.scrollTop = viewport.scrollHeight
    setFollowing(true)
  }
  const follow = useCallback(() => {
    if (following && viewport) viewport.scrollTop = viewport.scrollHeight
  }, [following, viewport])
  useLayoutEffect(follow, [update, follow])
  useLayoutEffect(() => {
    if (!viewport || !following) return
    // 分栏或输入框改变可视区域时，换行后的最后一条消息仍应可见。
    const observer = new ResizeObserver(follow)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [viewport, following, follow])
  const onScroll = useCallback(() => {
    if (viewport) setFollowing(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 48)
  }, [viewport])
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
  return { ref, onScroll, jump, follow, control }
}
