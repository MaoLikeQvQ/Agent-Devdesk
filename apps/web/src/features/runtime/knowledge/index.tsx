import type {
  KnowledgeAnswer, KnowledgeHit, KnowledgeQuery,
} from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, Checkbox, IconButton, TextField } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, List, Plus, RefreshCw, SlidersHorizontal, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { copy, date } from '../../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading } from '../../../shared/ui/ui'
import { runtime } from '../zh-CN'
import { libraryKey, useLibraryStatus, type ProjectView } from './common'
import { Detail, Description } from './detail'
import { GraphCanvas, GraphLegend, GraphQuery } from '../../knowledge/graph-canvas'
import { graphLinks, graphNode } from '../../knowledge/graph'
import { t } from './zh-CN'
import './knowledge.css'

type Selection = Pick<KnowledgeHit, 'id' | 'version'>
function Answer({ result, open }: { result: KnowledgeAnswer; open: (hit: Selection) => void }) {
  return <section className="kb-answer" aria-live="polite">
    {result.parts.map(({ text, citations }, i) => <div className="kb-content" key={i}>
      {text}
      {citations.map(id => {
        const index = result.hits.findIndex(item => item.id === id)
        const item = result.hits[index]
        return item && <Button key={id} size="1" variant="soft" title={item.title}
          aria-label={t.source + ' ' + (index + 1) + ' · ' + item.title} onClick={() => open(item)}>[{index + 1}]</Button>
      })}
    </div>)}
    {result.notice && <small>{result.notice}</small>}
    {result.hits.map((item, i) => <div key={item.id}>
      <Button variant="ghost" size="1" onClick={() => open(item)}>
        [{i + 1}] {item.title} · {item.source.label}
      </Button>
      {(result.mode === 'extracts' || result.mode === 'conflict') && <small>{item.content}</small>}
    </div>)}
  </section>
}

