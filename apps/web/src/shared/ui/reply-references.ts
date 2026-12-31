import { privateReplyFilePart } from '@agent-devdesk/contracts'

export type FileReference = { path: string; line?: number; column?: number }
type Part = string | { label: string; file: FileReference }

const types = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro', 'html', 'htm',
  'css', 'scss', 'sass', 'less', 'svg', 'xml', 'py', 'pyi', 'rb', 'php', 'java', 'kt', 'kts', 'swift',
  'rs', 'go', 'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'dart', 'lua', 'sql', 'graphql', 'proto',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'md', 'mdx', 'markdown', 'txt', 'rst', 'csv', 'tsv',
  'json', 'jsonc', 'jsonl', 'toml', 'yaml', 'yml', 'ini', 'conf', 'properties', 'lock', 'diff', 'patch',
  'png', 'jpeg', 'jpg', 'gif', 'webp',
])
const special = /^(?:Dockerfile|Makefile|README|LICENSE|CHANGELOG|Gemfile|Procfile)$/i
const location = /(?::([1-9]\d*)(?::([1-9]\d*))?|#L([1-9]\d*)(?:-L?([1-9]\d*))?)$/i

// 这里只判断文本是否像项目内的文件引用。实际文件访问仍由对应工作区的只读接口校验。
export function fileReference(value: string, root: string): FileReference | undefined {
  if (!root.startsWith('/') || !value || value.length > 4096) return
  let path: string
  try { path = decodeURIComponent(value) } catch { return }
  if (path.startsWith('/')) {
    const prefix = root.endsWith('/') ? root : root + '/'
    if (!path.startsWith(prefix)) return
    path = path.slice(prefix.length)
  } else if (path.startsWith('./')) path = path.slice(2)
  else if (/^(?:www\.|[^/]+\.(?:com|net|org|io|dev|cn|app|co|edu|gov)\/|(?:node|next|nuxt|vue|react)\.js$)/i.test(path)) return
  else if (/^(?:git|cat|cd|ls|cp|mv|rm|touch|open|node|python3?|pnpm|npm|npx|yarn|bun|tsx|bash|sh)\s/i.test(path)) return

  const position = location.exec(path)
  if (position) path = path.slice(0, position.index)
  if (!/^[\p{L}\p{N}\p{M}_.+ /\[\]()-]+$/u.test(path) || path.includes('()')) return
  const parts = path.split('/')
  if (parts.some(part => !part || privateReplyFilePart.test(part))) return
  const name = parts.at(-1)!
  const dot = name.lastIndexOf('.')
  if (!special.test(name) && (dot <= 0 || !types.has(name.slice(dot + 1).toLowerCase()))) return
  if (!position) return { path }
  const line = Number(position[1] ?? position[3])
  const column = Number(position[2] ?? 0)
  const last = Number(position[4] ?? line)
  if (![line, column, last].every(Number.isSafeInteger) || last < line) return
  return column ? { path, line, column } : { path, line }
}

// 先按标点切出整个词，避免把网址、越界或被拒绝路径的后半段当成另一个文件。
const words = /[^\s，。！？、：；“”‘’（）《》「」【】,;"'`<>|()]+/gu
const ends = /(?:\.[a-z][a-z0-9]{0,12}|Dockerfile|Makefile|README|LICENSE|CHANGELOG|Gemfile|Procfile)(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?(?=\p{Script=Han}|$)/giu

export function splitFileReferences(text: string, root: string): Part[] {
  const parts: Part[] = []
  let cursor = 0
  for (const word of text.matchAll(words)) {
    if (word[0].length > 4096 || text[word.index + word[0].length] === '(') continue
    const token = word[0].replace(/[.:!?]$/, '')
    let start = 0
    for (const end of token.matchAll(ends)) {
      const next = end.index + end[0].length
      const candidate = token.slice(start, next)
      // 中文目录名也是路径的一部分。只在明确引出绝对路径时剥离斜杠前的正文。
      const absolute = candidate.replace(/^\p{Script=Han}+(?=\/)/u, '')
      const label = absolute.startsWith(root) || /^(?:请)?(?:查看|参见|另有|见|看|打开)\//u.test(candidate)
        ? absolute : candidate.replace(/^\p{Script=Han}+(?=[a-zA-Z_]|\.\/)/u, '')
      const file = fileReference(label, root)
      if (!file) break
      const at = word.index + next - label.length
      if (cursor < at) parts.push(text.slice(cursor, at))
      parts.push({ label, file })
      cursor = word.index + next
      start = next
    }
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}
