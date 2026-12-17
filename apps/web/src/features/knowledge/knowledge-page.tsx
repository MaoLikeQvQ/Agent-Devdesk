import type { AgentTarget, MemoryEntry, MemoryProposal, Project, ResourceUse } from '@agent-devdesk/contracts'
import { Badge, Button, Checkbox, IconButton, TextArea, TextField, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowUp,
  Check,
  Clock,
  Download,
  FolderClosed,
  GitFork,
  Globe,
  History,
  Pencil,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { json, send } from '../../shared/api/client'
import { copy, date } from '../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading, Modal } from '../../shared/ui/ui'
import { resources as t } from '../resources/zh-CN'
import { ConnectingOrb } from './connecting-orb'

type ResourceData = {
  proposals: MemoryProposal[]
  memories: MemoryEntry[]
  usage: ResourceUse[]
}
type Draft = Omit<MemoryEntry, 'id'> & { id?: string }
type Horizon = 'long' | 'short'

type EnrichedNode = {
  entry: MemoryEntry
  horizon: Horizon
  usageCount: number
  lastUsedAt?: string
  tokens: Set<string>
}

type GraphEdge = {
  from: string
  to: string
  reason: string
}

const stopBigrams = new Set(['我们', '可以', '需要', '进行', '使用', '通过', '支持', '当前', '一个', '以及', '保持', '自动', '所有', '采用'])

function extractTokens(entry: MemoryEntry) {
  const raw = (entry.title + ' ' + entry.content).toLocaleLowerCase()
  const tokens = new Set<string>()
  for (const word of raw.match(/[a-z0-9_-]{3,}/g) ?? []) tokens.add(word)
  for (const seg of raw.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
    for (let i = 0; i <= seg.length - 2; i++) {
      const bi = seg.slice(i, i + 2)
      if (!stopBigrams.has(bi)) tokens.add(bi)
    }
  }
  return tokens
}

function classifyHorizon(entry: MemoryEntry, usageCount: number): Horizon {
  if (entry.category === 'decision' || entry.category === 'preference' || entry.category === 'procedure') return 'long'
  if (usageCount >= 2) return 'long'
  return 'short'
}

function computeLinks(nodes: EnrichedNode[]): GraphEdge[] {
  const edges: GraphEdge[] = []
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i]
      const b = nodes[j]
      let shared = 0
      for (const token of a.tokens) {
        if (b.tokens.has(token)) shared++
      }
      const sameCategory = a.entry.category === b.entry.category
      if (shared >= 2 || (sameCategory && shared >= 1)) {
        edges.push({
          from: a.entry.id,
          to: b.entry.id,
          reason: shared >= 2 ? copy.knowledgeSharedContext : t.categories[a.entry.category],
        })
      }
    }
  }
  return edges.slice(0, 36)
}

