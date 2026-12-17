import { Button, Popover } from '@radix-ui/themes'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, Search, SlidersHorizontal, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { SessionPreferences } from '@agent-devdesk/contracts'
import { api } from '../../shared/api/client'
import type { MainDetail, ModelConnection, Snapshot } from '../../shared/api/types'
import { copy } from '../../shared/i18n/zh-CN'
import {
  collectUniqueEnabledModels,
  useConnectionCatalogs,
  type EnabledModelOption,
  type SliderThinkingLevel,
} from '../../shared/model-catalog'

export function SessionModel({ detail, connections, disabled, change, openModels }: {
  detail: MainDetail
  connections: ModelConnection[]
  disabled: boolean
  change: (next: SessionPreferences) => void
  openModels: () => void
}) {
  const client = useQueryClient()
  const catalogs = useConnectionCatalogs()
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [pendingKey, setPendingKey] = useState<string | null>(null)

  const snapshotQuery = useQuery<Snapshot>({
    queryKey: ['snapshot'],
    queryFn: ({ signal }) => api.snapshot(signal),
    enabled: false,
  })
  const snapshot = snapshotQuery.data ?? client.getQueryData<Snapshot>(['snapshot'])
  const preferences = detail.session.target === 'main' ? detail.session.preferences : undefined
  const selectedConnectionId = preferences?.connectionId ?? ''
  const defaultLabel = detail.session.projectId ? copy.projectDefault : copy.defaultModelBadge

  // 跨所有配置来源汇总已启用模型，并按模型标识（slug）全局去重
  const entries = useMemo<EnabledModelOption[]>(() => collectUniqueEnabledModels({
    defaultModel: snapshot?.model ?? (detail.defaults?.modelId ? { protocol: 'openai-completions', baseUrl: 'local', modelId: detail.defaults.modelId, hasKey: true } : undefined),
    defaultConnectionId: snapshot?.defaultConnectionId,
    defaultSourceName: connections.length ? copy.directDefault : copy.defaultConnection,
    connections,
    catalogs,
  }), [snapshot?.model, snapshot?.defaultConnectionId, detail.defaults?.modelId, connections, catalogs])

  const currentConnection = connections.find(c => c.id === selectedConnectionId)
  const currentSlug = currentConnection?.modelId || snapshot?.model?.modelId || detail.defaults?.modelId || ''
  const currentSlugKey = currentSlug.toLocaleLowerCase()
  const serverActiveKey = `${selectedConnectionId || 'default'}::${currentSlugKey}`

  useEffect(() => {
    if (pendingKey && (pendingKey === serverActiveKey || pendingKey.endsWith(`::${currentSlugKey}`))) {
      setPendingKey(null)
    }
  }, [pendingKey, serverActiveKey, currentSlugKey])

  const activeEntry = (pendingKey ? entries.find(item => item.value.toLocaleLowerCase() === pendingKey.toLocaleLowerCase()) : undefined)
    ?? entries.find(item => (item.connectionId ?? '') === selectedConnectionId && item.dedupeKey === currentSlugKey)
    ?? entries.find(item => item.dedupeKey === currentSlugKey)
    ?? entries[0]

  const triggerModelLabel = activeEntry?.displayName || currentSlug || copy.chooseModel

  // 严格只显示当前模型实际支持且可选择的思考等级；不能选择或无思考等级的一律不显示
  const rawLevel = preferences?.thinkingLevel ?? detail.defaults?.thinkingLevel
  const activeLevels: SliderThinkingLevel[] = activeEntry?.supportedLevels ?? []
  const hasThinkingLevels = activeLevels.length > 0
  const matchedIdx = activeLevels.indexOf(rawLevel as SliderThinkingLevel)
  const defaultMetaIdx = activeEntry?.meta?.default_reasoning_level
    ? activeLevels.indexOf(activeEntry.meta.default_reasoning_level as SliderThinkingLevel)
    : -1
  const sliderIndex = matchedIdx >= 0 ? matchedIdx : (defaultMetaIdx >= 0 ? defaultMetaIdx : 0)
  const effectiveLevel: SliderThinkingLevel | undefined = hasThinkingLevels ? activeLevels[sliderIndex] : undefined
  const isThinkingCustom = preferences?.thinkingLevel !== undefined
  const progressPercent = activeLevels.length > 1 ? (sliderIndex / (activeLevels.length - 1)) * 100 : 0

  // 切换模型（自动同步该模型归属来源的 modelId，保留后端已存密钥）
  const switchModel = useMutation({
    mutationFn: async (entry: EnabledModelOption) => {
      setPendingKey(entry.value)
      if (entry.sourceConnection && entry.sourceConnection.modelId !== entry.slug) {
        const c = entry.sourceConnection
        await api.saveConnection({
          name: c.name,
          protocol: c.protocol,
          baseUrl: c.baseUrl,
          modelId: entry.slug,
          contextWindow: entry.contextWindow ?? c.contextWindow ?? null,
          pricing: c.pricing ?? null,
        }, c.id)
        await client.invalidateQueries({ queryKey: ['snapshot'] })
      } else if (!entry.connectionId && snapshot?.model?.baseUrl && snapshot.model.modelId !== entry.slug) {
        const m = snapshot.model
        await api.saveModel({
          protocol: m.protocol,
          baseUrl: m.baseUrl,
          modelId: entry.slug,
          contextWindow: entry.contextWindow ?? m.contextWindow ?? null,
          pricing: m.pricing ?? null,
        })
        await client.invalidateQueries({ queryKey: ['snapshot'] })
      }

      let nextThinking = preferences?.thinkingLevel
      if (!entry.supportedLevels.length) {
        nextThinking = undefined
      } else if (nextThinking && !entry.supportedLevels.includes(nextThinking as SliderThinkingLevel)) {
        const fallback = entry.meta?.default_reasoning_level
        nextThinking = (fallback && entry.supportedLevels.includes(fallback as SliderThinkingLevel))
          ? (fallback as SliderThinkingLevel)
          : entry.supportedLevels[0]
      }
      change({ ...preferences, connectionId: entry.connectionId, thinkingLevel: nextThinking })
      void client.invalidateQueries({ queryKey: ['discussion', detail.session.id] })
    },
    onError: () => setPendingKey(null),
  })

  const needle = filter.trim().toLocaleLowerCase()
  const filteredEntries = useMemo(() => {
    if (!needle) return entries
    return entries.filter(item =>
      item.displayName.toLocaleLowerCase().includes(needle)
      || item.slug.toLocaleLowerCase().includes(needle)
      || item.sourceName.toLocaleLowerCase().includes(needle)
      || (item.description ?? '').toLocaleLowerCase().includes(needle),
    )
  }, [entries, needle])

  const showSearch = entries.length >= 6
  const busy = disabled || switchModel.isPending

  function selectLevel(next: SliderThinkingLevel) {
    change({ ...preferences, thinkingLevel: next })
  }

  const defaultModelSlug = (
    (snapshot?.defaultConnectionId ? connections.find(c => c.id === snapshot.defaultConnectionId)?.modelId : undefined)
    ?? snapshot?.model?.modelId
    ?? detail.defaults?.modelId
    ?? ''
  ).toLocaleLowerCase()

  return <Popover.Root open={open} onOpenChange={next => { setOpen(next); if (!next) setFilter('') }}>
    <Popover.Trigger>
      <Button
        type="button"
        variant="ghost"
        className="composer-model"
        disabled={busy}
        title={effectiveLevel
          ? `${copy.sessionModel} · ${triggerModelLabel} · ${copy.thinking} ${copy.thinkingLevels[effectiveLevel]}`
          : `${copy.sessionModel} · ${triggerModelLabel}`}
      >
        <span>{triggerModelLabel}</span>
        {effectiveLevel && <small className="composer-model-thinking">{copy.thinkingLevels[effectiveLevel]}</small>}
        <ChevronDown size={13} />
      </Button>
    </Popover.Trigger>

    <Popover.Content align="end" side="top" sideOffset={8} className="composer-picker-popover unified-model-popover">
      {/* 上半区：跨多来源全局去重后的已启用模型列表 */}
      <section className="picker-section">
        <header className="picker-head">
          <span>{copy.chooseModel}</span>
          {entries.length > 0 && <small className="count">{entries.length}</small>}
        </header>

        {showSearch && <div className="picker-search-box">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            className="picker-search-input"
            aria-label={copy.searchModels}
            placeholder={copy.searchModels}
            value={filter}
            onChange={e => setFilter(e.target.value)}
          />
          {filter && <button type="button" className="picker-search-clear" aria-label={copy.clearFilters} onClick={() => setFilter('')}>
            <X size={12} />
          </button>}
        </div>}

        <div className="picker-list" role="listbox" aria-label={copy.sessionModel}>
          {filteredEntries.map(item => {
            const active = activeEntry?.value === item.value
            const isDefault = item.dedupeKey === defaultModelSlug
            const subtitle = item.description
              || (item.displayName.toLocaleLowerCase() === item.slug.toLocaleLowerCase()
                ? item.sourceName
                : `${item.slug} · ${item.sourceName}`)
            return <button
              type="button"
              key={item.value}
              role="option"
              aria-selected={active}
              disabled={busy}
              className={'picker-item' + (active ? ' is-selected' : '')}
              onClick={() => switchModel.mutate(item)}
            >
              <div className="picker-item-main">
                <div className="picker-item-title">
                  <strong>{item.displayName}</strong>
                  {isDefault && <span className="picker-tag">{defaultLabel}</span>}
                  {item.contextLabel && <span className="picker-ctx count">{item.contextLabel}</span>}
                </div>
                <small>{subtitle}</small>
              </div>
              {active && <Check size={14} className="picker-check" aria-hidden="true" />}
            </button>
          })}

          {!entries.length && !needle && <p className="picker-empty">{copy.noModelConnections}</p>}
          {needle && !filteredEntries.length && <p className="picker-empty">{copy.noMatchedModels}</p>}
        </div>
      </section>

      {/* 下半区：仅当当前模型支持思考等级时渲染对应分级滑块 */}
      {hasThinkingLevels && effectiveLevel && <section className="picker-section picker-thinking-section">
        <header className="picker-head">
          <span>{copy.thinking}</span>
          <div className="picker-thinking-status">
            <strong>{copy.thinkingLevels[effectiveLevel]}</strong>
            {isThinkingCustom && <button
              type="button"
              className="picker-reset-btn"
              onClick={() => change({ ...preferences, thinkingLevel: undefined })}
            >{copy.resetToDefault}</button>}
          </div>
        </header>

        {activeLevels.length > 1 && <div className="thinking-slider-wrap">
          <div className="thinking-slider-track-box">
            <div className="thinking-slider-rail" aria-hidden="true">
              <div className="thinking-slider-fill" style={{ width: progressPercent + '%' }} />
              {activeLevels.map((item, idx) => <span
                key={item}
                className={'thinking-slider-dot' + (idx <= sliderIndex ? ' is-passed' : '')}
                style={{ left: (idx / (activeLevels.length - 1)) * 100 + '%' }}
              />)}
            </div>
            <input
              type="range"
              className="thinking-slider-input"
              aria-label={copy.thinking}
              min={0}
              max={activeLevels.length - 1}
              step={1}
              value={sliderIndex}
              aria-valuetext={copy.thinkingLevels[effectiveLevel]}
              onChange={e => selectLevel(activeLevels[Number(e.target.value)] ?? activeLevels[0])}
            />
          </div>

          <div className="thinking-slider-marks">
            {activeLevels.map((item, idx) => <button
              type="button"
              key={item}
              className={'thinking-mark-btn' + (idx === sliderIndex ? ' is-active' : '')}
              style={{ left: (idx / (activeLevels.length - 1)) * 100 + '%' }}
              onClick={() => selectLevel(item)}
            >
              {copy.thinkingLevels[item]}
            </button>)}
          </div>
        </div>}

        <p className="thinking-level-hint">{copy.thinkingLevelHints[effectiveLevel]}</p>
      </section>}

      <footer className="picker-footer">
        <button
          type="button"
          className="picker-footer-btn"
          onClick={() => {
            setOpen(false)
            openModels()
          }}
        >
          <SlidersHorizontal size={13} aria-hidden="true" />
          <span>{copy.manageModelConnections}</span>
        </button>
      </footer>
    </Popover.Content>
  </Popover.Root>
}
