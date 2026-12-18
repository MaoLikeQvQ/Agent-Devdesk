import { Badge, Button, DropdownMenu, IconButton, Switch, TextField } from '@radix-ui/themes'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Ellipsis, KeyRound, ListFilter, Pencil, Plug, Plus, RefreshCw, Save, Search, Server, Star, X } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { api } from '../../shared/api/client'
import type { Model, ModelConnection, Protocol } from '../../shared/api/types'
import { copy, protocolLabel } from '../../shared/i18n/zh-CN'
import {
  collectUniqueEnabledModels,
  fetchModelCatalog,
  formatContextWindow,
  formatModelDisplayName,
  loadConnectionCatalog,
  resolveModelThinkingLevels,
  saveConnectionCatalog,
  useConnectionCatalogs,
  type CatalogModelMeta,
} from '../../shared/model-catalog'
import { Choice, ErrorBox, Field, LoadingLabel } from '../../shared/ui/ui'

const defaultId = 'default'
const emptyModel: Model = { protocol: 'openai-completions', baseUrl: '', modelId: '', hasKey: false }

type OpenPanel = { id: string; tab: 'edit' | 'models' }

function displayAddress(baseUrl: string) {
  try {
    const url = new URL(baseUrl)
    return url.origin + url.pathname
  } catch {
    return ''
  }
}

