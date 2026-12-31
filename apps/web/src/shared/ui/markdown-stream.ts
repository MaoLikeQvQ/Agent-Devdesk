import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

export const markdownPlugins = [remarkGfm, remarkMath]
const grammar = unified().use(remarkParse).use(markdownPlugins).freeze()

type Block = { start: number; text: string }
export type MarkdownStream = {
  source: string
  settled: Block[]
  tail: Block
  openCode?: string
}

function openFence(text: string) {
  const opening = /^(?:[ \t]*\r?\n)* {0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n/.exec(text)
  if (!opening || (opening[1][0] === '`' && opening[2].includes('`'))) return
  const body = text.slice(opening[0].length)
  const end = new RegExp('^ {0,3}' + opening[1][0] + '{' + opening[1].length + ',}[ \\t]*\\r?$', 'm')
  if (!end.test(body)) return body
}

// 只在出现新行时询问同一套 Markdown 语法哪里能安全分块。
// 不能直接按空行切分，列表、引文、代码和数学公式都可能包含空行。
export function advanceMarkdown(source: string, previous?: MarkdownStream): MarkdownStream {
  const prior = previous && source.startsWith(previous.source) ? previous : undefined
  if (prior?.source === source) return prior
  const settled = prior?.settled ?? []
  const start = prior?.tail.start ?? 0
  const text = source.slice(start)
  const tail = { start, text }
  const openCode = openFence(text)
  if (openCode !== undefined) return { source, settled, tail, openCode }

  const added = source.slice(prior?.source.length ?? 0)
  if (prior && !added.includes('\n') && !/\n[ \t]*$/.test(prior.tail.text)) {
    return { source, settled, tail }
  }
  const nodes = grammar.parse(text).children
  const cut = nodes.at(-2)?.position?.end.offset
  if (!cut) return { source, settled, tail }
  const rest = text.slice(cut)
  return {
    source,
    settled: [...settled, { start, text: text.slice(0, cut) }],
    tail: { start: start + cut, text: rest },
    openCode: openFence(rest),
  }
}

// 只放行不会触发 Markdown、GFM 自动链接或实体转换的单行正文。
// 分块后的尾部可能带有前一段留下的换行。
export function plainParagraph(text: string) {
  const body = text.replace(/^(?:\r?\n)+/, '')
  if (/^[\p{L}\p{N}，。！？、：；“”（）《》][\p{L}\p{N}\p{M} ，。！？、：；“”（）《》]*$/u.test(body)) {
    return body.trimEnd()
  }
}

// 大快照、重试和正常的小增量直接显示。仅将短时突发内容摊到几帧，
// 即使持续积压也在截止时间追上最新文本，不能按固定打字速度拖延回答。
export function nextVisibleText(shown: string, target: string, framesLeft: number) {
  const pending = target.length - shown.length
  if (pending <= 4 || pending > 256 || framesLeft <= 1 || !target.startsWith(shown)) return target
  const count = Math.max(4, Math.ceil(pending / framesLeft))
  const rest = target.slice(shown.length)
  // 不人为拆开表格行、围栏或多行增量，避免为中间状态重复解析整块。
  if (/[\r\n|`~]/.test(rest)) return target
  for (const part of graphemes.segment(rest)) {
    const end = part.index + part.segment.length
    if (end >= count) return shown + rest.slice(0, end)
  }
  return target
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