export function KnowledgePage({ projects }: { projects: Project[]; initialProjectId?: string | null }) {
  const client = useQueryClient()
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [proposalsOpen, setProposalsOpen] = useState(false)
  const [editing, setEditing] = useState<Draft>()
  const [ioNotice, setIoNotice] = useState('')
  const [ioError, setIoError] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const target: AgentTarget = 'main'
  const projectIdsKey = projects.map(p => p.id).join(',')
  const projectNames = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects])

  // 不区分全局与项目，统一汇聚全局与全部项目的会话记忆到同一张知识网络中
  const query = useQuery({
    queryKey: ['resources', 'unified', target, projectIdsKey],
    queryFn: async ({ signal }): Promise<ResourceData> => {
      const urls = ['/api/resources?target=' + target, ...projects.map(p => '/api/resources?target=' + target + '&projectId=' + encodeURIComponent(p.id))]
      const results = await Promise.all(urls.map(url => json<ResourceData>(url, { signal }).catch(() => null)))
      const memoryMap = new Map<string, MemoryEntry>()
      const proposalMap = new Map<string, MemoryProposal>()
      const usageMap = new Map<string, ResourceUse>()
      let anySuccess = false
      for (const data of results) {
        if (!data) continue
        anySuccess = true
        for (const m of data.memories ?? []) memoryMap.set(m.id, m)
        for (const p of data.proposals ?? []) proposalMap.set(p.id, p)
        for (const u of data.usage ?? []) {
          usageMap.set(`${u.runId}:${u.memory?.id ?? ''}:${u.createdAt}`, u)
        }
      }
      if (!anySuccess) {
        return json<ResourceData>(urls[0], { signal })
      }
      return {
        memories: Array.from(memoryMap.values()),
        proposals: Array.from(proposalMap.values()),
        usage: Array.from(usageMap.values()),
      }
    },
  })

  const reviewMutation = useMutation({
    mutationFn: ({ item, decision }: { item: MemoryProposal; decision: 'accepted' | 'rejected' }) =>
      send('/api/resources/memory/review', { id: item.id, projectId: item.projectId, target: item.target, decision, sessionId: item.sessionId }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['resources'] }),
  })

  const importMutation = useMutation({
    mutationFn: async (items: Array<{ title: string; content: string; category?: string; enabled?: boolean; projectId?: string | null }>) => {
      let count = 0
      const validCats = new Set(['fact', 'decision', 'preference', 'procedure'])
      for (const item of items) {
        if (!item?.title?.trim()) continue
        const category = item.category && validCats.has(item.category) ? item.category : 'fact'
        const targetProject = item.projectId && projectNames.has(item.projectId) ? item.projectId : null
        await send('/api/resources/memory', {
          projectId: targetProject,
          target,
          enabled: item.enabled !== false,
          version: 0,
          title: item.title.trim().slice(0, 500),
          content: String(item.content ?? '').slice(0, 50000),
          category,
        })
        count++
      }
      return count
    },
    onSuccess: async (count) => {
      setIoError('')
      setIoNotice(copy.importMemoryDone(count))
      await client.invalidateQueries({ queryKey: ['resources'] })
    },
    onError: (err) => {
      setIoNotice('')
      setIoError(err instanceof Error ? err.message : copy.importMemoryFailed)
    },
  })

  const memories = query.data?.memories ?? []
  const proposals = query.data?.proposals ?? []
  const usage = query.data?.usage ?? []

  const enriched = useMemo<EnrichedNode[]>(() => {
    const usageById = new Map<string, { count: number; lastAt?: string }>()
    for (const item of usage) {
      const memId = item.memory?.id
      if (!memId) continue
      const prev = usageById.get(memId) ?? { count: 0 }
      prev.count += 1
      const at = item.lastAt ?? item.createdAt
      if (!prev.lastAt || at > prev.lastAt) prev.lastAt = at
      usageById.set(memId, prev)
    }
    return memories.map(entry => {
      const stats = usageById.get(entry.id)
      const count = stats?.count ?? 0
      return {
        entry,
        horizon: classifyHorizon(entry, count),
        usageCount: count,
        lastUsedAt: stats?.lastAt,
        tokens: extractTokens(entry),
      }
    })
  }, [memories, usage])

  const needle = search.trim().toLocaleLowerCase()
  const queryTerms = useMemo(() => {
    if (!needle) return []
    const parts = new Set<string>()
    for (const w of needle.split(/\s+/).filter(Boolean)) parts.add(w)
    for (const seg of needle.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
      for (let i = 0; i <= seg.length - 2; i++) parts.add(seg.slice(i, i + 2))
    }
    return Array.from(parts)
  }, [needle])

  const matchedIds = useMemo(() => {
    if (!needle) return null
    const set = new Set<string>()
    for (const node of enriched) {
      const hay = (node.entry.title + ' ' + node.entry.content).toLocaleLowerCase()
      if (hay.includes(needle) || queryTerms.some(term => term.length >= 2 && hay.includes(term))) {
        set.add(node.entry.id)
      }
    }
    return set
  }, [enriched, needle, queryTerms])

  const filteredNodes = enriched
  const matchedNodes = useMemo(
    () => matchedIds ? enriched.filter(n => matchedIds.has(n.entry.id)) : [],
    [enriched, matchedIds],
  )

  const edges = useMemo(() => computeLinks(filteredNodes), [filteredNodes])
  const neighborMap = useMemo(() => {
    const map = new Map<string, { node: EnrichedNode; reason: string }[]>()
    const byId = new Map(filteredNodes.map(n => [n.entry.id, n]))
    for (const edge of edges) {
      const a = byId.get(edge.from)
      const b = byId.get(edge.to)
      if (!a || !b) continue
      const listA = map.get(edge.from) ?? []
      listA.push({ node: b, reason: edge.reason })
      map.set(edge.from, listA)
      const listB = map.get(edge.to) ?? []
      listB.push({ node: a, reason: edge.reason })
      map.set(edge.to, listB)
    }
    return map
  }, [filteredNodes, edges])

  const activeNode = selectedId ? filteredNodes.find(n => n.entry.id === selectedId) ?? null : null

  // 尽可能撑满画布的双环大知识网络坐标
  const graphLayout = useMemo(() => {
    const width = 1040
    const height = 660
    const cx = width / 2
    const cy = height / 2
    const longNodes = filteredNodes.filter(n => n.horizon === 'long')
    const shortNodes = filteredNodes.filter(n => n.horizon === 'short')
    const positions = new Map<string, { x: number; y: number }>()

    longNodes.forEach((node, idx) => {
      const angle = (idx / Math.max(1, longNodes.length)) * Math.PI * 2 - Math.PI / 2
      positions.set(node.entry.id, { x: cx + Math.cos(angle) * 285, y: cy + Math.sin(angle) * 195 })
    })
    shortNodes.forEach((node, idx) => {
      const angle = (idx / Math.max(1, shortNodes.length)) * Math.PI * 2 - Math.PI / 5
      positions.set(node.entry.id, { x: cx + Math.cos(angle) * 425, y: cy + Math.sin(angle) * 272 })
    })
    return { width, height, cx, cy, positions }
  }, [filteredNodes])

  function handleExport() {
    const payload = {
      exportedAt: new Date().toISOString(),
      memories: memories.map(({ title, content, category, enabled, projectId }) => ({ title, content, category, enabled, projectId })),
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'knowledge-memories.json'
    link.click()
    URL.revokeObjectURL(url)
  }

  async function handleImportFile(file?: File) {
    if (!file) return
    try {
      const parsed = JSON.parse(await file.text()) as { memories?: unknown } | unknown[]
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.memories) ? parsed.memories : null
      if (!list) throw new Error(copy.importMemoryFailed)
      importMutation.mutate(list as Array<{ title: string; content: string; category?: string; enabled?: boolean; projectId?: string | null }>)
    } catch {
      setIoNotice('')
      setIoError(copy.importMemoryFailed)
    }
  }

  return <div className="knowledge-stage-page">
    <div className="knowledge-minimal-bar">
      <div className="knowledge-bar-right" style={{ marginLeft: 'auto' }}>
        {proposals.length > 0 && <Button type="button" size="1" variant="soft" color="gray" className="knowledge-proposal-pill" onClick={() => setProposalsOpen(true)}>
          <Sparkles size={13} aria-hidden="true" />{copy.pendingKnowledge} <strong className="count">{proposals.length}</strong>
        </Button>}

        <input
          hidden
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          onChange={e => {
            void handleImportFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        <Tooltip content={copy.importMemory}>
          <Button type="button" size="1" variant="surface" color="gray" className="knowledge-io-btn" disabled={importMutation.isPending}
            onClick={() => fileInputRef.current?.click()}>
            <Upload size={13} aria-hidden="true" />{copy.importMemory}
          </Button>
        </Tooltip>
        <Tooltip content={copy.exportMemory}>
          <Button type="button" size="1" variant="surface" color="gray" className="knowledge-io-btn" disabled={!memories.length}
            onClick={handleExport}>
            <Download size={13} aria-hidden="true" />{copy.exportMemory}
          </Button>
        </Tooltip>
        <Tooltip content={t.refresh}>
          <IconButton type="button" variant="surface" color="gray" size="2" className="skills-refresh-btn" aria-label={t.refresh}
            disabled={query.isFetching} onClick={() => void query.refetch()}>
            <RefreshCw size={14} className={query.isFetching ? 'spinner' : undefined} />
          </IconButton>
        </Tooltip>
      </div>
    </div>

    {(ioNotice || ioError) && <div className="knowledge-feedback">
      {ioNotice && <span className="success-text" role="status">{ioNotice}</span>}
      {ioError && <ErrorBox error={ioError} />}
    </div>}
    <ErrorBox error={query.error} retry={() => void query.refetch()} />

    <div className={'knowledge-orb-workspace' + (activeNode ? ' has-inspector' : '')}>
      <div className="knowledge-orb-canvas" onClick={e => { if (e.target === e.currentTarget) setSelectedId(null) }}>
        {query.isPending ? <Loading /> : <>
          <svg viewBox={`0 0 ${graphLayout.width} ${graphLayout.height}`} preserveAspectRatio="none" className="knowledge-svg" aria-label={copy.knowledgeBase}>
            <ellipse cx={graphLayout.cx} cy={graphLayout.cy} rx={285} ry={195} className="orb-ring orb-ring-long" />
            <ellipse cx={graphLayout.cx} cy={graphLayout.cy} rx={425} ry={272} className="orb-ring orb-ring-short" />

            {filteredNodes.map(node => {
              const pos = graphLayout.positions.get(node.entry.id)
              if (!pos) return null
              const focused = hoveredId === node.entry.id || activeNode?.entry.id === node.entry.id
              return <line
                key={'hub-' + node.entry.id}
                x1={graphLayout.cx}
                y1={graphLayout.cy}
                x2={pos.x}
                y2={pos.y}
                className={'orb-hub-line' + (focused ? ' is-focused' : '')}
              />
            })}

            {edges.map(edge => {
              const a = graphLayout.positions.get(edge.from)
              const b = graphLayout.positions.get(edge.to)
              if (!a || !b) return null
              const mx = (a.x + b.x) / 2 + (graphLayout.cx - (a.x + b.x) / 2) * 0.22
              const my = (a.y + b.y) / 2 + (graphLayout.cy - (a.y + b.y) / 2) * 0.22
              const focusId = hoveredId ?? activeNode?.entry.id
              const focused = !!focusId && (edge.from === focusId || edge.to === focusId)
              return <path
                key={edge.from + ':' + edge.to}
                d={`M ${a.x} ${a.y} Q ${mx} ${my} ${b.x} ${b.y}`}
                className={'orb-link-edge' + (focused ? ' is-focused' : '')}
              />
            })}
          </svg>

          {/* 巨幅中央知识网络大节点 */}
          <div className="orb-center-hub orb-center-giant" style={{ left: '50%', top: '50%' }}>
            <ConnectingOrb size={376} />
          </div>

          {/* 环绕的各条统一记忆节点 */}
          {filteredNodes.map(node => {
            const pos = graphLayout.positions.get(node.entry.id)
            if (!pos) return null
            const isSelected = activeNode?.entry.id === node.entry.id
            const neighbors = neighborMap.get(node.entry.id) ?? []
            const focusId = hoveredId ?? activeNode?.entry.id
            const isMatched = matchedIds ? matchedIds.has(node.entry.id) : false
            const isDimmed = matchedIds ? !isMatched && !isSelected : false
            const isConnected = isMatched || (!!focusId && (focusId === node.entry.id || neighbors.some(n => n.node.entry.id === focusId)))
            return <button
              type="button"
              key={node.entry.id}
              className={'orb-node orb-' + node.horizon + (isSelected ? ' is-selected' : '') + (isConnected ? ' is-connected' : '') + (isDimmed || !node.entry.enabled ? ' is-muted' : '')}
              style={{ left: (pos.x / graphLayout.width * 100) + '%', top: (pos.y / graphLayout.height * 100) + '%' }}
              onMouseEnter={() => setHoveredId(node.entry.id)}
              onMouseLeave={() => setHoveredId(null)}
              onClick={() => setSelectedId(isSelected ? null : node.entry.id)}
              title={node.entry.title}
            >
              <span className="orb-node-dot" aria-hidden="true" />
              <span className="orb-node-label">{node.entry.title}</span>
              {neighbors.length > 0 && <small className="count">{neighbors.length}</small>}
            </button>
          })}

          {!filteredNodes.length && <p className="orb-floating-hint">{copy.knowledgeAutoHint}</p>}

          {filteredNodes.length > 0 && <div className="orb-canvas-legend" aria-hidden="true">
            <span><i className="dot-long" />{copy.longTermMemory}</span>
            <span><i className="dot-short" />{copy.shortTermMemory}</span>
          </div>}
        </>}
      </div>

      {/* 点击记忆节点后出现的右侧精简详情面板 */}
      {activeNode && <aside className="knowledge-inspector">
        <header className="knowledge-inspector-head">
          <div className="knowledge-inspector-badges">
            <span className={'horizon-pill horizon-' + activeNode.horizon}>
              {activeNode.horizon === 'long' ? copy.longTermMemory : copy.shortTermMemory}
            </span>
            <Badge size="1" radius="full" variant="soft" color="gray">{t.categories[activeNode.entry.category]}</Badge>
            {!activeNode.entry.enabled && <Badge size="1" radius="full" variant="soft" color="gray">{t.disabled}</Badge>}
          </div>
          <div className="knowledge-inspector-ops">
            <IconButton type="button" size="1" variant="ghost" color="gray" aria-label={t.edit} onClick={() => setEditing(activeNode.entry)}>
              <Pencil size={13} />
            </IconButton>
            <IconButton type="button" size="1" variant="ghost" color="gray" aria-label={copy.close} onClick={() => setSelectedId(null)}>
              <X size={14} />
            </IconButton>
          </div>
        </header>

        <h3>{activeNode.entry.title}</h3>
        <div className="knowledge-inspector-body">{activeNode.entry.content}</div>

        <div className="knowledge-inspector-meta">
          <span>
            {activeNode.entry.projectId ? <FolderClosed size={12} aria-hidden="true" /> : <Globe size={12} aria-hidden="true" />}
            {activeNode.entry.projectId ? (projectNames.get(activeNode.entry.projectId) ?? t.project) : t.global}
          </span>
          <span><History size={12} aria-hidden="true" />{copy.knowledgeUsageCount(activeNode.usageCount)}</span>
          {activeNode.lastUsedAt && <span><Clock size={12} aria-hidden="true" />{date(activeNode.lastUsedAt)}</span>}
        </div>

        <div className="knowledge-related">
          <h4><GitFork size={13} aria-hidden="true" />{copy.relatedKnowledge}</h4>
          {(neighborMap.get(activeNode.entry.id) ?? []).length ? <div className="knowledge-related-list">
            {(neighborMap.get(activeNode.entry.id) ?? []).map(({ node, reason }) => <button
              type="button"
              key={node.entry.id}
              className="knowledge-related-item"
              onClick={() => setSelectedId(node.entry.id)}
            >
              <span className={'dot-' + node.horizon} aria-hidden="true" />
              <span>{node.entry.title}</span>
              <small>{reason}</small>
            </button>)}
          </div> : <p className="muted">{copy.noRelatedKnowledge}</p>}
        </div>
      </aside>}
    </div>

    {/* 底部记忆检索会话框 */}
    <div className="knowledge-query-dock">
      {matchedIds && <div className="knowledge-match-strip" role="status">
        <span className="knowledge-match-label">{matchedNodes.length ? copy.knowledgeMatchCount(matchedNodes.length) : t.empty}</span>
        <div className="knowledge-match-chips">
          {matchedNodes.slice(0, 5).map(node => <button
            type="button"
            key={node.entry.id}
            className={'knowledge-match-chip' + (activeNode?.entry.id === node.entry.id ? ' is-selected' : '')}
            onClick={() => setSelectedId(node.entry.id)}
          >
            <span className={'dot-' + node.horizon} aria-hidden="true" />
            <span>{node.entry.title}</span>
          </button>)}
        </div>
      </div>}

      <form
        className="knowledge-query-box"
        onSubmit={e => {
          e.preventDefault()
          if (matchedNodes.length) setSelectedId(matchedNodes[0].entry.id)
        }}
      >
        <Search size={16} className="knowledge-query-icon" aria-hidden="true" />
        <input
          type="text"
          className="knowledge-query-input"
          aria-label={t.search}
          placeholder={copy.knowledgeQueryPlaceholder}
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        {search && <IconButton type="button" size="1" variant="ghost" color="gray" className="knowledge-query-clear"
          aria-label={copy.clearFilters} onClick={() => setSearch('')}>
          <X size={14} />
        </IconButton>}
        <IconButton
          type="submit"
          size="1"
          radius="full"
          className="knowledge-query-submit"
          aria-label={t.search}
          disabled={!matchedNodes.length}
        >
          <ArrowUp size={16} />
        </IconButton>
      </form>
    </div>

    {proposalsOpen && <Modal title={copy.pendingKnowledge} onClose={() => setProposalsOpen(false)}>
      <div className="form-stack">
        <ErrorBox error={reviewMutation.error} />
        {!proposals.length ? <p className="muted">{copy.noPendingKnowledge}</p> : proposals.map(item => {
          const entry = item.after ?? item.before
          if (!entry) return null
          return <article className="knowledge-proposal-card" key={item.id}>
            <header>
              <div className="knowledge-proposal-meta">
                <Badge size="1" radius="full" variant="soft" color="gray">{t.operations[item.operation]}</Badge>
                <Badge size="1" radius="full" variant="soft" color="gray">{t.categories[entry.category]}</Badge>
                <strong>{entry.title}</strong>
              </div>
              <div className="knowledge-proposal-actions">
                <Button type="button" size="1" variant="ghost" color="gray" disabled={reviewMutation.isPending}
                  onClick={() => reviewMutation.mutate({ item, decision: 'rejected' })}><X size={13} />{t.reject}</Button>
                <Button type="button" size="1" variant="solid" className="dashboard-primary" disabled={reviewMutation.isPending}
                  onClick={() => reviewMutation.mutate({ item, decision: 'accepted' })}><Check size={13} />{t.accept}</Button>
              </div>
            </header>
            <p className="knowledge-proposal-content">{entry.content}</p>
          </article>
        })}
      </div>
    </Modal>}

    {editing && <KnowledgeEditorModal draft={editing} onClose={() => setEditing(undefined)} />}
  </div>
}

function KnowledgeEditorModal({ draft: initial, onClose }: { draft: Draft; onClose: () => void }) {
  const client = useQueryClient()
  const [form, setForm] = useState<Draft>(initial)
  const save = useMutation({
    mutationFn: (remove: boolean) => send('/api/resources/memory' + (remove ? '/remove' : ''), form),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['resources'] })
      onClose()
    },
  })
  return <Modal title={t.edit} onClose={() => { if (!save.isPending) onClose() }}>
    <form className="form-stack" onSubmit={e => {
      e.preventDefault()
      if (!save.isPending && form.title.trim()) save.mutate(false)
    }}>
      <Field label={t.title}>
        <TextField.Root autoFocus required maxLength={500} value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} />
      </Field>
      <Field label={t.category}>
        <Choice label={t.category} value={form.category} options={Object.entries(t.categories)}
          onChange={val => setForm({ ...form, category: val as Draft['category'] })} />
      </Field>
      <Field label={t.content}>
        <TextArea rows={7} maxLength={50000} value={form.content} onChange={e => setForm({ ...form, content: e.target.value })} />
      </Field>
      <label className="option-label">
        <Checkbox checked={form.enabled} onCheckedChange={v => setForm({ ...form, enabled: !!v })} />
        <span>{t.enabled}</span>
      </label>
      <ErrorBox error={save.error} />
      <div className="dialog-actions">
        {form.id && <Button type="button" color="red" variant="soft" style={{ marginRight: 'auto' }} disabled={save.isPending}
          onClick={() => window.confirm(t.confirm) && save.mutate(true)}>
          <Trash2 size={14} />{t.remove}
        </Button>}
        <Button type="button" variant="soft" color="gray" disabled={save.isPending} onClick={onClose}>{t.cancel}</Button>
        <Button type="submit" className="dashboard-primary" disabled={save.isPending || !form.title.trim()}>{t.save}</Button>
      </div>
    </form>
  </Modal>
}