function ConnectionEditor({ current, connection, creating, onClose, onSaved }: {
  current: Model
  connection?: ModelConnection
  creating: boolean
  onClose: () => void
  onSaved: (id: string, openModels: boolean) => void
}) {
  const client = useQueryClient()
  const catalogKey = creating ? '' : (connection?.id ?? defaultId)
  const initialCatalog = useMemo(() => (catalogKey ? loadConnectionCatalog(catalogKey) : { models: [], enabledSlugs: [] }), [catalogKey])

  const [protocol, setProtocol] = useState(current.protocol)
  const [baseUrl, setBaseUrl] = useState(current.baseUrl)
  const [modelId, setModelId] = useState(current.modelId)
  const [modelsUrl, setModelsUrl] = useState(initialCatalog.modelsUrl ?? '')
  const [costProtection, setCostProtection] = useState(current.costProtection !== false)
  const [windowInput, setWindowInput] = useState(current.contextWindow?.toString() ?? '')
  const contextWindow = windowInput === '' ? null : Number(windowInput)
  const validWindow = contextWindow === null || (Number.isSafeInteger(contextWindow) && contextWindow > 0)
  const [apiKey, setKey] = useState('')
  const [name, setName] = useState(connection?.name ?? '')
  // 切换接口协议不影响已填/已保存密钥，仅当接口地址变化时才视为新端点
  const sameEndpoint = current.baseUrl.trim() === baseUrl.trim()
  const hasKey = current.hasKey && sameEndpoint
  const named = creating || !!connection
  const test = useMutation({ mutationFn: api.testModelConnection })
  const save = useMutation({
    mutationFn: async (): Promise<{ id: string; fetched: boolean }> => {
      const trimmedKey = apiKey.trim() || undefined
      const trimmedBaseUrl = baseUrl.trim()
      const trimmedModelId = modelId.trim()
      const trimmedModelsUrl = modelsUrl.trim() || undefined
      const values = { protocol, contextWindow, costProtection, baseUrl: trimmedBaseUrl, modelId: trimmedModelId, apiKey: trimmedKey, pricing: current.pricing ?? null }
      const savedId = named
        ? (await api.saveConnection({ ...values, name: name.trim() }, connection?.id)).id
        : (await api.saveModel(values), defaultId)

      // 持久化模型列表请求地址，并直接经服务端复用已保存的接口密钥拉取模型列表
      const prev = loadConnectionCatalog(savedId)
      let nextModels = prev.models
      let nextEnabled = prev.enabledSlugs
      let fetched = false
      if (trimmedModelsUrl) {
        try {
          const pulled = await fetchModelCatalog({ connectionId: savedId, baseUrl: trimmedBaseUrl, modelsUrl: trimmedModelsUrl })
          nextModels = pulled
          const validSlugs = new Set(pulled.map(m => m.slug))
          const kept = prev.enabledSlugs.filter(slug => validSlugs.has(slug))
          if (kept.length) {
            nextEnabled = kept
          } else if (validSlugs.has(trimmedModelId)) {
            nextEnabled = [trimmedModelId]
          } else if (pulled[0]) {
            nextEnabled = [pulled[0].slug]
          }
          fetched = true
        } catch {
          // 拉取失败不阻塞连接保存，可在模型列表面板点击重试
        }
      }
      saveConnectionCatalog(savedId, {
        modelsUrl: trimmedModelsUrl,
        models: nextModels,
        enabledSlugs: nextEnabled,
        updatedAt: fetched ? new Date().toISOString() : prev.updatedAt,
      })

      return { id: savedId, fetched: fetched || !!trimmedModelsUrl }
    },
    onSuccess: async ({ id, fetched }) => {
      setKey('')
      await client.invalidateQueries({ queryKey: ['snapshot'] })
      onSaved(id, fetched)
    },
  })

  const valid = validWindow && !!baseUrl.trim() && !!modelId.trim() && (!named || !!name.trim())

  const probeInput = { protocol, contextWindow, modelId: modelId.trim(), baseUrl: baseUrl.trim(), apiKey: apiKey.trim() || undefined, connectionId: connection?.id }
  const testedCurrent = test.variables?.protocol === probeInput.protocol && test.variables.baseUrl === probeInput.baseUrl
    && test.variables.contextWindow === contextWindow && test.variables.modelId === probeInput.modelId && test.variables.apiKey === probeInput.apiKey

  return <form className={'connection-editor' + (creating ? ' is-creating' : '')} onSubmit={(event) => {
    event.preventDefault()
    if (!save.isPending && !test.isPending && valid) save.mutate()
  }}>
    {creating && <div className="connection-editor-head">
      <h3>{copy.addConnection}</h3>
      <IconButton type="button" variant="ghost" color="gray" aria-label={copy.closeEditor} onClick={onClose}><X size={16} /></IconButton>
    </div>}
    <div className="settings-fields">
      <div className="settings-field-grid">
        {named && <Field label={copy.connectionName}>
          <TextField.Root required maxLength={80} value={name} onChange={(event) => { setName(event.target.value); save.reset() }} />
        </Field>}
        <Field label={copy.modelProtocol}>
          <Choice label={copy.modelProtocol} value={protocol} options={Object.entries(protocolLabel)}
            onChange={(value) => { setProtocol(value as Protocol); save.reset() }} />
        </Field>
        <Field label={copy.modelId}>
          <TextField.Root required value={modelId} placeholder={copy.modelIdExample} maxLength={200}
            onChange={(event) => {
              setModelId(event.target.value)
              if (event.target.value.trim() !== modelId.trim()) {
                setWindowInput('')
              }
              save.reset()
            }} />
        </Field>
        <Field label={copy.contextWindow}>
          <TextField.Root type="number" min="1" step="1" value={windowInput} placeholder={copy.contextWindowHint}
            onChange={(event) => { setWindowInput(event.target.value); save.reset() }} />
        </Field>
        <div className={named ? 'settings-field-wide' : undefined}><Field label={copy.modelBaseUrl}>
          <TextField.Root required type="url" value={baseUrl} placeholder={copy.modelAddressExample} onChange={(event) => { setBaseUrl(event.target.value); save.reset() }} />
        </Field></div>
        <div className="settings-field-wide"><Field label={copy.apiKey}>
          <TextField.Root type="password" autoComplete="off" value={apiKey} placeholder={hasKey ? copy.keySaved : copy.keyNotSaved} onChange={(event) => { setKey(event.target.value); save.reset() }}>
            <TextField.Slot><KeyRound size={14} /></TextField.Slot>
          </TextField.Root>
        </Field></div>
        <div className="settings-field-wide"><Field label={copy.modelListUrl}>
          <TextField.Root type="url" value={modelsUrl} placeholder={copy.modelListUrlExample} onChange={(event) => { setModelsUrl(event.target.value); save.reset() }} />
        </Field></div>
      </div>

      <label className="settings-field-wide">
        <Switch size="1" checked={costProtection} onCheckedChange={checked => { setCostProtection(checked); save.reset() }} />
        {' '}{copy.costProtection}
      </label>
      <small>{copy.costProtectionHint}</small>
      <ErrorBox error={save.error} />
      {testedCurrent && test.isError && <div className="connection-error" role="alert">
        <strong>{copy.testFailed}</strong><p>{test.error.message}</p>
      </div>}
    </div>
    <div className="settings-form-footer connection-flat-footer">
      <Button type="button" variant="outline" color="gray" title={copy.testConnectionHint}
        disabled={test.isPending || save.isPending || !validWindow || !probeInput.baseUrl || !probeInput.modelId}
        onClick={() => test.mutate(probeInput)}><Plug size={15} />{test.isPending ? copy.connectionTesting : testedCurrent && test.isError ? copy.retryConnection : copy.testConnection}</Button>
      <span className="success-text" role="status">{testedCurrent && test.isSuccess ? copy.connectionTestPassed : save.isSuccess ? copy.saved : ''}</span>
      <Button type="submit" variant="solid" className="dashboard-primary" disabled={save.isPending || test.isPending || !valid}>
        <Save size={15} /><LoadingLabel pending={save.isPending}>{copy.saveConnection}</LoadingLabel>
      </Button>
    </div>
  </form>
}

