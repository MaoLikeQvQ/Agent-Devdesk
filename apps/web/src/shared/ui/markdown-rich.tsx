import { ThemeContext } from '@radix-ui/themes'
import { Fragment, memo, useContext, useEffect, useRef, useState } from 'react'
import type { ThemedToken } from 'shiki/core'
import type { Components } from 'react-markdown'
import { MarkdownDiagram } from './markdown-diagram'

const Formula = memo(function Formula({ source, display = false }: { source: string; display?: boolean }) {
  const element = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    let current = true
    void Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([katex]) => {
      if (!current || !element.current) return
      katex.render(source, element.current, {
        displayMode: display, trust: false, throwOnError: true, maxSize: 25, maxExpand: 500,
      })
    }).catch(() => {
      if (current && element.current) element.current.textContent = source
    })
    return () => { current = false }
  }, [source, display])
  return <span className={display ? 'markdown-equation' : undefined} ref={element}>{source}</span>
})

const HighlightedCode = memo(function HighlightedCode({ source, language }: { source: string; language: string }) {
  const dark = useContext(ThemeContext)?.appearance === 'dark'
  const [lines, setLines] = useState<ThemedToken[][]>()
  useEffect(() => {
    let current = true
    setLines(undefined)
    void import('./markdown-highlight').then(module => module.highlight(source, language, dark))
      .then(result => { if (current) setLines(result) })
      .catch(() => { /* 语法包未加载时保留可复制的原文。 */ })
    return () => { current = false }
  }, [source, language, dark])
  return <pre><code>{lines ? lines.map((line, index) => <Fragment key={index}>
    {index > 0 && '\n'}{line.map(token => <span key={token.offset} style={{ color: token.color }}>{token.content}</span>)}
  </Fragment>) : source}</code></pre>
})

export const markdownComponents: Components = {
  a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
  img: ({ alt }) => <span>{alt}</span>,
  table: ({ node: _node, ...props }) => <div className="markdown-table-scroll"><table {...props} /></div>,
  code: ({ node: _node, className, children }) => className?.includes('math-inline')
    ? <Formula source={String(children)} />
    : <code className={className}>{children}</code>,
  pre: ({ node, children }) => {
    const code = node?.children[0]
    if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>
    const text = code.children[0]
    const classes = code.properties.className
    const language = Array.isArray(classes)
      ? classes.map(String).find(name => name.startsWith('language-'))?.slice('language-'.length).toLowerCase()
      : undefined
    if (text?.type !== 'text' || !language) return <pre>{children}</pre>
    const source = text.value.replace(/\n$/, '')
    if (language === 'mermaid') return <MarkdownDiagram key={source} source={source} />
    if (language === 'math') return <Formula key={source} source={source} display />
    if (language === 'text' || language === 'plaintext' || source.length > 50000) return <pre>{children}</pre>
    return <HighlightedCode key={source} language={language} source={source} />
  },
}
