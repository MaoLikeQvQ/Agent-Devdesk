import type { Element, ElementContent, Root } from 'hast'
import { createContext, useContext } from 'react'
import type { Components } from 'react-markdown'
import { copy } from '../i18n/zh-CN'
import { fileReference, splitFileReferences, type FileReference } from './reply-references'

export const ReplyFiles = createContext<{
  root: string
  open: (file: FileReference, trigger: HTMLButtonElement) => void
} | null>(null)

function link(file: FileReference, children: ElementContent[]): Element {
  return {
    type: 'element', tagName: 'a', children,
    properties: { 'data-file': file.path, 'data-line': file.line, 'data-column': file.column },
  }
}

// 只在回复的可见正文上识别引用。保留 Markdown 的代码块、公式和已有链接边界。
export function replyLinks(root?: string) {
  function visit(node: Element): Element {
    if (node.tagName === 'pre') return node
    if (node.tagName === 'a' || node.tagName === 'img') {
      const target = String(node.properties.href ?? node.properties.src ?? '')
      if (node.tagName === 'a' && target.startsWith('#')) return node
      const children: ElementContent[] = node.tagName === 'img'
        ? [{ type: 'text', value: String(node.properties.alt || (target.length <= 4096 ? target : '')) }] : node.children
      const file = root && fileReference(target, root)
      if (file) return link(file, children)
      if (/^(?:https?:\/\/|mailto:)/i.test(target))
        return { type: 'element', tagName: 'a', properties: { href: target }, children }
      return { type: 'element', tagName: 'span', properties: {}, children }
    }
    if (node.tagName === 'code') {
      const child = node.children[0]
      if (node.properties.className || node.children.length !== 1 || child?.type !== 'text') return node
      const file = root && fileReference(child.value, root)
      if (file) return link(file, [node])
      if (/^https?:\/\/\S+$/i.test(child.value))
        return { type: 'element', tagName: 'a', properties: { href: child.value }, children: [node] }
      return node
    }
    node.children = node.children.flatMap((child): ElementContent[] => {
      if (child.type === 'element') return [visit(child)]
      if (child.type !== 'text' || !root) return [child]
      return splitFileReferences(child.value, root).map(part => typeof part === 'string'
        ? { type: 'text', value: part } : link(part.file, [{ type: 'text', value: part.label }]))
    })
    return node
  }
  return () => (tree: Root) => {
    for (const child of tree.children) if (child.type === 'element') visit(child)
  }
}

export const ReplyLink: Components['a'] = function ReplyLink({ children, node, href, ...rest }) {
  const files = useContext(ReplyFiles)
  const props = node?.properties
  const path = props?.['data-file']
  if (files && typeof path === 'string') {
    const line = props?.['data-line']
    const column = props?.['data-column']
    const file = { path, line: typeof line === 'number' ? line : undefined, column: typeof column === 'number' ? column : undefined }
    const title = path + (line ? ':' + line : '') + (column ? ':' + column : '')
    return <button type="button" className="reply-link" title={title} aria-label={copy.replyFile(title)}
      aria-haspopup="dialog" onClick={event => files.open(file, event.currentTarget)}>{children}</button>
  }
  if (href?.startsWith('#')) return <a {...rest} className="reply-link" href={href}>{children}</a>
  return href ? <a className="reply-link" href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>
}
