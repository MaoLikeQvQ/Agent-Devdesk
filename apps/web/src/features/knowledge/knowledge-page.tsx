import type { MemoryProposal } from '@agent-devdesk/contracts'
import { memoryOverviewPageSize, type ManagedMemory, type MemoryCursor, type MemoryOverview } from '@agent-devdesk/contracts/engine/memory-management.js'
import { Badge, Button, IconButton } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronRight, Clock, GitFork, History, List, Pencil, Plus, RefreshCw, Sparkles, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, json, send } from '../../shared/api/client'
import { copy, date } from '../../shared/i18n/zh-CN'
import { ErrorBox, Loading, Modal } from '../../shared/ui/ui'
import { resources as t } from '../resources/zh-CN'
import { Description } from '../runtime/knowledge/common'
import { t as labels } from '../runtime/knowledge/zh-CN'
import { runtime } from '../runtime/zh-CN'
import { GraphCanvas, GraphQuery } from './graph-canvas'
import { graphLinks, graphNode } from './graph'
import { LocalResult } from './local-knowledge'
import { localQuestions, type LocalState } from './local-question'
import { KnowledgeEditor, MemoryEditor } from './memory-editor'
import { MemoryTransfer } from './memory-transfer'
import type { WorkspaceKnowledgeProps } from './workspace-knowledge'

function nodeFor(item: ManagedMemory) {
  const entry = {
    id: item.key, title: item.entry.title, content: item.entry.content, item,
    category: item.family === 'workspace' ? item.entry.category : item.family === 'knowledge' ? item.entry.kind : item.entry.type,
    enabled: item.family === 'workspace' ? item.entry.enabled : item.family !== 'knowledge' || item.entry.status === 'active',
  }
  return item.family === 'workspace' ? graphNode(entry, item.usageCount, item.lastUsedAt) : graphNode(entry)
}

