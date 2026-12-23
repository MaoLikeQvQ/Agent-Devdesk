import { visibleSources } from './sources'
import type { WebAccessMode, WebAccessSave, WebAccessSettingsView, WebSearchProvider, WebSource } from '@agent-devdesk/contracts'
import { Button, Checkbox, TextField } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, ExternalLink, Globe } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError, json, send } from '../../shared/api/client'
import { copy, date } from '../../shared/i18n/zh-CN'
import { Choice, ErrorBox, Field, Loading, LoadingLabel } from '../../shared/ui/ui'
import { webCopy as t } from './zh-CN'
import './web-access.css'

const settingsPath = '/api/web-access/settings'
const settingsKey = ['web-access', 'settings']
type SettingsProps = { onChange?: (settings: WebAccessSettingsView) => void }

export function WebAccessSettings({ onChange }: SettingsProps) {
  const client = useQueryClient()
  const [saved, setSaved] = useState<number>()
  const query = useQuery({
    queryKey: settingsKey, queryFn: ({ signal }) => json<WebAccessSettingsView>(settingsPath, { signal }),
    retry: false, staleTime: 0,
  })
  if (query.isPending) return <Loading />
  if (query.isError) return <ErrorBox error={query.error} retry={() => void query.refetch()} />
  return <SettingsForm key={query.data.revision} settings={query.data} saved={saved === query.data.revision}
    reload={() => void query.refetch()}
    onChange={next => {
      client.setQueryData(settingsKey, next)
      setSaved(next.revision)
      onChange?.(next)
    }} />
}

function SettingsForm({ settings, saved, reload, onChange }: Required<SettingsProps> & {
  settings: WebAccessSettingsView; saved: boolean; reload: () => void
}) {
  const [mode, setMode] = useState(settings.mode)
  const [provider, setProvider] = useState(settings.provider)
  const [endpoint, setEndpoint] = useState(settings.searxngUrl)
  const [apiKey, setKey] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>()
  const usesKey = provider === 'tavily' || provider === 'exa'
  const hasKey = usesKey && settings.hasKey[provider]
  const dirty = mode !== settings.mode || provider !== settings.provider || (provider === 'searxng' && endpoint !== settings.searxngUrl) ||
    Boolean(apiKey) || removeKey
  const draftReady = usesKey ? !removeKey && Boolean(apiKey.trim() || hasKey) :
    provider === 'exa-mcp' || (provider === 'searxng' && Boolean(endpoint.trim()))
  const missing = mode !== 'off' && !(dirty ? draftReady : settings.searchReady)

  async function save(event: FormEvent) {
    event.preventDefault()
    if (pending || !dirty) return
    setPending(true)
    setError(undefined)
    const body: WebAccessSave = { revision: settings.revision, provider, mode }
    if (provider === 'searxng') body.searxngUrl = endpoint
    if (usesKey && (removeKey || apiKey.trim())) body.apiKey = removeKey ? null : apiKey.trim()
    // Keep the key out of the shared query and mutation caches.
    try {
      const next = await send<WebAccessSettingsView>(settingsPath, body, 'PUT')
      setKey('')
      onChange(next)
    } catch (cause) { setError(cause) }
    finally { setPending(false) }
  }

  return <form className="web-access" onSubmit={save}>
    <fieldset disabled={pending}>
      <Field label={t.mode} hint={t.modeHint[mode]}>
        <Choice label={t.mode} value={mode} options={Object.entries(t.modes)}
          onChange={value => { setMode(value as WebAccessMode); setError(undefined) }} disabled={pending} />
      </Field>
      <Field label={t.provider} hint={provider === 'exa-mcp' ? t.publicExa : undefined}>
        <Choice label={t.provider} value={provider} options={Object.entries(t.providers)} disabled={pending}
          onChange={value => {
            setProvider(value as WebSearchProvider)
            setKey('')
            setRemoveKey(false)
            setError(undefined)
          }} />
      </Field>
      {provider === 'searxng' && <Field label={t.endpoint} hint={t.endpointHint}>
        <TextField.Root type="url" autoComplete="off" spellCheck={false} placeholder={t.endpointExample}
          value={endpoint} maxLength={1024} onChange={event => { setEndpoint(event.target.value); setError(undefined) }} />
      </Field>}
      {usesKey && <>
        <Field label={t.apiKey} hint={t.private}>
          <TextField.Root type="password" autoComplete="new-password" spellCheck={false}
            disabled={pending || removeKey} placeholder={hasKey ? t.keep : t.placeholder} value={apiKey}
            maxLength={2048} onChange={event => { setKey(event.target.value); setError(undefined) }} />
        </Field>
        {hasKey && <label className="web-access-key">
          <Checkbox checked={removeKey} onCheckedChange={value => {
            setRemoveKey(value === true)
            setKey('')
            setError(undefined)
          }} />{t.removeKey}
        </label>}
      </>}
      {missing && <small className="web-access-missing">{mode === 'always' ? t.required : t.missing}</small>}
      <ErrorBox error={error} retry={error instanceof ApiError && error.status === 409 ? reload : undefined} />
      <div className="web-access-actions">
        <Button type="submit" disabled={pending || !dirty || (missing && mode === 'always')}>
          <LoadingLabel pending={pending}>{copy.save}</LoadingLabel>
        </Button>
        {dirty && <small>{t.apply}</small>}
        {saved && !dirty && <small role="status">{copy.saved}</small>}
      </div>
    </fieldset>
  </form>
}

