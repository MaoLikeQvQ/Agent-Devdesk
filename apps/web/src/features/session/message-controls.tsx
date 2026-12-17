import { IconButton } from '@radix-ui/themes'
import { ArrowDown, Check, Copy } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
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

export function useMessageScroll(update: string) {
  const ref = useRef<HTMLDivElement>(null)
  const [following, setFollowing] = useState(true)
  const reduceMotion = useReducedMotion()
  const jump = () => {
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
    setFollowing(true)
  }
  useLayoutEffect(() => {
    const el = ref.current
    if (following && el) el.scrollTop = el.scrollHeight
  }, [update, following])
  const onScroll = () => {
    const el = ref.current
    if (el) setFollowing(el.scrollHeight - el.scrollTop - el.clientHeight < 48)
  }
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
  return { ref, onScroll, jump, control }
}