function ConnectionModelsPanel({ connectionId, item, justSaved }: {
  connectionId: string
  item: Model
  justSaved?: boolean
}) {
  const catalogs = useConnectionCatalogs()
  const config = catalogs[connectionId] ?? { models: [], enabledSlugs: [] }
  const [search, setSearch] = useState('')
  const [manualSlug, setManualSlug] = useState('')

  const pull = useMutation({
    mutationFn: () => fetchModelCatalog({
      connectionId,
      baseUrl: item.baseUrl,
      modelsUrl: config.modelsUrl,
    }),
    onSuccess: (pulled) => {
      const validSlugs = new Set(pulled.map(m => m.slug))
      const manualExtras = config.models.filter(m => !validSlugs.has(m.slug))
      const merged = [...pulled, ...manualExtras]
      const mergedSet = new Set(merged.map(m => m.slug))
      const keptEnabled = config.enabledSlugs.filter(slug => mergedSet.has(slug))
      const nextEnabled = keptEnabled.length
        ? keptEnabled
        : (item.modelId && mergedSet.has(item.modelId) ? [item.modelId] : pulled[0] ? [pulled[0].slug] : [])
      saveConnectionCatalog(connectionId, {
        ...config,
        models: merged,
        enabledSlugs: nextEnabled,
        updatedAt: new Date().toISOString(),
      })
    },
  })

  const enabledSet = useMemo(() => new Set(config.enabledSlugs), [config.enabledSlugs])
  const needle = search.trim().toLocaleLowerCase()
  const visibleModels = useMemo(() => {
    if (!needle) return config.models
    return config.models.filter(m => {
      const title = formatModelDisplayName(m.slug, m.display_name).toLocaleLowerCase()
      return title.includes(needle) || m.slug.toLocaleLowerCase().includes(needle) || (m.description ?? '').toLocaleLowerCase().includes(needle)
    })
  }, [config.models, needle])

  function toggleModel(slug: string, checked: boolean) {
    const next = new Set(config.enabledSlugs)
    if (checked) next.add(slug)
    else next.delete(slug)
    saveConnectionCatalog(connectionId, { ...config, enabledSlugs: Array.from(next) })
  }

  function addManualModel() {
    const slugs = manualSlug.split(/[\n,]+/).map(s => s.trim()).filter(Boolean)
    if (!slugs.length) return
    const map = new Map<string, CatalogModelMeta>(config.models.map(m => [m.slug, m]))
    const enabled = new Set(config.enabledSlugs)
    for (const slug of slugs) {
      if (!map.has(slug)) map.set(slug, { slug })
      enabled.add(slug)
    }
    saveConnectionCatalog(connectionId, {
      ...config,
      models: Array.from(map.values()),
      enabledSlugs: Array.from(enabled),
    })
    setManualSlug('')
  }

  return <div className="connection-models-panel">
    {justSaved && <p className="success-text" role="status">{copy.modelListSavedOpenHint}</p>}

    <div className="models-panel-toolbar">
      <span className="models-panel-summary">
        {copy.modelListEnabledSummary(config.enabledSlugs.length, config.models.length)}
      </span>
      <div className="models-panel-actions">
        {config.models.length > 0 && <>
          <Button type="button" size="1" variant="ghost" color="gray" onClick={() =>
            saveConnectionCatalog(connectionId, { ...config, enabledSlugs: config.models.map(m => m.slug) })
          }>{copy.modelListSelectAll}</Button>
          <Button type="button" size="1" variant="ghost" color="gray" disabled={!config.enabledSlugs.length} onClick={() =>
            saveConnectionCatalog(connectionId, { ...config, enabledSlugs: [] })
          }>{copy.modelListClearAll}</Button>
        </>}
        <Button type="button" size="1" variant="surface" color="gray" disabled={pull.isPending || (!item.baseUrl && !config.modelsUrl)}
          onClick={() => pull.mutate()}>
          <RefreshCw size={12} className={pull.isPending ? 'spinner' : undefined} />
          {pull.isPending ? copy.fetchingModelList : copy.fetchModelList}
        </Button>
      </div>
    </div>

    <ErrorBox error={pull.error} />

    {config.models.length >= 6 && <div className="models-panel-search">
      <Search size={13} aria-hidden="true" />
      <input
        type="text"
        value={search}
        placeholder={copy.modelListSearchPlaceholder}
        aria-label={copy.modelListSearchPlaceholder}
        onChange={e => setSearch(e.target.value)}
      />
      {search && <button type="button" aria-label={copy.clearFilters} onClick={() => setSearch('')}><X size={12} /></button>}
    </div>}

    {visibleModels.length > 0 ? <div className="models-enable-list">
      {visibleModels.map(m => {
        const enabled = enabledSet.has(m.slug)
        const title = formatModelDisplayName(m.slug, m.display_name)
        const ctx = formatContextWindow(m.context_window)
        const thinkingLevels = resolveModelThinkingLevels(m)
        const isCurrentDefault = m.slug === item.modelId
        return <label className="models-enable-row" key={m.slug}>
          <Switch size="1" checked={enabled} onCheckedChange={checked => toggleModel(m.slug, checked)} />
          <div className="models-enable-info">
            <div className="models-enable-title">
              <strong>{title}</strong>
              {title.toLocaleLowerCase() !== m.slug.toLocaleLowerCase() && <code>{m.slug}</code>}
              {ctx && <span className="models-enable-meta count">{ctx}</span>}
              {isCurrentDefault && <span className="models-default-tag">{copy.defaultOption}</span>}
            </div>
            {(thinkingLevels.length > 0 || m.description) && <div className="models-enable-sub">
              {thinkingLevels.length > 0 && <span className="models-thinking-badge">
                {copy.modelListThinkingTag(thinkingLevels.map(l => copy.thinkingLevels[l]).join(' · '))}
              </span>}
              {m.description && <span className="models-enable-desc">{m.description}</span>}
            </div>}
          </div>
        </label>
      })}
    </div> : <p className="muted models-panel-empty">{needle ? copy.noMatchedModels : copy.modelListEmpty}</p>}

    <div className="models-manual-add">
      <input
        type="text"
        value={manualSlug}
        placeholder={copy.modelListManualPlaceholder}
        aria-label={copy.modelListManualPlaceholder}
        onChange={e => setManualSlug(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault()
            addManualModel()
          }
        }}
      />
      <Button type="button" size="1" variant="ghost" color="gray" disabled={!manualSlug.trim()} onClick={addManualModel}>
        <Plus size={12} />{copy.modelListAdd}
      </Button>
    </div>
  </div>
}

