import type { Root } from 'hast'
import { useReducedMotion } from 'motion/react'
import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Markdown, { type Components } from 'react-markdown'
import { advanceMarkdown, markdownPlugins, nextVisibleText, plainParagraph, type MarkdownStream } from './markdown-stream'
import { markdownComponents } from './markdown-rich'
import { ReplyFiles, ReplyLink, replyLinks } from './reply-links'

// 只对新增的正文淡入，避免重新播放整段动画，或把代码、表格拆成大量字符节点。
function fadeSuffix(start: number) {
  return () => (tree: Root) => {
    const paragraph = tree.children.at(-1)
    if (paragraph?.type !== 'element' || paragraph.tagName !== 'p') return
    const last = paragraph.children.at(-1)
    if (last?.type !== 'text' || last.position?.start.offset === undefined) return
    const offset = Math.max(0, start - last.position.start.offset)
    const suffix = last.value.slice(offset)
    if (!suffix.trim()) return
    last.value = last.value.slice(0, offset)
    paragraph.children.push({
      type: 'element', tagName: 'span', properties: { 'data-arrival': start },
      children: [{ type: 'text', value: suffix }],
    })
  }
}

const streamingComponents: Components = {
  ...markdownComponents,
  span: ({ node, children }) => <span key={String(node?.properties['data-arrival'])} className="markdown-arrival">{children}</span>,
  pre: ({ children }) => <pre>{children}</pre>,
}
const InReply = createContext(false)
const replyComponents = { ...markdownComponents, a: ReplyLink }
const streamingReplyComponents = { ...streamingComponents, a: ReplyLink }

const Block = memo(function Block({ text, active, fade }: { text: string; active?: boolean; fade?: number }) {
  const reply = useContext(InReply)
  const files = useContext(ReplyFiles)
  const plain = active && plainParagraph(text)
  if (plain) {
    const offset = fade === undefined ? plain.length : Math.max(0, fade - text.indexOf(plain))
    return <p>{plain.slice(0, offset)}{offset < plain.length &&
      <span key={fade} className="markdown-arrival">{plain.slice(offset)}</span>}</p>
  }
  const plugins = fade === undefined ? [] : [fadeSuffix(fade)]
  if (reply) plugins.push(replyLinks(files?.root))
  const components = reply ? (active ? streamingReplyComponents : replyComponents)
    : active ? streamingComponents : markdownComponents
  return <Markdown remarkPlugins={markdownPlugins} rehypePlugins={plugins} components={components}>{text}</Markdown>
})

function usePacedText(source: string, immediate: boolean) {
  const [shown, show] = useState(source)
  const current = useRef(source)
  const target = useRef(source)
  const frame = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    target.current = source
    if (immediate || nextVisibleText(current.current, source, 5) === source) {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current)
      frame.current = undefined
      current.current = source
      show(source)
      return
    }
    if (frame.current !== undefined) return
    const deadline = performance.now() + 80
    const advance = (now: number) => {
      const next = nextVisibleText(current.current, target.current, Math.ceil((deadline - now) / 16))
      current.current = next
      show(next)
      frame.current = next === target.current ? undefined : requestAnimationFrame(advance)
    }
    advance(performance.now())
  }, [source, immediate])
  useLayoutEffect(() => () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    frame.current = undefined
  }, [])
  return shown
}

const StreamingBlocks = memo(function StreamingBlocks({ shown, reduced }: { shown: string; reduced: boolean }) {
  const previous = useRef<MarkdownStream | undefined>(undefined)
  const stream = useMemo(() => advanceMarkdown(shown, previous.current), [shown])
  const { settled, tail, openCode } = stream
  const old = previous.current?.source
  const fade = !reduced && old && shown.startsWith(old) && shown.length - old.length <= 256
    ? Math.max(0, old.length - tail.start) : undefined
  useLayoutEffect(() => { previous.current = stream }, [stream])
  const closed = /\n {0,3}(?:`{3,}|~{3,}|[$]{2,})\s*$/.test(tail.text)
  const fixed = useMemo(() => settled.map(block => <Block key={block.start} text={block.text} />), [settled])
  // 闭合围栏后追加空行不改变内容，复用图表、滚动位置和正在打开的查看器。
  const current = openCode !== undefined ? <pre key={tail.start}><code>{openCode}</code></pre> :
    closed ? <Block key={tail.start} text={tail.text.trimEnd()} /> :
      <Block key={tail.start} text={tail.text} active fade={fade} />
  return [...fixed, current]
})

function StreamingBody({ source }: { source: string }) {
  const reduced = !!useReducedMotion()
  const shown = usePacedText(source, reduced)
  return <StreamingBlocks shown={shown} reduced={reduced} />
}

export const MarkdownBody = memo(function MarkdownBody({ children, streaming = false, reply = false }: {
  children: string
  streaming?: boolean
  reply?: boolean
}) {
  // 静态内容全篇解析，恢复跨块的脚注、引用链接等文档级语义。
  return <div className="markdown"><InReply.Provider value={reply}>
    {streaming ? <StreamingBody source={children} /> : <Block text={children} />}
  </InReply.Provider></div>
})
