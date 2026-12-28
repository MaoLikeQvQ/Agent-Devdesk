import { pathCopy } from './path-zh-CN'

export type PathRef = { path: string; directory: boolean }

export function mergePaths(current: PathRef[], incoming: string[], directories: string[]) {
  const seen = new Set(current.map(item => item.path))
  const folders = new Set(directories)
  const next = [...current]
  for (const path of incoming) {
    if (!path || seen.has(path)) continue
    seen.add(path)
    next.push({ path, directory: folders.has(path) })
  }
  return next
}

// A readable suffix keeps existing @ reference offsets and message transports intact.
const { marker } = pathCopy
export function withPaths(text: string, paths: PathRef[] = []) {
  const body = text.trim()
  if (!paths.length) return body
  const lines = paths.map(({ path, directory }) => (directory ? pathCopy.directory : pathCopy.file) + JSON.stringify(path))
  return (body ? body + '\n\n' : '') + marker + lines.join('\n')
}

export function splitPaths(text: string) {
  const start = text.lastIndexOf(marker)
  const plain = { body: text, paths: [] as PathRef[] }
  if (start < 0 || (start && text.slice(start - 2, start) !== '\n\n')) return plain
  const paths: PathRef[] = []
  try {
    for (const line of text.slice(start + marker.length).split('\n')) {
      const directory = line.startsWith(pathCopy.directory)
      const prefix = directory ? pathCopy.directory : pathCopy.file
      if (!line.startsWith(prefix)) return plain
      const path = JSON.parse(line.slice(prefix.length))
      if (typeof path !== 'string' || !path) return plain
      paths.push({ path, directory })
    }
  } catch { return plain }
  const body = text.slice(0, start).trimEnd()
  return withPaths(body, paths) === text ? { body, paths } : plain
}