export function ModelConnections({ model, connections, defaultConnectionId }: {
  model: Model
  connections: ModelConnection[]
  defaultConnectionId: string | null
}) {
  const client = useQueryClient()
  const catalogs = useConnectionCatalogs()
  const [panel, setPanel] = useState<OpenPanel>()
  const [creating, setCreating] = useState(false)
  const [savedNoticeId, setSavedNoticeId] = useState<string>()
  const addButton = useRef<HTMLButtonElement>(null)
  const assignment = useMutation({
    mutationFn: api.setDefaultConnection,
    onSuccess: () => client.invalidateQueries({ queryKey: ['snapshot'] }),
  })
  const direct = { ...model, id: defaultId, name: connections.length ? copy.directDefault : copy.defaultConnection }
  const choices = [...connections, direct]
  const defaultSelection = defaultConnectionId ?? (model.baseUrl && model.modelId ? defaultId : null)
  const totalUniqueEnabled = useMemo(() => collectUniqueEnabledModels({
    defaultModel: model,
    defaultConnectionId,
    defaultSourceName: direct.name,
    connections,
    catalogs,
  }).length, [model, defaultConnectionId, direct.name, connections, catalogs])

  function togglePanel(id: string, tab: 'edit' | 'models') {
    setCreating(false)
    setSavedNoticeId(undefined)
    setPanel(prev => (prev?.id === id && prev.tab === tab ? undefined : { id, tab }))
  }

  return <section className="connection-list" aria-labelledby="connections-title">
    <p className="connection-hint">{copy.defaultAssignmentHint}</p>
    <header>
      <div className="connection-list-heading">
        <h2 id="connections-title">{copy.connectionsLabel}</h2>
        {totalUniqueEnabled > 0 && <span className="connection-dedupe-count count">{copy.totalEnabledModelsTag(totalUniqueEnabled)}</span>}
      </div>
      <Button ref={addButton} type="button" size="2" className="dashboard-primary" aria-expanded={creating}
        onClick={() => { setCreating(v => !v); setPanel(undefined); setSavedNoticeId(undefined) }}>
        <Plus size={15} />{copy.addConnection}
      </Button>
    </header>
    <ErrorBox error={assignment.error} />

    {creating && <div className="connection-group connection-create-group">
      <ConnectionEditor
        current={emptyModel}
        creating
        onClose={() => { setCreating(false); addButton.current?.focus() }}
        onSaved={(id, openModels) => {
          setCreating(false)
          setSavedNoticeId(id)
          if (openModels) setPanel({ id, tab: 'models' })
        }}
      />
    </div>}

    <div className="connection-group">
      {choices.map((item) => {
        const { id, name, modelId, baseUrl } = item
        const address = displayAddress(baseUrl)
        const active = id === defaultSelection
        const isEditOpen = panel?.id === id && panel.tab === 'edit'
        const isModelsOpen = panel?.id === id && panel.tab === 'models'
        const configured = !!(baseUrl && modelId)
        const cat = catalogs[id]
        const enabledCount = cat?.enabledSlugs.length ?? 0
        const totalCount = cat?.models.length ?? 0

        return <div className="connection-entry" key={id}>
          <div className="connection-row">
            <Button type="button" variant="ghost" color="gray" className="connection-summary" aria-expanded={isEditOpen}
              onClick={() => togglePanel(id, 'edit')}>
              <Server size={16} />
              <span className="connection-info">
                <strong title={name}>{name}</strong>
                <small title={address}>{configured ? modelId + ' · ' + address : copy.modelIncomplete}</small>
              </span>
              {active && <Badge radius="full" color="gray" size="1">{copy.defaultModelBadge}</Badge>}
              <ChevronDown size={14} />
            </Button>

            {configured && <Button
              type="button"
              size="1"
              variant={isModelsOpen ? 'soft' : 'ghost'}
              color="gray"
              className="connection-models-trigger"
              aria-expanded={isModelsOpen}
              onClick={() => togglePanel(id, 'models')}
            >
              <ListFilter size={13} aria-hidden="true" />
              <span>{copy.modelListAction}</span>
              {totalCount > 0 && <small className="count">{enabledCount}/{totalCount}</small>}
            </Button>}

            <DropdownMenu.Root>
              <DropdownMenu.Trigger>
                <IconButton type="button" size="1" variant="ghost" color="gray" aria-label={copy.connectionActions(name)}><Ellipsis size={16} /></IconButton>
              </DropdownMenu.Trigger>
              <DropdownMenu.Content align="end">
                <DropdownMenu.Item onSelect={() => togglePanel(id, 'edit')}>
                  {isEditOpen ? <X size={14} /> : <Pencil size={14} />}{isEditOpen ? copy.closeEditor : copy.editConnection}
                </DropdownMenu.Item>
                {configured && <DropdownMenu.Item onSelect={() => togglePanel(id, 'models')}>
                  <ListFilter size={14} />{copy.modelListAction}
                </DropdownMenu.Item>}
                {configured && !active && <DropdownMenu.Item disabled={assignment.isPending}
                  onSelect={() => assignment.mutate(id === defaultId ? null : id)}>
                  <Star size={14} />{copy.setDefaultModel}
                </DropdownMenu.Item>}
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          </div>

          {savedNoticeId === id && !isModelsOpen && <p className="success-text" role="status">{copy.saved}</p>}

          {isEditOpen && <ConnectionEditor
            key={id + ':' + modelId + ':' + baseUrl}
            current={item}
            connection={id === defaultId ? undefined : item}
            creating={false}
            onClose={() => setPanel(undefined)}
            onSaved={(savedId, openModels) => {
              setSavedNoticeId(savedId)
              if (openModels) setPanel({ id: savedId, tab: 'models' })
              else setPanel(undefined)
            }}
          />}

          {isModelsOpen && <ConnectionModelsPanel
            connectionId={id}
            item={item}
            justSaved={savedNoticeId === id}
          />}
        </div>
      })}
    </div>
  </section>
}