export function Knowledge({ scope, ...props }: ProjectView & { scope?: ReactNode }) {
  const { project, snapshot } = props
  const [refresh, setRefresh] = useState(0)
  const [filtersOpen, showFilters] = useState(false)
  const [listOpen, showList] = useState(false)
  const state = useLibraryStatus(project)
  const status = state.data
  const revision = status?.revision + '/' + refresh
  const [draft, setDraft] = useState<KnowledgeQuery>({ q: '' })
  const [committed, setCommitted] = useState(draft)
  const [composing, setComposing] = useState(false)
  const query = {
    ...committed, q: committed.q.trim(), module: committed.module?.trim() || undefined,
    applicableVersion: committed.applicableVersion?.trim() || undefined,
  }
  const [selected, setSelected] = useState<Selection | 'new'>()
  const [request, setRequest] = useState<{ id: number; revision: string }>()
  const requestId = useRef(0)
  const [offset, setOffset] = useState(0)
  const filterCount = [draft.view, draft.kind, draft.tag, draft.taskId, draft.history, draft.topic,
    draft.source, draft.module?.trim(), draft.applicableVersion?.trim()].filter(Boolean).length
  const filtered = filterCount > 0
  const reviewing = draft.view === 'review'
  const inputLabel = reviewing ? t.reviewSearch : t.input
  const views = project.ungrouped ? { user: t.views.user, project: t.ungroupedProject, review: t.views.review } : t.views
  const viewHint = draft.view && {
    user: project.ungrouped ? t.ungroupedHint : t.userHint,
    project: project.ungrouped ? t.ungroupedProjectHint : t.projectHint,
    experience: t.experienceHint, review: t.reviewHint,
  }[draft.view]
  const typing = draft !== committed
  const listButton = useRef<HTMLButtonElement>(null)
  const queryInput = useRef<HTMLInputElement>(null)

  function open(item: Selection) {
    setSelected({ id: item.id, version: item.version })
  }
  function change(next: KnowledgeQuery) {
    setRequest(undefined)
    setOffset(0)
    setDraft(next)
    setCommitted(next)
  }
  function updateText(name: 'q' | 'module' | 'applicableVersion', value: string) {
    if (name === 'q' && !value.trim()) showList(false)
    setDraft({ ...draft, [name]: value })
    setOffset(0)
    setRequest(undefined)
  }
  function textInput(name: 'module' | 'applicableVersion') {
    return {
      value: draft[name] ?? '',
      onCompositionStart: () => setComposing(true),
      onCompositionEnd: () => setComposing(false),
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => updateText(name, event.target.value),
      onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
        change(draft)
        queryInput.current?.focus()
      },
    }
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

  // A background refresh or a navigation must never reissue a paid model request.
  const stale = !!request && request.revision !== revision
  const answer = useQuery({
    queryKey: [...key, 'answer', request?.id, query, revision],
    queryFn: ({ signal }) => project.knowledge.ask(query, signal),
    enabled: !!request && !stale, staleTime: Infinity, gcTime: 0,
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const busy = !!request && !stale && answer.isPending
  function ask() {
    if (!status || !draft.q.trim() || busy || composing) return
    showList(true)
    change(draft)
    if (reviewing) return
    setRequest({ id: ++requestId.current, revision })
  }
  const hits = search.data?.hits
  const nodes = useMemo(() => (hits ?? []).map(item => graphNode({
    id: item.id, title: item.title, content: item.content, category: item.kind, enabled: item.status === 'active',
  })), [hits])
  const links = useMemo(() => graphLinks(nodes), [nodes])
  const hasQuery = !!(query.q || filtered)
  const loading = !status || typing || search.isPending
  const list = listOpen && !!status
  function closeList() {
    showList(false)
    setRequest(undefined)
    listButton.current?.focus()
  }
  const result = request && !stale ? answer.data : undefined
  const otherHits = result ? hits?.filter(hit => !result.hits.some(source => source.id === hit.id)) : hits
  const paging = !!(offset || search.data?.more)
  return <div className="knowledge-stage-page">
    <div className="knowledge-minimal-bar">
      <div className="knowledge-bar-left">
        {scope}
        <Button ref={listButton} type="button" size="1" variant="ghost" color="gray" aria-label={t.showList} aria-pressed={list}
          onClick={() => list ? closeList() : showList(true)}>
          <List size={15}/>{t.list}
        </Button>
      </div>
      <div className="knowledge-bar-right">
        <Button type="button" size="1" variant={filtered || filtersOpen ? 'soft' : 'surface'} color="gray"
          className="knowledge-io-btn" aria-expanded={filtersOpen} aria-controls="kb-filters"
          onClick={() => showFilters(!filtersOpen)}>
          <SlidersHorizontal size={14} />{t.filter}{filtered && ' · ' + filterCount}
        </Button>
        {draft.view === 'experience' ?
          <Button size="1" variant="soft" onClick={() => change({ q: '', source: 'task', kind: 'case', history: true })}>{t.browseCases}</Button>
          : !reviewing && <Button size="1" variant="surface" className="knowledge-io-btn" disabled={!status}
            onClick={() => setSelected('new')}><Plus size={14}/>{t.add}</Button>}
        <IconButton variant="surface" color="gray" className="skills-refresh-btn" title={t.refresh} aria-label={t.refresh}
          disabled={state.isFetching} onClick={() => { setRefresh(value => value + 1); void state.refetch() }}>
          <RefreshCw size={14} className={state.isFetching ? 'spinner' : undefined} />
        </IconButton>
      </div>
    </div>
    <ErrorBox error={state.error} retry={() => void state.refetch()} />
    <ErrorBox error={search.error} retry={() => void search.refetch()} />
    {status && (status.failed || status.error) ? <p className="kb-warning" role="status">{t.warning}</p> : null}
    <div hidden={!filtersOpen} id="kb-filters" className="kb-panel kb-filters">
      <div className="kb-row">
        <Choice label={t.view} value={draft.view ?? ''} options={[[ '', t.allViews ], ...Object.entries(views)]}
          onChange={v => change({ q: draft.q, view: v as KnowledgeQuery['view'] || undefined })} />
        <Choice label={t.kind} value={draft.kind ?? ''} onChange={v => change({ ...draft, kind: v as KnowledgeQuery['kind'] || undefined })}
          options={[[ '', t.allKinds ], ...Object.entries(t.kinds)]} />
        {!!status?.tags.length && <Choice label={t.tag} value={draft.tag ?? ''} onChange={tag => change({ ...draft, tag: tag || undefined })}
          options={[[ '', t.allTags ], ...status.tags.map((tag): [string, string] => [tag, tag])]} />}
        {(!draft.view || reviewing) && !!snapshot.tasks.length && <Choice label={t.task} value={draft.taskId ?? ''}
          onChange={taskId => change({ ...draft, taskId: taskId || undefined })}
          options={[[ '', t.allTasks ], ...snapshot.tasks.map((task): [string, string] => [task.id, task.title])]} />}
        {!draft.view && <label title={t.includeHistory}><Checkbox checked={!!draft.history} aria-label={t.includeHistory}
          onCheckedChange={on => change({ ...draft, history: on === true })} />{t.history}</label>}
        {draft.topic && <Button size="1" variant="soft" onClick={() => change({ ...draft, topic: undefined })}>{draft.topic}<X size={13}/></Button>}
        {filtered && <Button variant="ghost" size="1" onClick={() => change({ q: draft.q })}>{t.reset}</Button>}
      </div>
      <div className="kb-row">
        <Field label={t.source}>
          <Choice label={t.source} value={draft.source ?? ''}
            onChange={value => change({ ...draft, source: value as KnowledgeQuery['source'] || undefined })}
            options={[[ '', t.allSources ], ...Object.entries(t.sources)]} />
        </Field>
        {(['module', 'applicableVersion'] as const).map(name =>
          <Field key={name} label={t[name]}><TextField.Root maxLength={120} {...textInput(name)} /></Field>)}
      </div>
      {viewHint && <small>{viewHint}</small>}
    </div>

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
      {list && <aside className="knowledge-inspector kb-panel kb-results" aria-label={t.list}
        onKeyDown={event => { if (event.key === 'Escape') closeList() }}>
        <header className="knowledge-inspector-head">
          <h3>{result ? t.answers[result.mode] : hasQuery ? t.results : t.list}</h3>
          <IconButton autoFocus={!request && !reviewing} color="gray" variant="ghost" aria-label={copy.close} onClick={closeList}><X size={16}/></IconButton>
        </header>
        {request && (stale ? <p role="status">{t.missing}</p> : busy ? <Loading label={t.asking} />
          : answer.error ? <ErrorBox error={answer.error} retry={ask} />
          : answer.data && <Answer result={answer.data} open={open} />)}
        {!loading && !search.error && !hits?.length && !request && <p>{hasQuery ? t.noMatches : project.ungrouped ? t.ungroupedEmpty : t.empty}</p>}
        {result && !!otherHits?.length && <h4>{t.otherHits}</h4>}
        {otherHits?.map(item => <Button key={item.id} variant="ghost" className="kb-hit" onClick={() => open(item)}>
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

    <div className="knowledge-graph-footer">
      <GraphLegend />
      {paging && <div className="kb-row">
        <Button size="1" variant="soft" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 20))}>{runtime.previous}</Button>
        {!!hits?.length && <small>{t.indexedRange(offset + 1, offset + hits.length)}</small>}
        <Button size="1" variant="soft" disabled={!search.data?.more} onClick={() => setOffset(offset + 20)}>{runtime.next}</Button>
      </div>}
    </div>
    <GraphQuery inputRef={queryInput} value={draft.q} change={value => updateText('q', value)} placeholder={inputLabel}
      action={reviewing ? t.showList : t.ask} submit={ask} cancel={busy ? () => setRequest(undefined) : undefined}
      composing={setComposing} disabled={!status} />
    {status && selected && <Detail {...props} key={selected === 'new' ? 'new' : selected.id} selected={selected} revision={revision} learning={status.settings.enabled}
      close={() => setSelected(undefined)} open={open} similar={topic => {
        setSelected(undefined)
        showList(true)
        change({ q: '', topic, history: query.history, taskId: query.taskId })
      }} />}
  </div>
}
