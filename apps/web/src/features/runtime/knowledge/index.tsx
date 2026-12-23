import type {
  KnowledgeHit, KnowledgeQuery,
} from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, Checkbox, IconButton } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, List, Plus, RefreshCw, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { copy, date } from '../../../shared/i18n/zh-CN'
import { ErrorBox, Loading, Modal } from '../../../shared/ui/ui'
import { runtime } from '../zh-CN'
import { Description, libraryKey, useLibraryStatus, type ProjectView } from './common'
import { Detail } from './detail'
import { KnowledgeSettings } from './settings'
import { GraphCanvas, GraphQuery } from '../../knowledge/graph-canvas'
import { graphLinks, graphNode } from '../../knowledge/graph'
import { t } from './zh-CN'
import './knowledge.css'

type Selection = Pick<KnowledgeHit, 'id' | 'version'>

export function Knowledge({ scope, ...props }: ProjectView & { scope?: ReactNode }) {
  const { project } = props
  const [refresh, setRefresh] = useState(0)
  const [listOpen, showList] = useState(false)
  const state = useLibraryStatus(project)
  const status = state.data
  const revision = status?.revision + '/' + refresh
  const [draft, setDraft] = useState<KnowledgeQuery>({ q: '' })
  const [committed, setCommitted] = useState(draft)
  const [composing, setComposing] = useState(false)
  const query = { ...committed, q: committed.q.trim() }
  const [selected, setSelected] = useState<Selection | 'new'>()
  const [settingsOpen, showSettings] = useState(false)
  const [offset, setOffset] = useState(0)
  const typing = draft !== committed
  const listButton = useRef<HTMLButtonElement>(null)
  const queryInput = useRef<HTMLInputElement>(null)

  function open(item: Selection) {
    setSelected({ id: item.id, version: item.version })
  }
  function change(next: KnowledgeQuery) {
    setOffset(0)
    setDraft(next)
    setCommitted(next)
  }
  useEffect(() => {
    if (!typing || composing) return
    const timer = setTimeout(() => setCommitted(draft), 120)
    return () => clearTimeout(timer)
  }, [draft, typing, composing])

  const key = libraryKey(project)
  const search = useQuery({
    queryKey: [...key, 'search', query, offset, revision],
    queryFn: ({ signal }) => project.knowledge.search({ ...query, offset }, signal),
    enabled: !!status && !typing, gcTime: 0, retry: false,
  })

  function searchList() {
    if (!status || !draft.q.trim() || composing) return
    change(draft)
    showList(true)
  }
  const hits = search.data?.hits
  const nodes = useMemo(() => (hits ?? []).map(item => graphNode({
    id: item.id, title: item.title, content: item.content, category: item.kind, enabled: item.status === 'active',
  })), [hits])
  const links = useMemo(() => graphLinks(nodes), [nodes])
  const hasQuery = !!(query.q || query.topic)
  const loading = !status || typing || search.isPending
  const list = listOpen && !!status
  function closeList() {
    showList(false)
    listButton.current?.focus()
  }
  const paging = !!(offset || search.data?.more)
  return <div className="knowledge-stage-page">
    <div className="knowledge-minimal-bar">
      <div className="knowledge-bar-left">
        {scope ?? <strong>{t.allMemories}</strong>}
        <Button ref={listButton} type="button" size="1" variant="ghost" color="gray" aria-label={t.showList} aria-pressed={list}
          onClick={() => list ? closeList() : showList(true)}>
          <List size={15}/>{t.list}
        </Button>
      </div>
      <div className="knowledge-bar-right">
        <Button type="button" size="1" variant="surface" color="gray" className="knowledge-io-btn"
          onClick={() => showSettings(true)}>{t.tabs.settings}</Button>
        <label className="kb-history" title={t.includeHistory}><Checkbox checked={!!draft.history} aria-label={t.includeHistory}
          onCheckedChange={on => change({ ...draft, history: on === true })} />{t.history}</label>
        <Button size="1" variant="surface" className="knowledge-io-btn" disabled={!status}
          onClick={() => setSelected('new')}><Plus size={14}/>{t.add}</Button>
        <IconButton variant="surface" color="gray" className="skills-refresh-btn" title={t.refresh} aria-label={t.refresh}
          disabled={state.isFetching} onClick={() => { setRefresh(value => value + 1); void state.refetch() }}>
          <RefreshCw size={14} className={state.isFetching ? 'spinner' : undefined} />
        </IconButton>
      </div>
    </div>
    <ErrorBox error={state.error} retry={() => void state.refetch()} />
    <ErrorBox error={search.error} retry={() => void search.refetch()} />
    {status && (status.failed || status.error) ? <p className="kb-warning" role="status">{t.warning}</p> : null}
    {draft.topic && <Button size="1" variant="soft" onClick={() => change({ ...draft, topic: undefined })}>
      {t.similar}<X size={13}/>
    </Button>}

    <div className={'knowledge-orb-workspace' + (list ? ' has-inspector' : '')}>
      {!(state.isError && !status) && !search.error &&
        <GraphCanvas nodes={nodes} links={links} showAll={list ? undefined : () => showList(true)} select={id => {
          const item = hits?.find(hit => hit.id === id)
          if (item) open(item)
        }} empty={loading ? <Loading /> : !nodes.length && (hasQuery ? <>
            <strong>{t.noMatches}</strong>
            <Button size="1" variant="soft" onClick={() => change({ q: '' })}>{t.clear}</Button>
          </> : <>
            <strong>{project.ungrouped ? t.ungroupedEmpty : t.empty}</strong>
            <p>{project.ungrouped ? t.ungroupedStart : t.start}</p>
          </>)} />}
      {list && <aside className="knowledge-inspector kb-panel kb-results" aria-label={hasQuery ? t.results : t.allMemories}
        onKeyDown={event => { if (event.key === 'Escape') closeList() }}>
        <header className="knowledge-inspector-head">
          <h3>{hasQuery ? t.results : t.allMemories}</h3>
          <IconButton autoFocus color="gray" variant="ghost" aria-label={copy.close} onClick={closeList}><X size={16}/></IconButton>
        </header>
        {!loading && !search.error && !hits?.length && <p>{hasQuery ? t.noMatches : project.ungrouped ? t.ungroupedEmpty : t.empty}</p>}
        {hits?.map(item => <Button key={item.id} variant="ghost" className="kb-hit" onClick={() => open(item)}>
          <span>
            <strong>{item.title}</strong>
            <span className="kb-extract">{item.content}</span>
            <Description item={item} />
            <small>{date(item.updatedAt)}</small>
          </span>
          <ChevronRight size={16} />
        </Button>)}
      </aside>}
    </div>

    {paging && <div className="knowledge-graph-footer">
      <div className="kb-row">
        <Button size="1" variant="soft" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 20))}>{runtime.previous}</Button>
        {!!hits?.length && <small>{t.indexedRange(offset + 1, offset + hits.length)}</small>}
        <Button size="1" variant="soft" disabled={!search.data?.more} onClick={() => setOffset(offset + 20)}>{runtime.next}</Button>
      </div>
    </div>}
    <GraphQuery inputRef={queryInput} value={draft.q} change={value => {
      if (!value.trim()) showList(false)
      setDraft({ ...draft, q: value })
      setOffset(0)
    }} placeholder={t.input} action={t.showList} submit={searchList} composing={setComposing} disabled={!status} />
    {settingsOpen && <Modal title={t.tabs.settings} onClose={() => showSettings(false)}>
      <KnowledgeSettings project={project} />
    </Modal>}
    {status && selected && <Detail {...props} key={selected === 'new' ? 'new' : selected.id} selected={selected} revision={revision} learning={status.settings.enabled}
      close={() => setSelected(undefined)} open={open} similar={topic => {
        setSelected(undefined)
        showList(true)
        change({ q: '', topic, history: query.history, taskId: query.taskId })
      }} />}
  </div>
}
