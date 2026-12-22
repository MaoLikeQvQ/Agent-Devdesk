import type { RequestLogSummary } from '@agent-devdesk/contracts'
import { Button, IconButton, Switch, Tabs } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, RefreshCw, X } from 'lucide-react'
import { lazy, Suspense, useState } from 'react'
import { api } from '../../shared/api/client'
import { copy, locale } from '../../shared/i18n/zh-CN'
import { Empty, ErrorBox, Loading } from '../../shared/ui/ui'

const text = copy.requestLog
const settingsKey = ['request-logs', 'settings']
const entriesKey = ['request-logs', 'entries']
const timestamp = new Intl.DateTimeFormat(locale, { month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

function useLogSettings() {
  return useQuery({
    queryKey: settingsKey,
    queryFn: async ({ signal }) => (await api.requestLogs(true, signal)).enabled,
    refetchOnWindowFocus: true,
  })
}

export function RequestLogLink({ active, open }: { active: boolean; open: () => void }) {
  const settings = useLogSettings()
  if (!settings.data) return null
  return <Button variant="ghost" className="sidebar-row" aria-current={active ? 'page' : undefined} onClick={open}>
    <Activity size={16} /><span>{text.nav}</span>
  </Button>
}

export function RequestLogSetting() {
  const settings = useLogSettings()
  const client = useQueryClient()
  const update = useMutation({
    mutationFn: api.setRequestLogs,
    onSuccess: async ({ enabled }) => {
      await client.cancelQueries({ queryKey: settingsKey })
      client.setQueryData(settingsKey, enabled)
      client.removeQueries({ queryKey: entriesKey })
    },
  })
  return <>
    <div className="settings-card">
      <div className="settings-card-heading">
        <div><h3>{text.toggle}</h3><p>{text.hint}</p></div>
        <Switch aria-label={text.toggle} checked={settings.data ?? false}
          disabled={settings.data === undefined || update.isPending} onCheckedChange={enabled => update.mutate(enabled)} />
      </div>
    </div>
    <ErrorBox error={settings.error} retry={() => void settings.refetch()} />
    <ErrorBox error={update.error} />
  </>
}

const Editor = lazy(() => import('../editor/editor'))

function LogBody({ body, label }: { body: string; label: string }) {
  let formatted: string | undefined
  try {
    const parsed = JSON.parse(body)
    if (parsed && typeof parsed === 'object') formatted = JSON.stringify(parsed, null, 2)
  } catch {
    // Truncated JSON and plain model replies remain readable as text.
  }
  if (!formatted) return <pre tabIndex={0} aria-label={label}>{body}</pre>
  return <Suspense fallback={<Loading />}><Editor path="body.json" content={formatted} disabled /></Suspense>
}

function LogDetail({ summary, close, tab, onTab }: {
  summary: RequestLogSummary; close: () => void; tab: string; onTab: (tab: string) => void
}) {
  const detail = useQuery({
    queryKey: [...entriesKey, summary.id, summary.status],
    queryFn: ({ signal }) => api.requestLogDetail(summary.id, signal),
    gcTime: 0,
    retry: false,
  })
  const entry = detail.data
  return <aside className="request-log-detail" aria-label={text.detail}>
    <header>
      <strong>{summary.model}</strong>
      <time dateTime={summary.createdAt}>{timestamp.format(new Date(summary.createdAt))}</time>
      <IconButton variant="ghost" color="gray" aria-label={copy.close} onClick={close}><X size={16} /></IconButton>
    </header>
    <Tabs.Root value={tab} onValueChange={onTab}>
      <Tabs.List>
        <Tabs.Trigger value="request">{text.requestTab}</Tabs.Trigger>
        <Tabs.Trigger value="response">{text.responseTab}</Tabs.Trigger>
      </Tabs.List>
      {detail.isPending && <Loading />}
      {detail.isError && <ErrorBox error={detail.error} retry={() => void detail.refetch()} />}
      {entry && <>
        <Tabs.Content value="request">
          {entry.requestFiltered && <p>{text.filtered}</p>}
          {entry.requestTruncated && <p>{text.truncated}</p>}
          <LogBody body={entry.request} label={text.request} />
        </Tabs.Content>
        <Tabs.Content value="response">
          {entry.response && <small>{text.responseHint}</small>}
          {entry.responseTruncated && <p>{text.truncated}</p>}
          {entry.response ? <LogBody body={entry.response} label={text.response} />
            : <small>{entry.status === 'pending' ? text.waiting : text.noResponse}</small>}
        </Tabs.Content>
      </>}
    </Tabs.Root>
  </aside>
}

export function RequestLogs() {
  const [limit, setLimit] = useState(50)
  const [selectedId, select] = useState<string>()
  const [tab, setTab] = useState('request')
  const logs = useQuery({
    queryKey: entriesKey,
    queryFn: ({ signal }) => api.requestLogs(false, signal),
    gcTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: query => query.state.data?.enabled ? 5000 : false,
  })
  const entries = logs.data?.entries ?? []
  const selected = entries.find(item => item.id === selectedId)
  return <section className="request-logs" aria-label={text.title}>
    <header>
      <p>{text.scope}</p>
      <Button variant="soft" color="gray" size="1" disabled={logs.isFetching} onClick={() => void logs.refetch()}>
        <RefreshCw size={14} />{text.refresh}
      </Button>
    </header>
    {logs.isPending && <Loading />}
    <ErrorBox error={logs.error} retry={() => void logs.refetch()} />
    {logs.isSuccess && (entries.length
      ? <div className="request-log-layout" data-selected={!!selected}>
        <div className="request-log-list">
          <div className="request-log-columns" aria-hidden="true">
            <span>{text.time}</span><span>{text.model}</span><span>{text.preview}</span><span>{text.result}</span>
          </div>
          {entries.slice(0, limit).map(entry => <Button key={entry.id} variant="ghost" color="gray"
            className="request-log-summary" aria-pressed={entry.id === selectedId} onClick={() => select(entry.id)}>
            <time dateTime={entry.createdAt}>{timestamp.format(new Date(entry.createdAt))}</time>
            <strong title={entry.model}>{entry.model}</strong>
            <span className="request-log-preview">{entry.preview}</span>
            <span data-status={entry.status}>{entry.httpStatus} {text.status[entry.status]}</span>
          </Button>)}
          {entries.length > limit && <Button variant="soft" color="gray" onClick={() => setLimit(limit + 50)}>
            {text.more}
          </Button>}
        </div>
        {selected && <LogDetail key={selected.id} summary={selected} close={() => select(undefined)} tab={tab} onTab={setTab} />}
      </div>
      : <Empty title={logs.data.enabled ? text.empty : text.disabled} />)}
  </section>
}
