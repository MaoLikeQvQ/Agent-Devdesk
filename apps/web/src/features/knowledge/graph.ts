import type { KnowledgeKind } from '@agent-devdesk/contracts/engine/knowledge.js'

export type GraphEntry = {
  id: string
  title: string
  content: string
  category: KnowledgeKind
  enabled: boolean
  projectId?: string | null
}

export type GraphNode<T extends GraphEntry = GraphEntry> = {
  entry: T
  horizon: 'long' | 'short'
  usageCount: number
  lastUsedAt?: string
  tokens: Set<string>
}

const stopBigrams = new Set(['我们', '可以', '需要', '进行', '使用', '通过', '支持', '当前', '一个', '以及', '保持', '自动', '所有', '采用'])

function extractTokens(text: string) {
  const raw = text.toLocaleLowerCase()
  const tokens = new Set<string>()
  for (const word of raw.match(/[a-z0-9_-]{3,}/g) ?? []) tokens.add(word)
  for (const seg of raw.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
    for (let i = 0; i < seg.length - 1; i++) {
      const bi = seg.slice(i, i + 2)
      if (!stopBigrams.has(bi)) tokens.add(bi)
    }
  }
  return tokens
}

export function graphNode<T extends GraphEntry>(entry: T, usageCount = 0, lastUsedAt?: string): GraphNode<T> {
  const long = ['decision', 'preference', 'procedure'].includes(entry.category) || usageCount >= 2
  return { entry, horizon: long ? 'long' : 'short', usageCount, lastUsedAt, tokens: extractTokens(entry.title + ' ' + entry.content) }
}

export function graphLinks<T extends GraphEntry>(nodes: GraphNode<T>[]) {
  const edges: { from: string; to: string }[] = []
  const neighbors = new Map<string, { node: GraphNode<T>; sharedContext: boolean }[]>()
  for (let i = 0; i < nodes.length && edges.length < 36; i++) {
    for (let j = i + 1; j < nodes.length && edges.length < 36; j++) {
      const a = nodes[i]
      const b = nodes[j]
      let shared = 0
      for (const token of a.tokens) {
        if (b.tokens.has(token)) shared++
        if (shared === 2) break
      }
      if (!shared || (shared === 1 && a.entry.category !== b.entry.category)) continue
      const sharedContext = shared > 1
      edges.push({ from: a.entry.id, to: b.entry.id })
      neighbors.set(a.entry.id, [...neighbors.get(a.entry.id) ?? [], { node: b, sharedContext }])
      neighbors.set(b.entry.id, [...neighbors.get(b.entry.id) ?? [], { node: a, sharedContext }])
    }
  }
  return { edges, neighbors }
}

type Point = { x: number; y: number }

// 以标签实际可用宽度留出间距。当前轨道没有空位时尝试另一条，放不下的条目仍可在列表查看。
function placeNodes(nodes: GraphNode[], width: number, height: number) {
  const cx = width / 2
  const cy = height / 2
  const labelWidth = Math.max(0, Math.min(190, Math.max(108, width * 0.18), width - 24))
  const outer = { rx: Math.max(0, cx - labelWidth / 2 - 12), ry: Math.max(0, cy - 28) }
  const inner = { rx: outer.rx * 0.68, ry: outer.ry * 0.7 }
  const positions = new Map<string, Point>()
  if (!labelWidth || height < 56) return { cx, cy, inner, outer, positions, labelWidth }
  const slots = new Map<GraphNode, number>()
  const long = nodes.filter(node => node.horizon === 'long')
  const short = nodes.filter(node => node.horizon === 'short')
  const phase = (group: GraphNode[], start: number) => group.forEach((node, i) =>
    slots.set(node, start + i * 2 * Math.PI / group.length))
  phase(long, -Math.PI / 2)
  phase(short, -Math.PI / 5)

  function overlaps(x: number, y: number) {
    for (const point of positions.values()) {
      if (Math.abs(x - point.x) < labelWidth + 8 && Math.abs(y - point.y) < 41) return true
    }
    return false
  }

  function place(node: GraphNode, ring: typeof inner) {
    const angle = slots.get(node)!
    for (let step = 0; step < 72; step++) {
      const theta = angle + Math.ceil(step / 2) * (step % 2 ? 1 : -1) * Math.PI / 36
      const x = cx + Math.cos(theta) * ring.rx
      const y = cy + Math.sin(theta) * ring.ry
      if (overlaps(x, y)) continue
      positions.set(node.entry.id, { x, y })
      return true
    }
    return false
  }

  for (const node of nodes) {
    const primary = node.horizon === 'long' ? inner : outer
    if (!place(node, primary) && !place(node, primary === inner ? outer : inner)) break
  }
  return { cx, cy, inner, outer, positions, labelWidth }
}

export function graphLayout(nodes: GraphNode[], width: number, height: number, options: {
  selectedId?: string | null
  matches?: Set<string> | null
  showOverflow?: boolean
} = {}) {
  const { selectedId, matches, showOverflow } = options
  const priority = (node: GraphNode) => node.entry.id === selectedId ? 2 : matches?.has(node.entry.id) ? 1 : 0
  let layout = placeNodes(nodes, width, height)
  let ordered = nodes
  if (layout.positions.size < nodes.length && (selectedId || matches)) {
    ordered = [...nodes].sort((a, b) => priority(b) - priority(a))
    layout = placeNodes(ordered, width, height)
  }
  function hidden(positions: Map<string, Point>) {
    return matches ? [...matches].filter(id => !positions.has(id)).length : nodes.length - positions.size
  }
  // 仅在节点放不下时给列表按钮留出独立的一行。
  if (showOverflow && hidden(layout.positions)) layout = placeNodes(ordered, width, Math.max(0, height - 36))
  return { ...layout, hiddenCount: hidden(layout.positions) }
}

export function memorySearchTerms(query: string) {
  const needle = query.trim().toLocaleLowerCase()
  const terms = extractTokens(needle)
  for (const word of needle.split(/\s+/)) {
    if (word.length >= 2 && !stopBigrams.has(word)) terms.add(word)
  }
  return [...terms]
}

// 跨项目浏览不调用任何项目的问答模型。按来源保留原句，不把已停用记忆当作建议。
export function summarizeMemories<T extends GraphEntry>(entries: T[], query: string) {
  const needle = query.trim().toLocaleLowerCase()
  const terms = memorySearchTerms(needle)
  const seen = new Set<string>()
  const points: { entry: T; text: string; actionable: boolean }[] = []
  for (const entry of entries) {
    if (!entry.enabled) continue
    const lines = entry.content.split(/(?<=[。！？])|\n/).map(line => line.trim()).filter(Boolean)
    let text = lines[0] ?? entry.title
    let best = 0
    for (const line of lines) {
      const lower = line.toLocaleLowerCase()
      if (lower.includes(needle)) {
        text = line
        break
      }
      const score = terms.filter(term => lower.includes(term)).length
      if (score > best) {
        best = score
        text = line
      }
    }
    const key = JSON.stringify([entry.projectId, entry.category, text])
    if (seen.has(key)) continue
    seen.add(key)
    points.push({ entry, text, actionable: entry.category === 'procedure' || entry.category === 'decision' })
  }
  return points
}
