import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { unifiedMergeView } from '@codemirror/merge'
import { Compartment, EditorState, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { useEffect, useRef } from 'react'
import { copy } from '../../shared/i18n/zh-CN'

/* 将 CodeMirror 默认高饱和配色映射为柔和语义变量，自动适配浅色与深色主题 */
const softColorMap: Record<string, string> = {
  '#404740': 'var(--code-meta)',
  '#708': 'var(--code-keyword)',
  '#219': 'var(--code-atom)',
  '#164': 'var(--code-number)',
  '#a11': 'var(--code-string)',
  '#e40': 'var(--code-escape)',
  '#00f': 'var(--code-def)',
  '#30a': 'var(--code-var)',
  '#085': 'var(--code-type)',
  '#167': 'var(--code-type)',
  '#256': 'var(--code-fn)',
  '#00c': 'var(--code-prop)',
  '#940': 'var(--code-comment)',
  '#f00': 'var(--risk)',
}

const softHighlightStyle = HighlightStyle.define(
  defaultHighlightStyle.specs.map((spec) => {
    const rawColor = typeof spec.color === 'string' ? spec.color : undefined
    const mapped = rawColor ? softColorMap[rawColor] : undefined
    if (rawColor === '#940') {
      return { ...spec, color: mapped, fontStyle: 'italic' }
    }
    if (spec.fontWeight === 'bold' && spec.textDecoration === 'underline') {
      return { ...spec, color: 'var(--ink)', textDecoration: 'none' }
    }
    return mapped ? { ...spec, color: mapped } : spec
  }),
)

const softEditorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--paper)',
    color: 'var(--code-fg)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-content': {
    padding: '10px 0 24px',
    caretColor: 'var(--ink)',
  },
  '.cm-line': {
    padding: '0 16px 0 6px',
    lineHeight: '1.65',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    borderRight: 'none',
    color: 'var(--code-gutter)',
    paddingLeft: '8px',
    paddingRight: '4px',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '2.6em',
    padding: '0 8px 0 4px',
    fontSize: '12px',
  },
  '.cm-foldGutter .cm-gutterElement': {
    padding: '0 2px',
    opacity: '0.45',
    transition: 'opacity 120ms ease',
  },
  '.cm-gutters:hover .cm-foldGutter .cm-gutterElement': {
    opacity: '0.9',
  },
  '.cm-activeLine, .cm-activeLineGutter': {
    backgroundColor: 'var(--code-active-line)',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--code-selection)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--ink)',
  },
})

function language(path: string): Extension {
  if (/\.(jsx?|mjs|cjs)$/i.test(path)) return javascript({ jsx: path.endsWith('jsx') })
  if (/\.(tsx?|mts|cts)$/i.test(path)) return javascript({ typescript: true, jsx: path.endsWith('tsx') })
  if (/\.jsonc?$/i.test(path)) return json()
  if (/\.css$/i.test(path)) return css()
  if (/\.html?$/i.test(path)) return html()
  if (/\.mdx?$/i.test(path)) return markdown()
  return []
}

const patchMarks = (content: string) => {
  const ranges: Range<Decoration>[] = []
  let offset = 0
  for (const line of content.split('\n')) {
    let className = ''
    if (line.startsWith('diff ') || line.startsWith('+++') || line.startsWith('---')) className = 'patch-path'
    else if (line.startsWith('@@')) className = 'patch-context'
    else if (line.startsWith('+')) className = 'patch-added'
    else if (line.startsWith('-')) className = 'patch-removed'
    if (className) ranges.push(Decoration.line({ class: className }).range(offset))
    offset += line.length + 1
  }
  return EditorView.decorations.of(Decoration.set(ranges))
}

export default function Editor({ content, path, disabled = false, patch = false, original, onChange, line, column }: {
  content: string; path: string; disabled?: boolean; patch?: boolean; original?: string; onChange?: (value: string) => void
  line?: number; column?: number
}) {
  const parent = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(null)
  const lock = useRef(new Compartment())
  const latest = useRef({ content, disabled, onChange })
  latest.current = { content, disabled, onChange }

  useEffect(() => {
    const element = parent.current
    if (!element) return
    const initial = latest.current.content
    const state = EditorState.create({
      doc: initial,
      extensions: [
        basicSetup,
        softEditorTheme,
        syntaxHighlighting(softHighlightStyle),
        EditorView.lineWrapping,
        lock.current.of(EditorState.readOnly.of(latest.current.disabled)),
        EditorView.contentAttributes.of({ 'aria-label': copy.editorLabel }),
        patch ? patchMarks(initial) : language(path),
        original === undefined ? [] : unifiedMergeView({ original, mergeControls: false }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.state.readOnly) latest.current.onChange?.(update.state.doc.toString())
        }),
      ]
    })
    const editor = new EditorView({ parent: element, state })
    if (line && line <= state.doc.lines) {
      const target = state.doc.line(line)
      const anchor = Math.min(target.to, target.from + (column ?? 1) - 1)
      editor.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
    }
    view.current = editor
    return () => { editor.destroy(); view.current = null }
  }, [path, patch, original, line, column])

  useEffect(() => {
    const editor = view.current
    const compartment = lock.current
    if (!editor || editor.state.readOnly === disabled) return
    editor.dispatch({ effects: compartment.reconfigure(EditorState.readOnly.of(disabled)) })
  }, [disabled])

  return <div className="editor-mount" ref={parent} />
}
