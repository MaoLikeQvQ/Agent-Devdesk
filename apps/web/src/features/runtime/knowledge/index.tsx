import type {
  KnowledgeAnswer, KnowledgeHit, KnowledgeQuery,
} from '@agent-devdesk/contracts/engine/knowledge.js'
import { Button, Checkbox, IconButton, SegmentedControl, TextField } from '@radix-ui/themes'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, ChevronRight, Plus, RefreshCw, Search, Square, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { copy, date } from '../../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading } from '../../../shared/ui/ui'
import { runtime } from '../zh-CN'
import { libraryKey, type Panel, type ProjectView } from './common'
import { Detail, Description } from './detail'
import { Documents, Learning } from './settings'
import { t } from './zh-CN'
import './knowledge.css'

export function Knowledge(props: ProjectView) {
  const { project } = props
  const [tab, setTab] = useState('search')
  const [refresh, setRefresh] = useState(0)
  const state = useQuery({
    queryKey: [...libraryKey(project), 'status'],
    queryFn: ({ signal }) => project.knowledge.status(signal),
    refetchInterval: 5000, gcTime: 0, retry: false,
  })
  const status = state.data
  return <div className="kb-panel">
    <header className="kb-row">
      <SegmentedControl.Root value={tab} onValueChange={setTab} aria-label={copy.knowledgeBase}>
        {Object.entries(t.tabs).map(([name, label]) =>
          <SegmentedControl.Item key={name} value={name}>{label}</SegmentedControl.Item>)}
      </SegmentedControl.Root>
      <IconButton variant="ghost" title={t.refresh} aria-label={t.refresh} disabled={state.isFetching}
        onClick={() => { setRefresh(value => value + 1); void state.refetch() }}><RefreshCw size={15} /></IconButton>
    </header>
    <ErrorBox error={state.error} retry={() => void state.refetch()} />
    {state.isPending ? <Loading /> : status && <>
      {tab === 'settings' ? <Learning project={project} status={status} />
        : tab === 'documents' ? <Documents project={project} status={status} />
        : <SearchPanel {...props} status={status} revision={status.revision + '/' + refresh} />}
    </>}
  </div>
}