export function MemoryGraph({ projects, sessions, initialProjectId, openSession, scope }: WorkspaceKnowledgeProps & { scope: ReactNode }) {
  const client = useQueryClient()
  const [search, setSearch] = useState('')
  const [q, commit] = useState('')
  const [composing, setComposing] = useState(false)
  const [pages, setPages] = useState<MemoryCursor[]>([])
  const after = pages.at(-1)
  const [selected, select] = useState<string>()
  const [panel, setPanel] = useState<'list' | 'answer'>()
  const lastTrigger = useRef<HTMLElement | null>(null)
  const listButton = useRef<HTMLButtonElement>(null)
  const [proposalsOpen, setProposalsOpen] = useState(false)
  const [editing, edit] = useState<ManagedMemory | 'new'>()
  const [answer, setAnswer] = useState<LocalState>({ phase: 'home' })
  const [questions] = useState(() => localQuestions(api.engine.askLocal, setAnswer))
  useEffect(() => questions.dispose, [questions])
  const typing = q !== search.trim()
  useEffect(() => {
    if (composing || !typing) return
    const timer = setTimeout(() => commit(search.trim()), 180)
    return () => clearTimeout(timer)
  }, [search, composing, typing])

  const query = useQuery({
    queryKey: ['resources', 'unified', projects.map(p => p.id), q, after],
    queryFn: ({ signal }) => json<MemoryOverview>('/api/resources/memory/overview', {
      method: 'POST', body: JSON.stringify({ q, after }), signal, cache: 'no-store',
    }),
    enabled: !typing, retry: false, gcTime: 0,
  })
  const reviewMutation = useMutation({
    mutationFn: ({ item, decision }: { item: MemoryProposal; decision: 'accepted' | 'rejected' }) =>
      send('/api/resources/memory/review', { id: item.id, projectId: item.projectId, target: item.target, decision, sessionId: item.sessionId }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['resources'] }),
  })

  const data = typing ? undefined : query.data
  const proposals = data?.proposals ?? []
  const nodes = useMemo(() => data?.items.map(nodeFor) ?? [], [data])
  const links = useMemo(() => graphLinks(nodes), [nodes])
  const active = data?.items.find(item => item.key === selected)
  const panelTitle = panel === 'answer' ? copy.localKnowledge.title : q ? labels.results : labels.allMemories
  const loading = typing || query.isPending
  const offset = pages.length * memoryOverviewPageSize
  const next = data?.next
  function rememberFocus() {
    if (!selected && !panel) lastTrigger.current = document.activeElement as HTMLElement
  }
  function selectNode(id: string) {
    rememberFocus()
    questions.dispose()
    select(selected === id ? undefined : id)
    setPanel(undefined)
  }
  function closePanel() {
    questions.dispose()
    select(undefined)
    setPanel(undefined)
    if (selected || panel) requestAnimationFrame(() => {
      const trigger = lastTrigger.current
      if (trigger?.isConnected && trigger !== document.body && trigger.clientWidth) trigger.focus()
      else listButton.current?.focus()
    })
  }
  function showList() {
    rememberFocus()
    questions.dispose()
    select(undefined)
    setPanel('list')
  }
  function change(text: string) {
    questions.dispose()
    setSearch(text)
    setPages([])
    select(undefined)
    setPanel(current => current === 'list' ? current : undefined)
  }
  function move(cursors: MemoryCursor[]) {
    select(undefined)
    setPages(cursors)
  }
  function ask() {
    rememberFocus()
    select(undefined)
    setPanel('answer')
    void questions.submit(search)
  }

  return <div className="knowledge-stage-page">
    <div className="knowledge-minimal-bar">
      <div className="knowledge-bar-left">
        {scope}
        <Button ref={listButton} type="button" size="1" variant="ghost" color="gray" aria-label={labels.showList}
          aria-pressed={panel === 'list'} onClick={() => panel === 'list' ? closePanel() : showList()}>
          <List size={15} />{labels.list}
        </Button>
      </div>
      <div className="knowledge-bar-right">
        {proposals.length > 0 && <Button type="button" size="1" variant="soft" color="gray" className="knowledge-proposal-pill"
          onClick={() => setProposalsOpen(true)}>
          <Sparkles size={13} aria-hidden="true" />{copy.pendingKnowledge} <strong className="count">{proposals.length}</strong>
        </Button>}
        <MemoryTransfer projects={projects} imported={() => change('')} />
        <Button size="1" variant="surface" className="knowledge-io-btn" onClick={() => edit('new')}>
          <Plus size={14} />{labels.add}
        </Button>
        <IconButton type="button" variant="surface" color="gray" size="2" className="skills-refresh-btn"
          title={t.refresh} aria-label={t.refresh} disabled={loading || query.isFetching} onClick={() => void query.refetch()}>
          <RefreshCw size={14} className={query.isFetching ? 'spinner' : undefined} />
        </IconButton>
      </div>
    </div>
    <ErrorBox error={data?.failures ? labels.graphFailure(data.failures) : query.error} retry={() => void query.refetch()} />

    <div className={'knowledge-orb-workspace' + (active || panel ? ' has-inspector' : '')}
      onKeyDown={event => { if (event.key === 'Escape') closePanel() }}>
      <GraphCanvas nodes={nodes} links={links} selectedId={selected} select={selectNode}
        clear={closePanel} showAll={panel === 'list' ? undefined : showList}
        empty={loading ? <Loading /> : !nodes.length && !query.error && !data?.failures && <>
          <strong>{q ? labels.noMatches : labels.graphEmpty}</strong>
          {q && <Button size="1" variant="soft" onClick={() => change('')}>{labels.clearSearch}</Button>}
        </>} />
      {panel && <aside className="knowledge-inspector kb-panel kb-results" aria-label={panelTitle}>
        <header className="knowledge-inspector-head">
          <h3>{panelTitle}</h3>
          <IconButton autoFocus type="button" variant="ghost" color="gray" aria-label={copy.close} onClick={closePanel}><X size={16}/></IconButton>
        </header>
        {panel === 'answer' ? <LocalResult state={answer} retry={questions.submit} /> :
          loading ? <Loading /> : !nodes.length ? !data?.failures && !query.error && <p>{q ? labels.noMatches : labels.graphEmpty}</p> :
            nodes.map(({ entry: { item } }) => <Button type="button" key={item.key} variant="ghost" className="kb-hit"
              onClick={() => selectNode(item.key)}>
              <span>
                <strong>{item.entry.title}</strong>
                <span className="kb-extract">{item.entry.content}</span>
                <small>{item.owner}{item.entry.updatedAt && ' · ' + date(item.entry.updatedAt)}</small>
              </span>
              <ChevronRight size={16} />
            </Button>)}
      </aside>}
      {active && <aside className="knowledge-inspector" aria-label={active.entry.title}>
        <header className="knowledge-inspector-head">
          <div className="knowledge-inspector-badges">
            <strong>{active.owner}</strong>
            {active.family === 'workspace' && !active.entry.enabled &&
              <Badge size="1" radius="full" variant="soft" color="gray">{t.disabled}</Badge>}
          </div>
          <div className="knowledge-inspector-ops">
            {active.family !== 'knowledge' &&
              <IconButton type="button" size="1" variant="ghost" color="gray" aria-label={t.edit} onClick={() => edit(active)}>
                <Pencil size={13} />
              </IconButton>}
            <IconButton autoFocus type="button" size="1" variant="ghost" color="gray" aria-label={copy.close} onClick={closePanel}>
              <X size={14} />
            </IconButton>
          </div>
        </header>
        <h3>{active.entry.title}</h3>
        <div className="knowledge-inspector-body">{active.entry.content}</div>
        <div className="knowledge-inspector-meta">
          {active.family === 'workspace' && <span title={active.lastUsedAt && labels.lastUse(date(active.lastUsedAt))}>
            <History size={12} />{labels.recentUse(active.usageCount)}
          </span>}
          {active.entry.updatedAt && <span><Clock size={12} />{date(active.entry.updatedAt)}</span>}
          {active.family === 'knowledge' && <Description item={active.entry} />}
        </div>
        {active.family === 'knowledge' && (active.projectId === undefined ? <small>{labels.engineOnly}</small> :
          <Button variant="soft" onClick={() => edit(active)}>{labels.detail}</Button>)}
        {!!links.neighbors.get(active.key)?.length && <div className="knowledge-related">
          <h4><GitFork size={13} aria-hidden="true" />{labels.similar}</h4>
          <div className="knowledge-related-list">
            {links.neighbors.get(active.key)?.map(({ node }) => <button type="button" key={node.entry.id}
              className="knowledge-related-item" onClick={() => select(node.entry.id)}>
              <span className="orb-node-dot" aria-hidden="true" />
              <span>{node.entry.title}</span>
              <small>{node.entry.item.owner}</small>
            </button>)}
          </div>
        </div>}
      </aside>}
    </div>

    {(after || next) && <div className="knowledge-graph-footer">
      <Button size="1" variant="soft" disabled={!after} onClick={() => move(pages.slice(0, -1))}>{runtime.previous}</Button>
      {!!nodes.length && <small>{labels.indexedRange(offset + 1, offset + nodes.length)}</small>}
      <Button size="1" variant="soft" disabled={!next} onClick={() => next && move([...pages, next])}>{runtime.next}</Button>
    </div>}
    <GraphQuery placeholder={labels.localInput} value={search} action={copy.localKnowledge.send}
      change={change} composing={setComposing} submit={ask} />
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
                <small>{entry.projectId ? projects.find(project => project.id === entry.projectId)?.name : t.global}</small>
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

    {editing && (editing === 'new' || editing.family !== 'knowledge' ?
      <MemoryEditor item={editing} initialProjectId={initialProjectId} projects={projects} close={() => edit(undefined)}
        saved={() => { edit(undefined); change('') }} /> :
      editing.projectId !== undefined && <KnowledgeEditor projectId={editing.projectId} initial={editing.entry}
        sessions={sessions} openSession={openSession} close={() => edit(undefined)} />)}
  </div>
}
