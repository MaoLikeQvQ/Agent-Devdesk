import type { AgentTarget, MemoryEntry, MemoryProposal, Project, ResourceUse } from '@agent-devdesk/contracts'
import { Badge, Button, Checkbox, IconButton, TextArea, TextField, Tooltip } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  Clock,
  Download,
  FolderClosed,
  GitFork,
  Globe,
  History,
  Pencil,
  RefreshCw,
  List,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { json, send } from '../../shared/api/client'
import { copy, date } from '../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading, Modal } from '../../shared/ui/ui'
import { resources as t } from '../resources/zh-CN'
import { t as labels } from '../runtime/knowledge/zh-CN'
import { GraphCanvas, GraphLegend, GraphQuery } from './graph-canvas'
import { graphLinks, graphNode, memorySearchTerms, summarizeMemories } from './graph'

type ResourceData = {
  proposals: MemoryProposal[]
  memories: MemoryEntry[]
  usage: ResourceUse[]
}
type Draft = Omit<MemoryEntry, 'id'> & { id?: string }

export function RoleMemoryGraph({ projects, scope }: { projects: Project[]; scope: ReactNode }) {
  const client = useQueryClient()
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [panel, setPanel] = useState<'summary' | 'list'>()
  const lastTrigger = useRef<HTMLElement | null>(null)
  const listButton = useRef<HTMLButtonElement>(null)
  const [proposalsOpen, setProposalsOpen] = useState(false)
  const [editing, setEditing] = useState<Draft>()
  const [ioNotice, setIoNotice] = useState('')
  const [ioError, setIoError] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  const target: AgentTarget = 'main'
  const projectIdsKey = projects.map(p => p.id).join(',')
  const projectNames = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects])

  // 只汇总主助手的角色记忆。这里的全局记录与未分组知识相互独立。
  const query = useQuery({
    queryKey: ['resources', 'unified', target, projectIdsKey],
    queryFn: async ({ signal }) => {
      const urls = ['/api/resources?target=' + target, ...projects.map(p => '/api/resources?target=' + target + '&projectId=' + encodeURIComponent(p.id))]
      const results = await Promise.all(urls.map(url => json<ResourceData>(url, { signal }).catch(() => null)))
      const memoryMap = new Map<string, MemoryEntry>()
      const proposalMap = new Map<string, MemoryProposal>()
      const usageMap = new Map<string, ResourceUse>()
      const failures = results.filter(data => !data).length
      for (const data of results) {
        if (!data) continue
        for (const m of data.memories ?? []) memoryMap.set(m.id, m)
        for (const p of data.proposals ?? []) proposalMap.set(p.id, p)
        for (const u of data.usage ?? []) {
          usageMap.set(`${u.runId}:${u.memory?.id ?? ''}:${u.createdAt}`, u)
        }
      }
      return {
        failures,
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

  const enriched = useMemo(() => {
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
      return graphNode(entry, stats?.count, stats?.lastAt)
    })
  }, [memories, usage])

  const needle = search.trim().toLocaleLowerCase()
  const queryTerms = useMemo(() => memorySearchTerms(needle), [needle])
  const matchedIds = useMemo(() => {
    if (!needle) return null
    const set = new Set<string>()
    for (const node of enriched) {
      const hay = (node.entry.title + ' ' + node.entry.content).toLocaleLowerCase()
      if (hay.includes(needle) || queryTerms.some(term => hay.includes(term))) {
        set.add(node.entry.id)
      }
    }
    return set
  }, [enriched, needle, queryTerms])

  const matchedNodes = useMemo(
    () => matchedIds ? enriched.filter(n => matchedIds.has(n.entry.id)) : [],
    [enriched, matchedIds],
  )

  const links = useMemo(() => graphLinks(enriched), [enriched])
  const activeNode = selectedId ? enriched.find(n => n.entry.id === selectedId) : undefined
  const summary = useMemo(() => panel === 'summary'
    ? summarizeMemories(matchedNodes.map(item => item.entry), needle) : [], [panel, matchedNodes, needle])

  function selectNode(id: string) {
    if (!selectedId && !panel) lastTrigger.current = document.activeElement as HTMLElement
    setSelectedId(current => current === id ? null : id)
    setPanel(undefined)
  }
  function closePanel() {
    setSelectedId(null)
    setPanel(undefined)
    if (selectedId || panel) requestAnimationFrame(() => {
      const trigger = lastTrigger.current
      if (trigger?.isConnected && trigger !== document.body) trigger.focus()
      else listButton.current?.focus()
    })
  }
  function showPanel(next: 'list' | 'summary') {
    lastTrigger.current = document.activeElement as HTMLElement
    setSelectedId(null)
    setPanel(next)
  }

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
      <div className="knowledge-bar-left">
        {scope}
        <Button ref={listButton} type="button" size="1" variant="ghost" color="gray" aria-label={labels.showList}
          aria-pressed={panel === 'list'} disabled={!memories.length}
          onClick={() => panel === 'list' ? closePanel() : showPanel('list')}>
          <List size={15} />{labels.count(memories.length)}
        </Button>
      </div>
      <div className="knowledge-bar-right">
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
          <Button type="button" size="1" variant="surface" color="gray" className="knowledge-io-btn" disabled={!memories.length || !!query.data?.failures}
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

    <small className="knowledge-feedback">{labels.graphStart}</small>
    {(ioNotice || ioError) && <div className="knowledge-feedback">
      {ioNotice && <span className="success-text" role="status">{ioNotice}</span>}
      {ioError && <ErrorBox error={ioError} />}
    </div>}
    <ErrorBox error={query.data?.failures ? labels.graphFailure(query.data.failures) : query.error} retry={() => void query.refetch()} />

    <div className={'knowledge-orb-workspace' + (activeNode || panel ? ' has-inspector' : '')}
      onKeyDown={event => { if (event.key === 'Escape') closePanel() }}>
      {query.isPending ? <Loading /> : <GraphCanvas nodes={enriched} links={links} selectedId={selectedId}
        matches={matchedIds} select={selectNode} clear={closePanel} showAll={panel === 'list' ? undefined : () => showPanel('list')}
        empty={!memories.length && !query.data?.failures && <strong>{labels.graphEmpty}</strong>} />}
      {panel && <aside className="knowledge-inspector" aria-label={panel === 'summary' ? labels.localSummary : labels.list}>
        <header className="knowledge-inspector-head">
          <h3>{panel === 'summary' ? labels.localSummary : labels.list}</h3>
          <IconButton autoFocus={panel === 'list'} type="button" variant="ghost" color="gray" aria-label={copy.close} onClick={closePanel}><X size={16}/></IconButton>
        </header>
        {panel === 'summary' ? <div className="knowledge-summary" role="status">
          {!summary.length && <p>{matchedNodes.length ? labels.disabledMatches : t.empty}</p>}
          {[false, true].map(actionable => {
            const points = summary.filter(point => point.actionable === actionable)
            return points.length ? <div key={String(actionable)}>
              {actionable && <h4>{labels.suggestions}</h4>}
              {points.map(({ entry, text }) => <button type="button" className="knowledge-source" key={entry.id}
                onClick={() => selectNode(entry.id)}>
                <span>{text}</span>
                <small>{entry.projectId ? projectNames.get(entry.projectId) : t.global} · {entry.title}</small>
              </button>)}
            </div> : null
          })}
          <small>{labels.localOnly}</small>
        </div> : <div className="knowledge-related-list">
          {matchedIds && !matchedNodes.length && <p>{t.empty}</p>}
          {(matchedIds ? matchedNodes : enriched).map(({ entry, horizon }) =>
            <button type="button" key={entry.id} className="knowledge-related-item" onClick={() => selectNode(entry.id)}>
              <span className={'dot-' + horizon} aria-hidden="true" />
              <span title={entry.title}>{entry.title}</span>
              <small>{entry.projectId ? projectNames.get(entry.projectId) : t.global}</small>
            </button>)}
        </div>}
      </aside>}
      {activeNode && <aside className="knowledge-inspector" aria-label={activeNode.entry.title}>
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
            <IconButton autoFocus type="button" size="1" variant="ghost" color="gray" aria-label={copy.close} onClick={closePanel}>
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
          {(links.neighbors.get(activeNode.entry.id) ?? []).length ? <div className="knowledge-related-list">
            {(links.neighbors.get(activeNode.entry.id) ?? []).map(({ node, sharedContext }) => <button
              type="button"
              key={node.entry.id}
              className="knowledge-related-item"
              onClick={() => setSelectedId(node.entry.id)}
            >
              <span className={'dot-' + node.horizon} aria-hidden="true" />
              <span>{node.entry.title}</span>
              <small>{sharedContext ? copy.knowledgeSharedContext : t.categories[node.entry.category]}</small>
            </button>)}
          </div> : <p className="muted">{copy.noRelatedKnowledge}</p>}
        </div>
      </aside>}
    </div>

    <div className="knowledge-graph-footer"><GraphLegend /></div>
    <GraphQuery placeholder={labels.localInput} value={search} action={labels.localSummary}
      change={text => { setSearch(text); setSelectedId(null); setPanel(undefined) }}
      disabled={query.isPending} submit={() => showPanel('summary')}>
      {matchedIds && <div className="knowledge-match-strip" role="status">
        <span className="knowledge-match-label">{matchedNodes.length ? copy.knowledgeMatchCount(matchedNodes.length) : t.empty}</span>
        <div className="knowledge-match-chips">
          {matchedNodes.slice(0, 5).map(node => <button type="button" key={node.entry.id}
            className={'knowledge-match-chip' + (activeNode?.entry.id === node.entry.id ? ' is-selected' : '')}
            onClick={() => selectNode(node.entry.id)}>
            <span className={'dot-' + node.horizon} aria-hidden="true" />
            <span>{node.entry.title}</span>
          </button>)}
        </div>
      </div>}
    </GraphQuery>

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