type Selection = Pick<KnowledgeHit, 'id' | 'version'>
function Answer({ result, open }: { result: KnowledgeAnswer; open: (hit: Selection) => void }) {
  return <section className="kb-answer" aria-live="polite">
    <h2>{t.answers[result.mode]}</h2>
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

function SearchPanel(props: ProjectView & Panel & { revision: string }) {
  const { project, snapshot, status, revision } = props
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
  const searchRef = useRef<HTMLInputElement>(null)
  const advanced = [draft.source, draft.module?.trim(), draft.applicableVersion?.trim()].filter(Boolean).length
  const filtered = !!(advanced || draft.view || draft.taskId || draft.kind || draft.tag || draft.history || draft.topic)
  const reviewing = draft.view === 'review'
  const inputLabel = reviewing ? t.reviewSearch : t.input
  const viewHint = draft.view && {
    user: t.userHint, project: t.projectHint, experience: t.experienceHint, review: t.reviewHint,
  }[draft.view]
  const typing = draft !== committed

  function open(item: Selection) {
    setSelected({ id: item.id, version: item.version })
  }
  function change(next: KnowledgeQuery) {
    setRequest(undefined)
    setOffset(0)
    setDraft(next)
    setCommitted(next)
  }
  function textInput(name: 'q' | 'module' | 'applicableVersion') {
    return {
      value: draft[name] ?? '',
      onCompositionStart: () => setComposing(true),
      onCompositionEnd: () => setComposing(false),
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
        setDraft({ ...draft, [name]: event.target.value })
        setOffset(0)
        setRequest(undefined)
      },
      onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
        if (name === 'q') ask()
        else {
          change(draft)
          searchRef.current?.focus()
        }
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
    enabled: !typing, gcTime: 0, retry: false,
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
    if (reviewing || !draft.q.trim() || busy || composing) return
    change(draft)
    setRequest({ id: ++requestId.current, revision })
  }
  function page(next: number) {
    setOffset(next)
    searchRef.current?.focus()
    searchRef.current?.scrollIntoView({ block: 'nearest' })
  }

  const hits = search.data?.hits
  return <>
    <section>
      <div className="kb-row">
        <TextField.Root autoFocus type="search" size="3" className="kb-search" ref={searchRef}
          aria-label={inputLabel} placeholder={inputLabel} maxLength={500} {...textInput('q')}>
          <TextField.Slot><Search size={16} aria-hidden="true" /></TextField.Slot>
        </TextField.Root>
        {reviewing ? null : busy ? <Button variant="soft" onClick={() => setRequest(undefined)}><Square size={13} />{t.stop}</Button>
          : <Button disabled={!draft.q.trim()} onClick={ask}><ArrowUp size={15} />{t.ask}</Button>}
      </div>
      <div className="kb-row">
        <Choice label={t.view} value={draft.view ?? ''} options={[[ '', t.allViews ], ...Object.entries(t.views)]}
          onChange={v => change({ q: draft.q, view: v as KnowledgeQuery['view'] || undefined })} />
        <Choice label={t.kind} value={draft.kind ?? ''} onChange={v => change({ ...draft, kind: v as KnowledgeQuery['kind'] || undefined })}
          options={[[ '', t.allKinds ], ...Object.entries(t.kinds)]} />
        {!!status.tags.length && <Choice label={t.tag} value={draft.tag ?? ''} onChange={tag => change({ ...draft, tag: tag || undefined })}
          options={[[ '', t.allTags ], ...status.tags.map((tag): [string, string] => [tag, tag])]} />}
        {(!draft.view || reviewing) && !!snapshot.tasks.length && <Choice label={t.task} value={draft.taskId ?? ''}
          onChange={taskId => change({ ...draft, taskId: taskId || undefined })}
          options={[[ '', t.allTasks ], ...snapshot.tasks.map((task): [string, string] => [task.id, task.title])]} />}
        {!draft.view && <label title={t.includeHistory}><Checkbox checked={!!draft.history} aria-label={t.includeHistory}
          onCheckedChange={on => change({ ...draft, history: on === true })} />{t.history}</label>}
        {draft.topic && <Button size="1" variant="soft" onClick={() => change({ ...draft, topic: undefined })}>{draft.topic}<X size={13}/></Button>}
        {filtered && <Button variant="ghost" size="1" onClick={() => { change({ q: draft.q }); searchRef.current?.focus() }}>{t.reset}</Button>}
      </div>
      <details className="kb-filters">
        <summary>{t.filters}{advanced > 0 && ' · ' + advanced}</summary>
        <div className="kb-row">
          <Field label={t.source}>
            <Choice label={t.source} value={draft.source ?? ''}
              onChange={value => change({ ...draft, source: value as KnowledgeQuery['source'] || undefined })}
              options={[[ '', t.allSources ], ...Object.entries(t.sources)]} />
          </Field>
          {(['module', 'applicableVersion'] as const).map(name =>
            <Field key={name} label={t[name]}><TextField.Root maxLength={120} {...textInput(name)} /></Field>)}
        </div>
      </details>
      <div className="kb-row kb-info">
        <small>{status.failed || status.error ? t.warning : viewHint || (status.running ? t.waiting : status.pending ? t.pending + ' ' + status.pending : t.current)}</small>
        {draft.view === 'experience' ?
          <Button size="1" variant="soft" onClick={() => change({ q: '', source: 'task', kind: 'case', history: true })}>{t.browseCases}</Button>
          : !reviewing && <Button size="1" variant="soft" onClick={() => setSelected('new')}><Plus size={14}/>{t.add}</Button>}
      </div>
    </section>
    {request && (stale ? <p role="status">{t.missing}</p> : busy ? <Loading label={t.asking} />
      : answer.error ? <ErrorBox error={answer.error} retry={ask} />
      : answer.data && <Answer result={answer.data} open={open} />)}
    {typing || search.isPending ? <Loading /> : search.error ? <ErrorBox error={search.error} retry={() => void search.refetch()} />
      : <div className="kb-results">
        {!hits?.length && (filtered || query.q ? <div className="kb-row">
          <p>{t.noMatches}</p><Button size="1" variant="soft" onClick={() => { change({ q: '' }); searchRef.current?.focus() }}>{t.clear}</Button>
        </div> : <section><h2>{t.empty}</h2><p>{t.start}</p></section>)}
        {hits?.map(item => <Button key={item.id} variant="ghost" className="kb-hit" onClick={() => open(item)}>
          <span>
            <strong>{item.title}</strong>
            <span className="kb-extract">{item.content}</span>
            <Description item={item} />
          </span>
          <small>{date(item.updatedAt)}</small>
          <ChevronRight size={16} />
        </Button>)}
        <div className="kb-row">
          {offset > 0 && <Button variant="soft" onClick={() => page(Math.max(0, offset - 20))}>{runtime.previous}</Button>}
          {search.data?.more && <Button variant="soft" onClick={() => page(offset + 20)}>{runtime.next}</Button>}
        </div>
      </div>}
    {selected && <Detail {...props} key={selected === 'new' ? 'new' : selected.id} selected={selected} learning={status.settings.enabled}
      close={() => setSelected(undefined)} open={open} similar={topic => {
        setSelected(undefined)
        change({ q: '', topic, history: query.history, taskId: query.taskId })
      }} />}
  </>
}