interface SourceProps {
  sessionId: string
  projectId?: string | null
  refreshKey?: string | number | boolean | null
}

export function WebSources({ projectId, sessionId, refreshKey }: SourceProps) {
  if (!sessionId) return null
  const params = new URLSearchParams({ sessionId })
  if (projectId) params.set('projectId', projectId)
  const path = '/api/web-access/sources?' + params.toString()
  return <SourceList key={path} path={path} refreshKey={refreshKey} />
}

function SourceList({ path, refreshKey }: { path: string; refreshKey: SourceProps['refreshKey'] }) {
  const client = useQueryClient()
  const [confirm, setConfirm] = useState(false)
  const query = useQuery({
    queryKey: ['web-access', 'sources', path],
    queryFn: ({ signal }) => json<WebSource[]>(path, { signal }),
    retry: false, gcTime: 0, staleTime: 0, select: visibleSources,
  })
  const seen = useRef(refreshKey)
  const { refetch } = query
  useEffect(() => {
    if (seen.current === refreshKey) return
    const timer = setTimeout(() => {
      seen.current = refreshKey
      void refetch()
    }, 300)
    return () => clearTimeout(timer)
  }, [refreshKey, refetch])
  const clear = useMutation({
    mutationFn: () => json<void>(path, { method: 'DELETE' }),
    onSuccess: async () => {
      setConfirm(false)
      await client.invalidateQueries({ queryKey: ['web-access', 'sources', path] })
    },
  })
  if (query.isError) return <ErrorBox error={query.error} retry={() => void query.refetch()} />
  if (!query.data?.length) return null
  return <details className="web-sources" onToggle={event => { if (!event.currentTarget.open) setConfirm(false) }}>
    <summary>
      <Globe size={14} aria-hidden="true" />
      {t.sources(query.data.length)}
      <span className="web-sources-arrow" aria-hidden="true"><ChevronRight size={14} /></span>
    </summary>
    <ul>{query.data.map(source => <li key={source.url}>
      <a href={source.url} target="_blank" rel="noopener noreferrer" title={source.url}>
        <span>{source.title}</span><ExternalLink size={13} aria-hidden="true" />
      </a>
      <small>
        <span>{new URL(source.url).hostname}</span>
        <span>{source.provider === 'direct' ? t.direct : t.providers[source.provider]}</span>
        <time dateTime={source.retrievedAt} title={source.retrievedAt}>{date(source.retrievedAt)}</time>
      </small>
    </li>)}</ul>
    <div className="web-access-actions">
      {confirm ? <>
        <Button type="button" size="1" color="red" variant="soft" disabled={clear.isPending} onClick={() => clear.mutate()}>
          <LoadingLabel pending={clear.isPending}>{t.clearConfirm}</LoadingLabel>
        </Button>
        <Button type="button" size="1" variant="ghost" disabled={clear.isPending} onClick={() => setConfirm(false)}>{copy.cancel}</Button>
      </> : <Button type="button" size="1" variant="ghost" color="gray" onClick={() => setConfirm(true)}>{t.clear}</Button>}
    </div>
    <ErrorBox error={clear.error} />
  </details>
}
