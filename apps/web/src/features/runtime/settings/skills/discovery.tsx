import { Badge, Button, Checkbox, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCw, Search } from 'lucide-react'
import { useState } from 'react'
import { create } from 'zustand'
import type { SkillSource } from '@agent-devdesk/contracts/engine/agent-resources.js'
import { api } from '../../../../shared/api/client'
import { Choice, ErrorBox, Loading } from '../../../../shared/ui/ui'
import { s } from './zh-CN'

const key = ['engine-skills', 'discovered']
// Keep only explicit choices. A concurrent editor's unrelated changes survive
// a reload, and the user must review a changed revision before saving.
type Selection = { revision: number; changes: Map<string, { name: string; checked: boolean }> }
const usePicks = create<{ draft?: Selection }>(() => ({}))

export function Discovery({ refresh }: { refresh: () => void }) {
  const client = useQueryClient()
  const [filter, setFilter] = useState('')
  const [source, setSource] = useState('')
  const [loadedOnly, setLoadedOnly] = useState(false)
  const draft = usePicks(state => state.draft)
  const read = useQuery({
    queryKey: key, queryFn: ({ signal }) => api.engine.skills.discovered(signal), retry: false,
  })
  const scan = useMutation({
    mutationFn: api.engine.skills.refresh,
    onSuccess: result => { client.setQueryData(key, result); refresh() },
  })
  const save = useMutation({
    mutationFn: api.engine.skills.load,
    onSuccess: result => {
      client.setQueryData(key, result)
      if (usePicks.getState().draft === draft) usePicks.setState({ draft: undefined })
      refresh()
    },
    onError: () => { void read.refetch() },
  })
  if (!read.data) return read.isPending ? <Loading /> : <ErrorBox error={read.error} retry={() => void read.refetch()} />
  const { skills, revision, loadedIds, scanStatus } = read.data
  const busy = scan.isPending || save.isPending || read.isFetching
  const conflicted = !!draft && draft.revision !== revision
  const current = new Set(loadedIds)
  const selected = new Set(current)
  const unavailable: string[] = []
  const byId = new Map(skills.map(item => [item.id, item]))
  draft?.changes.forEach(({ name, checked }, id) => {
    if (!checked) selected.delete(id)
    else if (!byId.get(id)?.available || byId.get(id)?.name !== name) unavailable.push(id)
    else selected.add(id)
  })
  const needle = filter.trim().toLowerCase()
  const matches = skills.filter(item =>
    (!loadedOnly || current.has(item.id)) && (!source || item.sources.includes(source as SkillSource)) &&
    [item.name, item.directory, item.description, ...item.sources].some(value => value.toLowerCase().includes(needle)))
  const selectable = matches.filter(item => item.available)
  const count = selectable.filter(item => selected.has(item.id)).length
  const added = [...selected].filter(id => !current.has(id)).length
  const removed = loadedIds.filter(id => !selected.has(id)).length

  function tick(ids: string[], checked: boolean) {
    const changes = new Map(draft?.changes)
    for (const id of ids) {
      const item = byId.get(id)
      if (!item || current.has(id) === checked) changes.delete(id)
      else changes.set(id, { checked, name: item.name })
    }
    usePicks.setState({ draft: changes.size ? { revision: draft?.revision ?? revision, changes } : undefined })
    save.reset()
  }

  return <>
    <p className="library-guidance">{s.guidance}</p>
    <div className="library-toolbar">
      <TextField.Root size="2" type="search" placeholder={s.search} aria-label={s.search} value={filter} onChange={e => setFilter(e.target.value)}>
        <TextField.Slot><Search size={14} aria-hidden="true" /></TextField.Slot>
      </TextField.Root>
      <Choice label={s.source} options={[['', s.all], ...Object.entries(s.sources).filter(([id]) => id !== 'pidone')]}
        value={source} onChange={setSource} />
      <Button type="button" size="2" variant="outline" color="gray" disabled={busy} onClick={() => scan.mutate()}>
        <RefreshCw size={13} className={scan.isPending ? 'spinner' : undefined} aria-hidden="true" />{s.scan}
      </Button>
    </div>
    <div className="library-subbar">
      <label className="library-check-toggle"><Checkbox size="1" checked={count > 0 && count < selectable.length ? 'indeterminate' : count > 0}
        disabled={busy || !selectable.length} onCheckedChange={value => tick(selectable.map(item => item.id), value === true)} />
        <span>{s.selectAll}</span><span className="library-count count">{matches.length}</span></label>
      <label className="library-check-toggle"><Checkbox size="1" checked={loadedOnly} onCheckedChange={value => setLoadedOnly(value === true)} />
        <span>{s.showLoaded}</span><span className="library-count count">{current.size}</span></label>
      {scanStatus !== 'ready' && <span className="library-status-note" role="status">{s.incomplete}</span>}
    </div>
    <div className="library-results">
      {!matches.length && <p className="library-empty">{s.noMatch}</p>}
      {matches.map(item => {
        const isChecked = selected.has(item.id)
        const isLoaded = current.has(item.id)
        return <label key={item.id} className="library-item" data-checked={isChecked || undefined}>
          <Checkbox size="1" className="library-item-check" disabled={busy || !item.available && !isLoaded}
            checked={isChecked} onCheckedChange={value => tick([item.id], value === true)} />
          <div className="library-item-body">
            <div className="library-item-head">
              <strong className="library-item-name">{item.name}</strong>
              <span className="library-item-tags">
                {item.sources.map(id => <span key={id} className="library-source-tag">{s.sources[id]}</span>)}
                {isLoaded && <Badge size="1" variant="soft" color="green">{s.loaded}</Badge>}
                {!item.available && <Badge size="1" variant="soft" color="red">{s.stale}</Badge>}
              </span>
            </div>
            {item.description && <small className="library-item-desc" title={item.description}>{item.description}</small>}
            <code className="library-item-path" title={item.directory}>{item.directory}</code>
          </div>
        </label>
      })}
    </div>
    <ErrorBox error={scan.error || read.error || save.error} />
    {conflicted && draft && <div className="library-alert" role="alert"><span>{s.review}</span>
      <Button type="button" size="1" variant="soft" disabled={busy}
        onClick={() => { usePicks.setState({ draft: { ...draft, revision } }); save.reset() }}>{s.accept}</Button>
    </div>}
    {unavailable.length > 0 && <div className="library-alert" role="alert"><span>{s.missing}</span>
      <Button type="button" size="1" variant="soft" disabled={busy} onClick={() => tick(unavailable, false)}>{s.clearMissing}</Button>
    </div>}
    <div className="library-footer">
      <span className="library-summary count" role="status">
        {s.summary(selected.size, added, removed)}
        {save.isSuccess && !draft && <strong className="library-saved-tag">{s.saved}</strong>}
      </span>
      <div className="library-footer-actions">
        {draft && <Button type="button" size="2" variant="ghost" color="gray" disabled={busy}
          onClick={() => { usePicks.setState({ draft: undefined }); save.reset() }}>{s.reset}</Button>}
        <Button type="button" size="2" variant="solid" disabled={busy || conflicted || !!unavailable.length || !(added || removed)}
          onClick={() => save.mutate({ ids: [...selected], expectedRevision: revision })}>{s.apply}</Button>
      </div>
    </div>
  </>
}
